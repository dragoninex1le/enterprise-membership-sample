"""The Shopify app's routes: the Users and roles page, and what it reads and saves.

Mapped under ``shopify-app`` on the tenant API hosts, with no Porth authorizer: the people
here have no Porth session. API Gateway takes the key off the path, so ``.../shopify-app/``
arrives as ``/``. Only ``shopify.api.{slot}.{zone}`` is answered, never a tenant's host.

``GET /``, ``/app.js``, ``/app.css`` — the page. It holds nobody's data.

``POST /api/me`` — put the person on the page on the store's list, with no role, unless they
are on it.

``GET /api/roles`` — the roles of the store the page is open in, and who has which. Where
Shopify lets the app see who works at the store, all of them are among the people
(``staff_list``). Where it doesn't, the page has people added by hand, and they also add
themselves by opening it. Whoever asks is always among them.
``PUT /api/roles`` — save them. Body: ``{"roles": [name], "people": [{"email", "roles"}],
"digest"}``; ``roles`` is the ones the store added, in full, without those every store has.

    200 {store, you, offered: [{name, says, own}], staff_list, digest, unreadable,
         people: [{email, name, roles, saved, staff}]}: ``saved`` is in the saved roles,
         ``staff`` is on Shopify's list. Of /api/me, {store, roles}: what that person has
    401 {"error": "page_token"}           not a live token Shopify made for this app
    403 {"error": "not_verified"}         Shopify has not verified this person's email
    403 {"error": "not_allowed"}          neither the owner nor allowed to by EMS's rule
    409 {"error": "changed"}              someone saved after this page read the roles
    422 {"error": "invalid", "detail"}    what was sent is not a list of people and roles
    503 {"error": "shopify_unavailable"}
    503 {"error": "not_configured"}       this environment's Shopify app can't be read

Every ``/api`` request says who is asking in its ``Authorization: Bearer`` header: the
token Shopify gives the page, checked and swapped for the person each time, and kept
nowhere. NEVER logged: that token, an email address, or the page's query string, which
Shopify signs the person in with.
"""

from __future__ import annotations

import html
import logging
import os
import pathlib
from collections.abc import Iterator
from dataclasses import dataclass

import httpx
from estyn_shopify_auth import (
    MOST_PEOPLE,
    NotAllowedError,
    PagePerson,
    PageTokenError,
    RoleRecordError,
    RolesChangedError,
    SavedRoles,
    ShopifySettings,
    ShopifyUnavailableError,
    SignInRefused,
    add_person,
    email_key,
    is_store,
    may_change,
    page_person,
    read_roles,
    save_roles,
    store_staff,
)
from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response
from pydantic import BaseModel, Field

from shopify_app import app_settings
from shopify_app.ems_roles import MOST_OWN, OFFERED, may_change_roles, own_roles

log = logging.getLogger("shopify_app")
log.setLevel("INFO")
logging.getLogger("estyn_shopify_auth").setLevel("INFO")

_PAGE = pathlib.Path(__file__).parent / "page"

#: What each refusal is answered with.
_REFUSALS: dict[type[Exception], tuple[int, str]] = {
    PageTokenError: (401, "page_token"),
    SignInRefused: (403, "not_verified"),
    NotAllowedError: (403, "not_allowed"),
    RolesChangedError: (409, "changed"),
    RoleRecordError: (422, "invalid"),
    ShopifyUnavailableError: (503, "shopify_unavailable"),
}


class NotConfigured(Exception):
    """This environment's Shopify app can't be read from the settings table."""


class Person(BaseModel):
    email: str = Field(max_length=320)
    roles: list[str] = Field(max_length=len(OFFERED) + MOST_OWN)


class RolesAndPeople(BaseModel):
    #: The roles the store added. Asked for even when there are none, because one left
    #: out is taken away.
    roles: list[str]
    people: list[Person] = Field(max_length=MOST_PEOPLE)
    #: Which version of the saved roles the page was showing; null when there were none.
    digest: str | None = Field(max_length=256)


@dataclass(frozen=True)
class OnPage:
    """The person using the page, and what it takes to act for them."""

    app: ShopifySettings
    http: httpx.Client
    person: PagePerson


def the_app() -> ShopifySettings:
    try:
        return app_settings.current()
    except Exception as exc:  # any failure is the install's: say so, and let nobody in
        log.error("shopify_app: not configured error=%s: %s", type(exc).__name__, exc)
        raise NotConfigured from exc


def shopify(app: ShopifySettings = Depends(the_app)) -> Iterator[httpx.Client]:
    """The connection to Shopify. A dependency so tests can stand in for it."""
    with httpx.Client(timeout=app.http_timeout_seconds) as http:
        yield http


def on_page(request: Request, app: ShopifySettings = Depends(the_app),
            http: httpx.Client = Depends(shopify)) -> OnPage:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    return OnPage(app, http, page_person(
        token.strip() if scheme.lower() == "bearer" else "", app=app, http=http))


