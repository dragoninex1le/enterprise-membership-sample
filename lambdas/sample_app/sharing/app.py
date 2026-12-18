"""The sharing API's routes and its Lambda entry point (``sample_app.sharing.app.handler``)."""

from __future__ import annotations

import os
from dataclasses import asdict

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from mangum import Mangum
from pydantic import BaseModel

from porth_common.director import DirectorMiddleware as _BaseDirectorMiddleware
from porth_common.shared_content import assignments as asg
from porth_common.shared_content import layout, moves
from porth_common.shared_content import track as tr
from porth_common.shared_content.check import Caller
from porth_common.shared_content.storage import authorize

from .. import shared_content as sc
from .. import trace
from ..director import SampleAppDirector
from ..mapping_key import RestoreMappingKey
from ..routers.glossary import TermBody, with_history


class SharingDirector(SampleAppDirector):
    """Takes only requests the sharing authorizer allowed; every other Director refuses
    them (porth-common ``Director.SHARING``)."""

    SHARING = True


class _Middleware(_BaseDirectorMiddleware):
    def __init__(self, app) -> None:
        super().__init__(app, director_cls=SharingDirector)


def director(request: Request) -> SharingDirector:
    found = getattr(request.state, "director", None)
    if found is None:
        raise HTTPException(status_code=401, detail="not a sharing request")
    from ..routers import suppliers

    if suppliers.delegated(found):
        raise HTTPException(status_code=403, detail="delegated_principal_refused")
    return found


def context(d: SharingDirector = Depends(director)) -> tuple[sc.SharedContentStore, Caller, SharingDirector]:
    return sc.store_for(d), sc.caller_of(d), d


# ---- invoice templates shared with the reader ------------------------------------------

templates = APIRouter(prefix="/shared/templates", tags=["shared templates"])
T_REPO, T_TYPE = "invoice-templates", "template"


def _picture(d: SharingDirector, item: dict) -> str | None:
    bucket = os.environ.get("SHARED_CONTENT_PICTURES_BUCKET", "")
    if not (bucket and item.get("logo_key")):
        return None
    from porth_common.protocols.cloud_clients import OBJECT_STORE
    from porth_common.shared_content.sharing import picture_link

    return picture_link(d.client(OBJECT_STORE), bucket, item["logo_key"])


@templates.get("")
def shared_templates(ctx=Depends(context)) -> list[dict]:
    """Templates other tenants share with the reader's organisation or with everyone,
    each one checked."""
    store, caller, _ = ctx
    out = []
    for item in store.list_shared_with(T_REPO, T_TYPE, caller):
        if item.get("owner_tenant_id") == caller.tenant_id:
            continue
        if authorize(store, caller, sc.repository(T_REPO), T_TYPE, "view", item["object_id"]):
            out.append(sc.describe(T_REPO, item))
    return out


@templates.get("/{object_id}")
def shared_template(object_id: str, ctx=Depends(context)) -> dict:
    store, caller, d = ctx
    item = sc.require(store, caller, T_REPO, T_TYPE, "view", object_id)
    store.append(tr.record("read-shared", sc.ref(T_REPO, T_TYPE, object_id), caller,
                           rule="allowed", number=int(item["access_number"])))
    return {**sc.describe(T_REPO, item), "logo_url": _picture(d, item)}


@templates.post("/{object_id}/take-up", status_code=201)
def take_up(object_id: str, ctx=Depends(context)) -> dict:
    """Copy a shared template into the reader's own tenant. The copy is the reader's,
    cannot be shared on, and keeps the source's licence."""
    store, caller, _ = ctx
    item = sc.require(store, caller, T_REPO, T_TYPE, "take-up", object_id)
    try:
        number = moves.take_up(int(item["access_number"]),
                               sc.repository(T_REPO).object_type(T_TYPE))
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    content = {k: item[k] for k in ("name", "header", "footer", "payment_terms", "accent_colour")
               if k in item}
    copy = store.put(T_REPO, T_TYPE, {
        **content, "object_id": sc.new_id(caller.tenant_id), "owner_tenant_id": caller.tenant_id,
        "owner_organization_id": caller.organization_id, "created_by": caller.user_id,
        "created_at": sc.now(), "source": object_id, "access_number": number,
    })
    store.append(tr.record("take-up", sc.ref(T_REPO, T_TYPE, copy["object_id"]), caller,
                           rule="allowed", number=number,
                           source=sc.ref(T_REPO, T_TYPE, object_id)))
    return sc.describe(T_REPO, copy)


