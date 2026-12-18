"""The glossary: a writer's own terms (Porth repositories, shared-root shape).

EMS's glossary works like a small wiki, shaped like ElegansPedia: one shared root every
tenant reads. A term is added from its writer's tenant through three approval points
(PORTH-722, Richard 2026-12-18):

1. **tenant**: an approver in the writer's own tenant; then the whole tenant reads it;
2. **organisation**: an approver in the organisation; then its tenants read it;
3. **everyone**: an approver for every tenant; then it is part of the shared root.

Each point needs approval and needs the one before it. The term stays one row, owned
by its writer's tenant, and each approval widens how far it reaches. Who approves where
is an appointment (``sample_app.sharing``), and the permissions for each act are
declared in deploy/sample-app/permissions.json.

This router is the writer's side, on their own tenant's partition: writing a term
(which proposes it at the tenant point as it is saved), editing it until it is approved
anywhere, proposing it on, withdrawing a proposal, and deleting a term nobody else
reads yet. Reading the glossary, the approver's desk, suggesting a change to a term and
appointments are behind the sharing authorizer, in ``sample_app.sharing``.

Terms are created under an open licence (public, attribution), because proposing one
beyond the tenant offers it to other tenants: the licence gate refuses a narrower one.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from porth_common.shared_content import layout, moves
from porth_common.shared_content import track as tr

from .. import shared_content as sc
from ..dependencies import porth, require_permission
from ..director import SampleAppDirector

REPO, TYPE = "glossary", "term"
#: The path, narrowest first.
POINTS = ("tenant", "organisation", "everyone")
router = APIRouter(prefix="/sample/glossary", tags=["glossary"])


class TermBody(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    #: Markdown. ``[[Other term]]`` links to another term by title.
    body: str = Field("", max_length=20000)
    see_also: list[str] = Field(default_factory=list, max_length=20)


class PointBody(BaseModel):
    point: str


def slug(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")


def with_history(item: dict, body: TermBody, user: str) -> dict:
    """The term with *body* applied, its previous text kept as a revision."""
    history = list(item.get("history") or [])
    if item.get("body") is not None:
        history.append({"title": item.get("title"), "body": item.get("body"),
                        "edited_by": item.get("edited_by"), "at": item.get("updated_at")})
    return {**item, **body.model_dump(), "slug": slug(body.title), "edited_by": user,
            "history": history[-sc.HISTORY_KEEP:]}


def point_of(key: str) -> str:
    if key not in POINTS:
        raise HTTPException(status_code=422, detail=f"no such point: {key!r}")
    return key


def reached(item: dict) -> list[str]:
    """The points the term is approved into, narrowest first."""
    return sc.describe(REPO, item)["tributaries"]["shared"]


def widest(item: dict) -> str | None:
    """The widest point the term is approved into: where a change to it is decided. The
    shared root's own terms are every tenant's."""
    if item.get("owner_tenant_id") is None:
        return "everyone"
    shared = set(reached(item))
    return next((p for p in reversed(POINTS) if p in shared), None)


def waiting_at(item: dict) -> list[str]:
    return sc.describe(REPO, item)["tributaries"]["pending"]


def status(item: dict) -> dict:
    """Where the term stands, for the screens."""
    shared = reached(item)
    return {
        "approved_to": widest(item),
        "waiting_at": waiting_at(item),
        "approved": shared,
        "sent_back": item.get("sent_back"),
    }


def describe(item: dict) -> dict:
    return {**sc.describe(REPO, item), "status": status(item)}


def propose_to(store, caller, object_id: str, point: str) -> dict:
    """Offer the term at *point*. The check decides who may (its writer, or the approver
    of the point before); the move refuses a point out of order."""
    item = sc.require(store, caller, REPO, TYPE, f"propose-{point}", object_id)
    try:
        number = moves.share(int(item["access_number"]), sc.repository(REPO), point)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    item = {**item, "access_number": number, "proposed_at": sc.now()}
    item.pop("sent_back", None)
    store.append(tr.record("share", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=number, tributary=point))
    return describe(store.put(REPO, TYPE, item))


def _ctx(director):
    return sc.store_for(director), sc.caller_of(director)


def _unreached(item: dict) -> None:
    """A term already approved somewhere is read by others: it changes by suggestion."""
    if reached(item):
        raise HTTPException(status_code=409, detail={
            "reason": "already_approved",
            "detail": "others read this term now; suggest a change instead"})


@router.get("/mine", dependencies=[Depends(require_permission("glossary.read"))])
def my_terms(director: SampleAppDirector = Depends(porth)) -> list[dict]:
    """The terms this user wrote, each with where it stands."""
    store, caller = _ctx(director)
    return [describe(i) for i in store.list_owned(REPO, TYPE, caller.tenant_id)
            if i.get("writer_user_id") == caller.user_id]


@router.post("/mine", status_code=201, dependencies=[Depends(require_permission("glossary.write"))])
def add_term(body: TermBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """Write a term. It is proposed at the tenant point as it is saved, so only its
    writer and the tenant's approvers see it until it is approved."""
    store, caller = _ctx(director)
    number = layout.build(
        object_access=sc.repository(REPO).object_type(TYPE).all_actions(),
        licence_audience=layout.LICENCE_PUBLIC, licence_cc=layout.CC_ATTRIBUTION,
    )
    item = with_history({}, body, caller.user_id)
    item.update(object_id=sc.new_id(caller.tenant_id), owner_tenant_id=caller.tenant_id,
                owner_organization_id=caller.organization_id, writer_user_id=caller.user_id,
                created_by=caller.user_id, created_at=sc.now(), history=[])
    store.put(REPO, TYPE, {**item, "access_number": number})
    return propose_to(store, caller, item["object_id"], "tenant")


