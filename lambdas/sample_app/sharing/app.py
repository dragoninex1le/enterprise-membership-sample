"""The sharing API's routes and its Lambda entry point (``sample_app.sharing.app.handler``)."""

from __future__ import annotations

import os
from dataclasses import asdict, replace

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from mangum import Mangum
from pydantic import BaseModel, Field

from porth_common.director import DirectorMiddleware as _BaseDirectorMiddleware
from porth_common.shared_content import assignments as asg
from porth_common.shared_content import check, moves
from porth_common.shared_content import track as tr
from porth_common.shared_content.check import Caller
from porth_common.shared_content.storage import authorize

from .. import shared_content as sc
from .. import trace
from ..director import SampleAppDirector
from ..mapping_key import RestoreMappingKey
from ..routers import glossary as gl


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
#
# One shared root every tenant reads (ElegansPedia's shape). A term travels from its
# writer's tenant through three approval points, one row throughout (routers/glossary.py
# says how). Here: the glossary as each reader has it, the approver's desk, approving
# and sending back, suggesting a change to a term others read, and appointments.

glossary = APIRouter(prefix="/shared/glossary", tags=["shared glossary"])
G_REPO, G_TYPE = gl.REPO, gl.TYPE


class DecisionBody(BaseModel):
    point: str
    reason: str = Field("", max_length=2000)


class ReasonBody(BaseModel):
    reason: str = Field("", max_length=2000)


class AppointBody(BaseModel):
    point: str
    tenant_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    #: The appointee's organisation, as the screen that picked the tenant knew it.
    organization_id: str | None = None


def _definition():
    return sc.repository(G_REPO)


def _as_reader(store: sc.SharedContentStore, caller: Caller, object_id: str) -> bool:
    """Whether the term has reached *caller* as a reader: the check with only the facts
    every reader has (no appointment, not its writer). An approver's view of a term
    waiting at their point is not the term reaching them."""
    facts = store.facts(G_REPO, G_TYPE, object_id, caller)
    if facts is None:
        return False
    return bool(check.check(caller, _definition(), G_TYPE, "view",
                            replace(facts, assigned_roles=frozenset(), writer_user_id=None)))


def _allowed(store, caller, action: str, object_id: str) -> bool:
    return bool(authorize(store, caller, _definition(), G_TYPE, action, object_id))


def _term(item: dict, caller: Caller) -> dict:
    """A term as a reader sees it: its suggestions are shown only to whoever made them
    (the desk shows them to the approver), and so are suggestions sent back."""
    mine = [s for s in item.get("suggestions") or [] if s.get("by_user") == caller.user_id
            and s.get("by_tenant") == caller.tenant_id]
    returned = [s for s in item.get("returned") or [] if s.get("by_user") == caller.user_id
                and s.get("by_tenant") == caller.tenant_id]
    out = gl.describe(item)
    out.pop("suggestions", None)
    out.pop("returned", None)
    return {**out, "my_suggestions": mine, "my_returned": returned}


@glossary.get("")
def read_glossary(ctx=Depends(context)) -> list[dict]:
    """Every term that has reached the reader: the shared root's, their organisation's
    and their tenant's approved terms."""
    store, caller, _ = ctx
    return sorted(
        (_term(i, caller) for i in store.list_candidates(G_REPO, G_TYPE, caller)
         if _as_reader(store, caller, i["object_id"])),
        key=lambda t: t.get("title", "").lower(),
    )


@glossary.get("/me")
def me(ctx=Depends(context)) -> dict:
    """Who the reader is to the glossary: where they approve (appointed there) and where
    they may appoint (they hold that point's permission), so a screen knows what to offer."""
    store, caller, _ = ctx
    definition = _definition()
    held = store.roles_held(G_REPO, caller)
    return {
        "tenant_id": caller.tenant_id, "user_id": caller.user_id,
        "organization_id": caller.organization_id, "platform_operator": caller.platform_operator,
        "approves": [t.key for t in definition.tributaries if t.approved_by in held],
        "appoints": [t.key for t in definition.tributaries
                     if t.appoint_permission in caller.permissions],
        "points": [{"key": t.key, "audience": t.audience, "after": t.after}
                   for t in sorted(definition.tributaries, key=lambda t: gl.POINTS.index(t.key))],
    }


