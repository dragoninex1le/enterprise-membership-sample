"""The sharing API's routes and its Lambda entry point (``sample_app.sharing.app.handler``).

Three repositories are read here: invoice templates other groups shared (this module;
PORTH-780), and the shared glossary and people's expenses, all of whose routes are on this API
(``sample_app.sharing.glossary``, PORTH-779; ``sample_app.sharing.expenses``, PORTH-722). Every object is checked by Porth's
repository check on every request before it is returned or changed.
"""

from __future__ import annotations

import os
from dataclasses import asdict, replace

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from mangum import Mangum
from pydantic import BaseModel, Field

from porth_common.shared_content import check, moves
from porth_common.shared_content import track as tr

from .. import shared_content as sc
from .. import trace
from ..approvals import ReasonedStepBody, StepBody
from ..invoice_templates import APPROVALS, FIELDS, REPO as T_REPO, TYPE as T_TYPE, describe, for_reader
from ..mapping_key import RestoreMappingKey
from . import expenses, glossary
from .session import Middleware, SharingDirector, context, director  # noqa: F401  (re-exported)

# ---- invoice templates shared with the reader ------------------------------------------

templates = APIRouter(prefix="/shared/templates", tags=["shared templates"])
#: Taking up a copy is a reader's route, so it carries the reader's permission (PORTH-780).
ADOPT = "templates.adopt"


class ReasonBody(BaseModel):
    reason: str = Field("", max_length=2000)


def _picture(d: SharingDirector, item: dict) -> str | None:
    bucket = os.environ.get("SHARED_CONTENT_PICTURES_BUCKET", "")
    if not (bucket and item.get("logo_key")):
        return None
    from porth_common.protocols.cloud_clients import OBJECT_STORE
    from porth_common.shared_content.sharing import picture_link

    return picture_link(d.client(OBJECT_STORE), bucket, item["logo_key"])


@templates.get("")
def shared_templates(ctx=Depends(context)) -> list[dict]:
    """Templates shared into the reader's template groups (a created group they are in, their
    whole tenant, their organisation's or everyone's) that none of their own groups owns, each
    checked as a reader (an approver's view of one waiting at their step is the desk, not this
    list)."""
    store, caller, _ = ctx
    repository, reader = sc.repository(T_REPO), replace(caller, approves=frozenset())
    return [for_reader(item, caller) for item in store.shared_with_caller(T_REPO, T_TYPE, caller)
            if not store.owns(caller, item)
            and check.check(reader, repository, T_TYPE, "view", sc.facts_of(item))]


# ---- proposing a template, and what its approver groups do (PORTH-790). None of these reads
# ---- a permission: being in the group is what allows it. "/desk" comes before
# ---- "/{object_id}", which would take it for a template's id.


@templates.get("/desk")
def template_desk(ctx=Depends(context)) -> dict:
    """The steps the caller's groups approve for templates, and what waits there: templates
    proposed, and edits held."""
    store, caller, _ = ctx
    return {"desks": [asdict(d) for d in check.desks(caller, sc.repository(T_REPO))],
            "waiting": sorted(APPROVALS.desk(store, caller),
                              key=lambda e: e["template"].get("name", "").lower())}


@templates.post("/{object_id}/share")
def propose_template(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    """Propose a template shared with the reader to another group they are in."""
    store, caller, _ = ctx
    APPROVALS.propose(store, caller, object_id, body)
    return for_reader(store.get(T_REPO, T_TYPE, object_id), caller)


@templates.post("/{object_id}/approve")
def approve_template(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    item, decision = APPROVALS.proposal(store, caller, object_id, "approve", body)
    return APPROVALS.approve(store, caller, item, decision, body)


@templates.post("/{object_id}/decline")
def decline_template(object_id: str, body: ReasonedStepBody, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return APPROVALS.decline(store, caller, object_id, body)


@templates.post("/{object_id}/take-out")
def take_out_template(object_id: str, body: ReasonedStepBody, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return APPROVALS.take_out(store, caller, object_id, body)


@templates.post("/{object_id}/suggestions/{suggestion_id}/accept")
def accept_template_edit(object_id: str, suggestion_id: str, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return APPROVALS.accept(store, caller, object_id, suggestion_id)


@templates.post("/{object_id}/suggestions/{suggestion_id}/reject")
def reject_template_edit(object_id: str, suggestion_id: str, body: ReasonBody,
                         ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return APPROVALS.reject(store, caller, object_id, suggestion_id, body.reason)


@templates.get("/{object_id}")
def shared_template(object_id: str, ctx=Depends(context)) -> dict:
    """One template, its logo included. An approver group reads one waiting for it here."""
    store, caller, d = ctx
    item, decision = sc.require(store, caller, T_REPO, T_TYPE, "view", object_id)
    store.append(tr.record("read-shared", sc.ref(T_REPO, T_TYPE, object_id), caller,
                           rule="allowed", number=int(item["access_number"]), group=decision.group))
    return {**for_reader(item, caller), "logo_url": _picture(d, item)}


@templates.post("/{object_id}/take-up", status_code=201)
def take_up(object_id: str, ctx=Depends(context)) -> dict:
    """Copy a shared template into the reader's own tenant. The copy is owned as a new one of
    theirs is, by their default group for templates or the whole tenant, cannot be shared on,
    and keeps the source's condition bits."""
    store, caller, _ = ctx
    if ADOPT not in caller.permissions:
        raise HTTPException(status_code=403, detail=f"Missing permission: {ADOPT}")
    item, decision = sc.require(store, caller, T_REPO, T_TYPE, "take-up", object_id)
    try:
        number = moves.take_up(int(item["access_number"]))
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    content = {k: item[k] for k in FIELDS if k in item}
    repository = sc.repository(T_REPO)
    copy = store.put(T_REPO, T_TYPE, {
        **content, "object_id": sc.new_id(caller.tenant_id), "owner_tenant_id": caller.tenant_id,
        "owner_organization_id": caller.organization_id,
        "owner_group": (caller.default_group_in(repository)
                        or repository.whole_tenant_group(caller.tenant_id)),
        "created_by": caller.user_id,
        "created_at": sc.now(), "source": object_id, "access_number": number,
        "hands": [sc.hand_of(caller)],
    }, expect=None)
    store.append(tr.record("take-up", sc.ref(T_REPO, T_TYPE, copy["object_id"]), caller,
                           rule="allowed", number=number, group=decision.group,
                           tributary=decision.tributary,
                           source=sc.ref(T_REPO, T_TYPE, object_id)))
    return describe(copy)


def build() -> FastAPI:
    from ..handler import _allow_credentials, _allowed_origins, _origin_regex

    api = FastAPI(title="EMS sharing API")
    api.include_router(templates)
    api.include_router(glossary.router)
    api.include_router(expenses.router)
    api.add_middleware(Middleware)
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