# ---- the shared glossary -----------------------------------------------------------------

glossary = APIRouter(prefix="/shared/glossary", tags=["shared glossary"])
G_REPO, G_TYPE, G_TRIBUTARY = "glossary", "term", "each-tenant"
GUARDIAN = "guardian"


@glossary.get("")
def root_terms(ctx=Depends(context)) -> list[dict]:
    store, caller, _ = ctx
    definition = sc.repository(G_REPO)
    return sorted(
        (sc.describe(G_REPO, i) for i in store.list_owned(G_REPO, G_TYPE, None)
         if authorize(store, caller, definition, G_TYPE, "view", i["object_id"])),
        key=lambda t: t.get("title", "").lower(),
    )


@glossary.get("/me")
def me(ctx=Depends(context)) -> dict:
    """Whether the reader is a guardian, so a screen knows what to offer."""
    store, caller, _ = ctx
    return {"tenant_id": caller.tenant_id, "user_id": caller.user_id,
            "roles": sorted(store.roles_held(G_REPO, caller))}


@glossary.get("/pending")
def pending(ctx=Depends(context)) -> list[dict]:
    """Proposed terms waiting for a guardian."""
    store, caller, _ = ctx
    definition = sc.repository(G_REPO)
    return [sc.describe(G_REPO, i) for i in store.list_shared_with(G_REPO, G_TYPE, caller, pending=True)
            if authorize(store, caller, definition, G_TYPE, "promote", i["object_id"])]