@glossary.get("/desk")
def desk(ctx=Depends(context)) -> list[dict]:
    """What waits for the reader to decide, within their reach: terms proposed at a point
    they approve, and suggested changes to terms whose widest point they approve. Each
    term in full, with who wrote it and from which tenant."""
    store, caller, _ = ctx
    out = []
    for item in store.list_candidates(G_REPO, G_TYPE, caller):
        oid = item["object_id"]
        for point in gl.waiting_at(item):
            if _allowed(store, caller, f"approve-{point}", oid):
                out.append({"kind": "proposal", "point": point, "term": gl.describe(item)})
        point = gl.widest(item)
        if point and item.get("suggestions") and _allowed(store, caller, f"approve-{point}", oid):
            for s in item["suggestions"]:
                out.append({"kind": "change", "point": point, "suggestion": s,
                            "term": gl.describe({k: v for k, v in item.items() if k != "suggestions"})})
    return sorted(out, key=lambda e: e["term"].get("title", "").lower())


@glossary.get("/appointments")
def appointments(ctx=Depends(context)) -> list[dict]:
    """Everyone appointed at every point that the reader may appoint at, within their
    reach: a tenant admin their own tenant's and organisation's. A platform admin sees
    every point's, including the ones a tenant admin appoints (PORTH-758)."""
    store, caller, _ = ctx
    definition = _definition()
    out = []
    for row in store.assignments(G_REPO):
        point = definition.approval_point(row["role"])
        if point is None:
            continue
        if not caller.platform_operator and point.appoint_permission not in caller.permissions:
            continue
        if not (caller.platform_operator or point.audience in ("each-tenant", "public")
                or (point.audience == "tenant" and row["tenant_id"] == caller.tenant_id)
                or (point.audience == "organisation"
                    and row.get("organization_id") == caller.organization_id)):
            continue
        out.append({"point": point.key, **row})
    return sorted(out, key=lambda r: (gl.POINTS.index(r["point"]), r["tenant_id"], r["user_id"]))


@glossary.post("/appointments", status_code=201)
def appoint(body: AppointBody, ctx=Depends(context)) -> dict:
    """Appoint someone to approve at a point. Porth decides: the appointer holds the
    point's appointment permission, and the appointee is within their reach."""
    store, caller, _ = ctx
    point = _point(body.point)
    a = asg.Assignment(G_REPO, sc.ROOT, point.approved_by, body.tenant_id, body.user_id)
    org = _appointee_org(caller, point, body.tenant_id, body.organization_id)
    try:
        asg.appoint(_Assignments(store, org), _definition(), a, by=caller,
                    appointee_organization_id=org)
    except asg.AssignmentRefused as exc:
        raise sc.refused(exc) from exc
    store.append(tr.record("appoint", sc.ref(G_REPO, G_TYPE, f"{sc.ROOT}:appointments"), caller,
                           rule="allowed", tributary=point.key))
    return {"point": point.key, **(store.assignment(a) or asdict(a))}


# response_model=None, response_class=Response: FastAPI 0.111 (the Lambda's pin) reads
# `-> None` under `from __future__ import annotations` as a response model and refuses a 204.
@glossary.delete("/appointments/{point_key}/{tenant_id}/{user_id}", status_code=204,
                 response_model=None, response_class=Response)
def end_appointment(point_key: str, tenant_id: str, user_id: str, ctx=Depends(context)) -> None:
    """Remove an approver, under the same rule. A point keeps its last approver."""
    store, caller, _ = ctx
    point = _point(point_key)
    a = asg.Assignment(G_REPO, sc.ROOT, point.approved_by, tenant_id, user_id)
    row = store.assignment(a)
    if row is None:
        raise HTTPException(status_code=404, detail="not_appointed")
    try:
        asg.end(_Assignments(store), _definition(), a, by=caller,
                appointee_organization_id=row.get("organization_id"))
    except asg.AssignmentRefused as exc:
        raise sc.refused(exc) from exc
    store.append(tr.record("end-assignment", sc.ref(G_REPO, G_TYPE, f"{sc.ROOT}:appointments"),
                           caller, rule="allowed", tributary=point.key))


def _point(key: str):
    found = _definition().tributary(gl.point_of(key))
    if found is None or found.approved_by is None:
        raise HTTPException(status_code=422, detail=f"nobody is appointed at {key!r}")
    return found


