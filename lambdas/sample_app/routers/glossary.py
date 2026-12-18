"""The glossary: this tenant's own additions (Porth repositories, shared-root shape).

EMS's glossary works like a small wiki. One shared root holds the terms every tenant
reads; a tenant also keeps terms of its own, which only it sees. A tenant may propose
one of its terms for the shared root, and a guardian promotes it there.

This router is the tenant's side: its additions, and proposing or withdrawing one. The
shared root (reading, guardian edits, promotion, appointing guardians) is behind the
sharing authorizer, in ``sample_app.sharing``.

Additions are created under an open licence (public, attribution), because proposing
one offers it to every tenant: the licence gate refuses a narrower one.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field

from porth_common.shared_content import layout, moves
from porth_common.shared_content import track as tr

from .. import shared_content as sc
from ..dependencies import porth, require_permission
from ..director import SampleAppDirector

REPO, TYPE, TRIBUTARY = "glossary", "term", "each-tenant"
router = APIRouter(prefix="/sample/glossary", tags=["glossary"])


class TermBody(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    #: Markdown. ``[[Other term]]`` links to another term by title.
    body: str = Field("", max_length=20000)
    see_also: list[str] = Field(default_factory=list, max_length=20)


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


def _ctx(director):
    return sc.store_for(director), sc.caller_of(director)


@router.get("/mine", dependencies=[Depends(require_permission("glossary.read"))])
def my_terms(director: SampleAppDirector = Depends(porth)) -> list[dict]:
    store, caller = _ctx(director)
    return [sc.describe(REPO, i) for i in store.list_owned(REPO, TYPE, caller.tenant_id)]


@router.post("/mine", status_code=201, dependencies=[Depends(require_permission("glossary.write"))])
def add_term(body: TermBody, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    number = layout.build(
        object_access=sc.repository(REPO).object_type(TYPE).all_actions(),
        licence_audience=layout.LICENCE_PUBLIC, licence_cc=layout.CC_ATTRIBUTION,
    )
    item = with_history({}, body, caller.user_id)
    item.update(object_id=sc.new_id(caller.tenant_id), owner_tenant_id=caller.tenant_id,
                owner_organization_id=caller.organization_id, created_at=sc.now(), history=[])
    return sc.describe(REPO, store.put(REPO, TYPE, {**item, "access_number": number}))


@router.get("/mine/{object_id}", dependencies=[Depends(require_permission("glossary.read"))])
def read_term(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    return sc.describe(REPO, sc.require(store, caller, REPO, TYPE, "view", object_id))


@router.put("/mine/{object_id}", dependencies=[Depends(require_permission("glossary.write"))])
def edit_term(object_id: str, body: TermBody, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    return sc.describe(REPO, store.put(REPO, TYPE, with_history(item, body, caller.user_id)))


@router.post("/mine/{object_id}/propose", dependencies=[Depends(require_permission("glossary.write"))])
def propose(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    """Offer this term for the shared glossary. It waits for a guardian."""
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "propose", object_id)
    try:
        number = moves.share(int(item["access_number"]), sc.repository(REPO), TRIBUTARY)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    item = store.put(REPO, TYPE, {**item, "access_number": number, "proposed_at": sc.now()})
    store.append(tr.record("share", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=number, tributary=TRIBUTARY))
    return sc.describe(REPO, item)


@router.post("/mine/{object_id}/withdraw", dependencies=[Depends(require_permission("glossary.write"))])
def withdraw(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "withdraw", object_id)
    try:
        number = moves.unshare(int(item["access_number"]), sc.repository(REPO), TRIBUTARY)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    store.append(tr.record("unshare", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=number, tributary=TRIBUTARY))
    return sc.describe(REPO, store.put(REPO, TYPE, {**item, "access_number": number}))


# response_model=None and an empty Response: with `from __future__ import
# annotations`, FastAPI 0.111 (the version the Lambda pins) reads `-> None` as a
# NoneType response model and refuses a 204 at import, taking the whole app down.
@router.delete("/mine/{object_id}", status_code=204, response_model=None,
               response_class=Response,
               dependencies=[Depends(require_permission("glossary.write"))])
def delete_term(object_id: str, director: SampleAppDirector = Depends(porth)) -> None:
    store, caller = _ctx(director)
    sc.require(store, caller, REPO, TYPE, "delete", object_id)
    store.append(tr.record("delete", sc.ref(REPO, TYPE, object_id), caller, rule="allowed"))
    store.delete(REPO, TYPE, object_id)