@router.get("/mine/{object_id}", dependencies=[Depends(require_permission("glossary.read"))])
def read_term(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    return describe(sc.require(store, caller, REPO, TYPE, "view", object_id))


@router.put("/mine/{object_id}", dependencies=[Depends(require_permission("glossary.write"))])
def edit_term(object_id: str, body: TermBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """The writer edits their term until it is approved anywhere."""
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    _unreached(item)
    return describe(store.put(REPO, TYPE, with_history(item, body, caller.user_id)))


@router.post("/mine/{object_id}/propose", dependencies=[Depends(require_permission("glossary.write"))])
def propose(object_id: str, body: PointBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """Offer the term at the next point (or again, after it was sent back)."""
    store, caller = _ctx(director)
    return propose_to(store, caller, object_id, point_of(body.point))


@router.post("/mine/{object_id}/withdraw", dependencies=[Depends(require_permission("glossary.write"))])
def withdraw(object_id: str, body: PointBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """Take back a proposal that is still waiting. What is already approved stays."""
    store, caller = _ctx(director)
    point = point_of(body.point)
    item = sc.require(store, caller, REPO, TYPE, "withdraw", object_id)
    if point not in waiting_at(item):
        raise HTTPException(status_code=409, detail={"reason": "not_waiting",
                                                     "detail": f"nothing waits at {point}"})
    number = moves.unshare(int(item["access_number"]), sc.repository(REPO), point)
    store.append(tr.record("unshare", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=number, tributary=point))
    return describe(store.put(REPO, TYPE, {**item, "access_number": number}))


# response_model=None and an empty Response: with `from __future__ import
# annotations`, FastAPI 0.111 (the version the Lambda pins) reads `-> None` as a
# NoneType response model and refuses a 204 at import, taking the whole app down.
@router.delete("/mine/{object_id}", status_code=204, response_model=None,
               response_class=Response,
               dependencies=[Depends(require_permission("glossary.write"))])
def delete_term(object_id: str, director: SampleAppDirector = Depends(porth)) -> None:
    """The writer deletes a term nobody else reads yet."""
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "delete", object_id)
    _unreached(item)
    store.append(tr.record("delete", sc.ref(REPO, TYPE, object_id), caller, rule="allowed"))
    store.delete(REPO, TYPE, object_id)