def _appointee_org(caller: Caller, point, tenant_id: str, given: str | None) -> str | None:
    """The appointee's organisation, which an organisation point's reach is measured by.
    Your own tenant's is yours. For anyone else's, EMS has no way to look a tenant's
    organisation up, so it trusts the screen only where reach does not depend on it: a
    platform operator reaches every tenant, and an every-tenant point any tenant."""
    if tenant_id == caller.tenant_id:
        return caller.organization_id
    if caller.platform_operator or point.audience in ("each-tenant", "public"):
        return given
    return None  # an organisation point outside your own tenant: Porth refuses it


@glossary.get("/{object_id}")
def read_term(object_id: str, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return _term(sc.require(store, caller, G_REPO, G_TYPE, "view", object_id), caller)


@glossary.get("/{object_id}/permissions")
def term_permissions(object_id: str, ctx=Depends(context)) -> dict:
    """What the term carries and allows, by object role, and what the check decides for
    the reader on each action. Whoever may view the term may see this."""
    store, caller, _ = ctx
    item = sc.require(store, caller, G_REPO, G_TYPE, "view", object_id)
    return sc.permissions(G_REPO, G_TYPE, item, caller,
                          frozenset(store.roles_held(G_REPO, caller)))


@glossary.post("/{object_id}/propose")
def propose(object_id: str, body: gl.PointBody, ctx=Depends(context)) -> dict:
    """Offer a term at the next point: its writer, or the approver of the point before
    (who reaches it there, in another tenant of the organisation)."""
    store, caller, _ = ctx
    return gl.propose_to(store, caller, object_id, gl.point_of(body.point))


@glossary.post("/{object_id}/approve")
def approve(object_id: str, body: gl.PointBody, ctx=Depends(context)) -> dict:
    """Approve a term waiting at a point: it now reaches that point's audience."""
    store, caller, _ = ctx
    point = gl.point_of(body.point)
    item = sc.require(store, caller, G_REPO, G_TYPE, f"approve-{point}", object_id)
    try:
        number = moves.approve(int(item["access_number"]), _definition(), point)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    store.append(tr.record("approve", sc.ref(G_REPO, G_TYPE, object_id), caller, rule="allowed",
                           number=number, tributary=point))
    item = {**item, "access_number": number, "approved_at": sc.now()}
    item.pop("sent_back", None)
    return gl.describe(store.put(G_REPO, G_TYPE, item))


@glossary.post("/{object_id}/decline")
def decline(object_id: str, body: DecisionBody, ctx=Depends(context)) -> dict:
    """Send back a term waiting at a point, with a reason its writer reads."""
    store, caller, _ = ctx
    point = gl.point_of(body.point)
    item = sc.require(store, caller, G_REPO, G_TYPE, f"decline-{point}", object_id)
    try:
        number = moves.decline(int(item["access_number"]), _definition(), point)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    store.append(tr.record("decline", sc.ref(G_REPO, G_TYPE, object_id), caller, rule="allowed",
                           number=number, tributary=point, reason=body.reason or None))
    sent_back = {"point": point, "reason": body.reason, "by_user": caller.user_id,
                 "by_tenant": caller.tenant_id, "at": sc.now()}
    return gl.describe(store.put(G_REPO, G_TYPE, {**item, "access_number": number,
                                                  "sent_back": sent_back}))


@glossary.post("/{object_id}/suggestions", status_code=201)
def suggest(object_id: str, body: gl.TermBody, ctx=Depends(context)) -> dict:
    """Suggest a change to a term others read. It waits for an approver at the term's
    widest point; until then every reader sees the current text."""
    store, caller, _ = ctx
    item = sc.require(store, caller, G_REPO, G_TYPE, "suggest", object_id)
    if gl.widest(item) is None:
        raise HTTPException(status_code=409, detail={
            "reason": "not_approved_yet",
            "detail": "nobody else reads this term yet; its writer edits it"})
    suggestion = {**body.model_dump(), "id": sc.new_id(caller.tenant_id).split(":")[1],
                  "by_user": caller.user_id, "by_tenant": caller.tenant_id, "at": sc.now()}
    # A suggestion moves nothing, so the track records only the decision on it.
    store.put(G_REPO, G_TYPE, {**item, "suggestions": [*(item.get("suggestions") or []), suggestion]})
    return suggestion


def _deciding(store, caller, object_id: str, act: str) -> tuple[dict, str]:
    """The term and its widest point, once the check allows *caller* to *act* (approve
    or decline) there: a suggested change is decided where the term reaches furthest."""
    item = sc.require(store, caller, G_REPO, G_TYPE, "view", object_id)
    point = gl.widest(item)
    if point is None:
        raise HTTPException(status_code=409, detail={"reason": "not_approved_yet",
                                                     "detail": "nobody else reads this term yet"})
    return sc.require(store, caller, G_REPO, G_TYPE, f"{act}-{point}", object_id), point


def _suggestion(item: dict, suggestion_id: str) -> dict:
    found = next((s for s in item.get("suggestions") or [] if s["id"] == suggestion_id), None)
    if found is None:
        raise HTTPException(status_code=404, detail="no_such_suggestion")
    return found


@glossary.post("/{object_id}/suggestions/{suggestion_id}/accept")
def accept_suggestion(object_id: str, suggestion_id: str, ctx=Depends(context)) -> dict:
    """An approver at the term's widest point accepts a suggested change: the term takes
    the new text, and the old one is kept in its history."""
    store, caller, _ = ctx
    item, point = _deciding(store, caller, object_id, "approve")
    s = _suggestion(item, suggestion_id)
    changed = gl.with_history(item, gl.TermBody(title=s["title"], body=s.get("body", ""),
                                                see_also=s.get("see_also", [])), s["by_user"])
    changed["suggestions"] = [x for x in item["suggestions"] if x["id"] != suggestion_id]
    store.append(tr.record("approve", sc.ref(G_REPO, G_TYPE, object_id), caller,
                           rule="change", tributary=point))
    return gl.describe(store.put(G_REPO, G_TYPE, changed))


@glossary.post("/{object_id}/suggestions/{suggestion_id}/decline")
def decline_suggestion(object_id: str, suggestion_id: str, body: ReasonBody,
                       ctx=Depends(context)) -> dict:
    """Send back a suggested change, with a reason the person who suggested it reads."""
    store, caller, _ = ctx
    item, point = _deciding(store, caller, object_id, "decline")
    s = _suggestion(item, suggestion_id)
    returned = {**s, "reason": body.reason, "declined_by": caller.user_id,
                "declined_by_tenant": caller.tenant_id, "declined_at": sc.now()}
    store.append(tr.record("decline", sc.ref(G_REPO, G_TYPE, object_id), caller,
                           rule="change", tributary=point, reason=body.reason or None))
    item = {**item, "suggestions": [x for x in item["suggestions"] if x["id"] != suggestion_id],
            "returned": [*(item.get("returned") or []), returned][-sc.HISTORY_KEEP:]}
    return gl.describe(store.put(G_REPO, G_TYPE, item))


# response_model=None, response_class=Response: FastAPI 0.111 (the Lambda's pin) reads
# `-> None` under `from __future__ import annotations` as a response model and refuses a 204.
@glossary.delete("/{object_id}", status_code=204, response_model=None, response_class=Response)
def delete_root_term(object_id: str, ctx=Depends(context)) -> None:
    """An every-tenant approver removes one of the shared root's own terms (a copy the
    earlier promotion made). A tenant's term is deleted by its writer, on their side."""
    store, caller, _ = ctx
    if sc.owner_of(object_id) is not None:
        raise HTTPException(status_code=409, detail={
            "reason": "not_a_root_term", "detail": "a tenant's term is deleted by its writer"})
    sc.require(store, caller, G_REPO, G_TYPE, "delete", object_id)
    store.append(tr.record("delete", sc.ref(G_REPO, G_TYPE, object_id), caller, rule="allowed"))
    store.delete(G_REPO, G_TYPE, object_id)


class _Assignments:
    """The store, as porth-common's AssignmentStore. *organization_id* is the appointee's,
    kept on the row for the screens."""

    def __init__(self, store: sc.SharedContentStore, organization_id: str | None = None) -> None:
        self.store = store
        self.organization_id = organization_id

    def holders(self, repository, root, role):
        return self.store.holders(repository, root, role)

    def put(self, assignment):
        self.store.put_assignment(assignment, self.organization_id)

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