def _shown(who: OnPage, saved: SavedRoles) -> dict:
    try:
        record, unreadable = saved.record(), False
    except RoleRecordError as why:
        log.warning("shopify_app: the saved roles can't be read store=%s why=%s",
                    who.person.store, why)
        record, unreadable = None, True
    staff = store_staff(who.http, person=who.person, version=who.app.admin_api_version)
    you = email_key(who.person.email)
    here = {**{p.email: p.name for p in staff or ()}, you: who.person.name}
    tied = record.assignments if record else {}
    return {
        "store": who.person.store,
        "you": {"email": you, "owner": who.person.owner},
        "offered": [{"name": name, "says": says, "own": False} for name, says in OFFERED.items()]
        # Whatever else is saved, the store added (or this page offered once, and now doesn't).
        + [{"name": name, "says": "", "own": True}
           for name in (record.roles if record else ()) if name not in OFFERED],
        "staff_list": staff is not None,
        "people": [{"email": email, "name": here.get(email, ""), "roles": list(tied.get(email, ())),
                    "saved": email in tied, "staff": staff is not None and email in here}
                   for email in {**tied, **here}],
        "digest": saved.digest,
        # The owner alone gets this far with a record that can't be read, to replace it.
        "unreadable": unreadable,
    }


def _refused(request: Request, status: int, error: str, why: object, **more) -> JSONResponse:
    log.info("shopify_app: refused method=%s status=%d error=%s why=%s",
             request.method, status, error, why)
    # App Bridge answers this header by asking once more with a new token.
    headers = {"X-Shopify-Retry-Invalid-Session-Request": "1"} if status == 401 else None
    return JSONResponse({"error": error, **more}, status_code=status, headers=headers)


def _page(request: Request) -> Response:
    """The page, to be shown only inside the admin of the store that asked for it."""
    store = request.query_params.get("shop", "")
    if not is_store(store):
        return HTMLResponse((_PAGE / "elsewhere.html").read_text(), headers={
            "Content-Security-Policy": "frame-ancestors 'none'"})
    shown = (_PAGE / "index.html").read_text().replace(
        "{{CLIENT_ID}}", html.escape(os.environ["SHOPIFY_CLIENT_ID"], quote=True))
    return HTMLResponse(shown, headers={
        "Content-Security-Policy":
            f"frame-ancestors https://{store} https://admin.shopify.com;"})


def build() -> FastAPI:
    api = FastAPI(title="EMS Shopify app", docs_url=None, redoc_url=None, openapi_url=None)

    @api.middleware("http")
    async def own_host_only(request: Request, call_next):
        host = request.headers.get("host", "").split(":")[0].lower()
        if host != os.environ["SHOPIFY_APP_HOST"]:
            return PlainTextResponse("Not found", status_code=404)
        answer = await call_next(request)
        answer.headers["Cache-Control"] = "no-store"
        answer.headers["X-Content-Type-Options"] = "nosniff"
        return answer

    for kind, (status, error) in _REFUSALS.items():
        def refuse(request: Request, why: Exception, status=status, error=error) -> Response:
            # Only this one's message is for the person: it says which entry is wrong.
            more = {"detail": str(why)} if isinstance(why, RoleRecordError) else {}
            return _refused(request, status, error, why, **more)
        api.exception_handler(kind)(refuse)

    @api.exception_handler(NotConfigured)
    def not_configured(request: Request, _why: Exception) -> Response:
        return _refused(request, 503, "not_configured", "see the error above")

    @api.exception_handler(RequestValidationError)
    def malformed(request: Request, why: RequestValidationError) -> Response:
        # Where, never what: FastAPI's own answer repeats the values sent.
        where = sorted({".".join(map(str, e["loc"])) for e in why.errors()})
        return _refused(request, 422, "invalid", where, detail=f"malformed: {', '.join(where)}")

    @api.get("/")
    def page(request: Request) -> Response:
        return _page(request)

    @api.get("/app.js")
    def script() -> Response:
        return Response((_PAGE / "app.js").read_text(), media_type="text/javascript")

    @api.get("/app.css")
    def style() -> Response:
        return Response((_PAGE / "app.css").read_text(), media_type="text/css")

    @api.post("/api/me")
    def me(who: OnPage = Depends(on_page)) -> dict:
        return {"store": who.person.store, "roles": add_person(
            who.http, person=who.person, version=who.app.admin_api_version, offered=OFFERED)}

    @api.get("/api/roles")
    def show(who: OnPage = Depends(on_page)) -> dict:
        saved = read_roles(who.http, store=who.person.store, token=who.person.token,
                           version=who.app.admin_api_version)
        if not may_change(who.person, saved, may_change_roles):
            raise NotAllowedError("neither the owner nor a tenant-admin")
        return _shown(who, saved)

    @api.put("/api/roles")
    def save(body: RolesAndPeople, who: OnPage = Depends(on_page)) -> dict:
        saved = save_roles(
            who.http, person=who.person, version=who.app.admin_api_version,
            offered=[*OFFERED, *own_roles(body.roles)],
            people=[(p.email, p.roles) for p in body.people], replaces=body.digest,
            rule=may_change_roles)
        return _shown(who, saved)

    return api