@glossary.get("/{object_id}")
def root_term(object_id: str, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return sc.describe(G_REPO, sc.require(store, caller, G_REPO, G_TYPE, "view", object_id))


@glossary.put("/{object_id}")
def edit_root_term(object_id: str, body: TermBody, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    item = sc.require(store, caller, G_REPO, G_TYPE, "edit", object_id)
    return sc.describe(G_REPO, store.put(G_REPO, G_TYPE, with_history(item, body, caller.user_id)))


@glossary.post("/{object_id}/promote", status_code=201)
def promote(object_id: str, ctx=Depends(context)) -> dict:
    """A guardian puts a proposed term into the shared root. The tenant's own term is
    not touched (nothing here writes another tenant's rows); the root holds a copy that
    names it as its source."""
    store, caller, _ = ctx
    definition = sc.repository(G_REPO)
    item = sc.require(store, caller, G_REPO, G_TYPE, "promote", object_id)
    proposed = int(item["access_number"])
    try:
        moves.approve(proposed, definition, G_TRIBUTARY)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    number = layout.build(
        object_access=definition.object_type(G_TYPE).all_actions(),
        sharing=layout.bit(definition.tributary(G_TRIBUTARY).bit),
        licence_audience=layout.read(proposed, layout.LICENCE_AUDIENCE.name),
        licence_cc=layout.read(proposed, layout.LICENCE_CC.name),
    )
    root = store.put(G_REPO, G_TYPE, {
        "title": item["title"], "slug": item.get("slug"), "body": item.get("body", ""),
        "see_also": item.get("see_also", []), "history": [], "edited_by": caller.user_id,
        "object_id": sc.new_id(None), "owner_tenant_id": None, "owner_organization_id": None,
        "source": object_id, "contributed_by_tenant": item["owner_tenant_id"],
        "created_at": sc.now(), "access_number": number,
    })
    store.append(tr.record("promote", sc.ref(G_REPO, G_TYPE, root["object_id"]), caller,
                           rule="allowed", number=number, tributary=G_TRIBUTARY,
                           source=sc.ref(G_REPO, G_TYPE, object_id)))
    return sc.describe(G_REPO, root)


# response_model=None, response_class=Response: FastAPI 0.111 (the Lambda's pin) reads
# `-> None` under `from __future__ import annotations` as a response model and refuses a 204.
@glossary.delete("/{object_id}", status_code=204, response_model=None, response_class=Response)
def delete_root_term(object_id: str, ctx=Depends(context)) -> None:
    store, caller, _ = ctx
    sc.require(store, caller, G_REPO, G_TYPE, "delete", object_id)
    store.append(tr.record("delete", sc.ref(G_REPO, G_TYPE, object_id), caller, rule="allowed"))
    store.delete(G_REPO, G_TYPE, object_id)


class GuardianBody(BaseModel):
    tenant_id: str
    user_id: str


def _guard(caller: Caller) -> None:
    if "glossary.guard" not in caller.permissions:
        raise HTTPException(status_code=403, detail="permission_denied")


def _for_own_tenant(caller: Caller, tenant_id: str) -> bool:
    """A tenant admin (glossary.guard, which Porth grants to every tenant's admin role)
    appoints and removes their own tenant's guardians: EMS does that for them, as the
    application (PORTH-722, Richard 2026-12-18). Anyone else's, only a guardian does."""
    return tenant_id == caller.tenant_id


@glossary.get("/guardians/all")
def guardians(ctx=Depends(context)) -> list[dict]:
    store, caller, _ = ctx
    _guard(caller)
    return [asdict(a) for a in store.holders(G_REPO, sc.ROOT, GUARDIAN)]


@glossary.post("/guardians", status_code=201)
def appoint(body: GuardianBody, ctx=Depends(context)) -> dict:
    """A tenant admin appoints someone from their own tenant, the first guardian
    included; a guardian appoints anyone."""
    store, caller, _ = ctx
    _guard(caller)
    a = asg.Assignment(G_REPO, sc.ROOT, GUARDIAN, body.tenant_id, body.user_id)
    admin = _for_own_tenant(caller, body.tenant_id)
    try:
        asg.appoint(_Assignments(store), sc.repository(G_REPO), a,
                    appointer=(caller.tenant_id, caller.user_id), by_application=admin)
    except asg.AssignmentRefused as exc:
        raise sc.refused(exc) from exc
    store.append(tr.record("appoint", sc.ref(G_REPO, G_TYPE, f"{sc.ROOT}:guardians"), caller,
                           rule="tenant-admin" if admin else "allowed"))
    return asdict(a)


# response_model=None, response_class=Response: FastAPI 0.111 (the Lambda's pin) reads
# `-> None` under `from __future__ import annotations` as a response model and refuses a 204.
@glossary.delete("/guardians/{tenant_id}/{user_id}", status_code=204, response_model=None,
                 response_class=Response)
def end_assignment(tenant_id: str, user_id: str, ctx=Depends(context)) -> None:
    """A tenant admin removes their own tenant's guardian; a guardian removes anyone's.
    The glossary keeps its last guardian either way."""
    store, caller, _ = ctx
    _guard(caller)
    a = asg.Assignment(G_REPO, sc.ROOT, GUARDIAN, tenant_id, user_id)
    admin = _for_own_tenant(caller, tenant_id)
    try:
        asg.end(_Assignments(store), sc.repository(G_REPO), a,
                appointer=(caller.tenant_id, caller.user_id), by_application=admin)
    except asg.AssignmentRefused as exc:
        raise sc.refused(exc) from exc
    store.append(tr.record("end-assignment", sc.ref(G_REPO, G_TYPE, f"{sc.ROOT}:guardians"),
                           caller, rule="tenant-admin" if admin else "allowed"))


class _Assignments:
    """The store, as porth-common's AssignmentStore."""

    def __init__(self, store: sc.SharedContentStore) -> None:
        self.store = store

    def holders(self, repository, root, role):
        return self.store.holders(repository, root, role)

    def put(self, assignment):
        self.store.put_assignment(assignment)

    def delete(self, assignment):
        self.store.delete_assignment(assignment)

    def held_by(self, tenant_id, user_id=None):  # departures run from the event consumer
        raise NotImplementedError


def build() -> FastAPI:
    from ..handler import _allow_credentials, _allowed_origins, _origin_regex

    api = FastAPI(title="EMS sharing API")
    api.include_router(templates)
    api.include_router(glossary)
    api.add_middleware(_Middleware)
    api.add_middleware(
        CORSMiddleware, allow_origins=_allowed_origins, allow_origin_regex=_origin_regex,
        allow_credentials=_allow_credentials,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "X-CSRF-Token", "X-Porth-Environment"],
        max_age=600,
    )
    api.add_middleware(trace.RequestTrace)
    api.add_middleware(RestoreMappingKey)
    return api


app = build()
handler = Mangum(app, lifespan="off")
