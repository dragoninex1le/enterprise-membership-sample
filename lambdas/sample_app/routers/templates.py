"""Invoice templates: the owner's side (Porth repositories, group design; PORTH-780).

A template is owned by a group of its tenant (PORTH-789): its creator's default group for
templates, or the whole tenant, which every user is in, when they have none. So a creator
leaving changes nothing. Everyone may be in the owner group, so these routes carry a
permission (``templates.write`` to create, edit and delete, ``templates.share`` to allow
copies, remove access, recall and hand over, ``templates.read`` to list and view); that is
also where the surface applies. Proposing carries none, as in the glossary: anybody in a
group who can read a template may propose it to that group, and an approver group decides.
Porth's repository check comes after it and consults no permission: the caller's groups, then
the template's own flags.

A template may be proposed, in any order, to the whole tenant, the whole organisation,
everyone, or a group an administrator of the tenant created. The first is the tenant's
whole-tenant group for templates; the next two are groups EMS keeps (tenant_groups.py). It
waits at each for that place's approver group (PORTH-790), which decides through the sharing API (``sample_app.sharing``). Readers, in the tenant or
another, use the sharing API too, and get what those tributaries declare (view and take up)
with no role for it. Once a step shares a template, edits to it are held for the approver
group of the widest step; while it waits at any, it can't be edited. This router runs on the
ordinary tenant role, which reaches this tenant's templates and nothing else.

What the owner decides alone, and at once: the template's conditions, whether copies may be
taken, and taking the template back.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from porth_common.shared_content import check, layout, moves
from porth_common.shared_content import track as tr

from .. import shared_content as sc
from ..approvals import StepBody
from ..dependencies import porth, require_permission
from ..director import SampleAppDirector
from ..invoice_templates import APPROVALS, REPO, TYPE, for_owner, for_reader

router = APIRouter(prefix="/sample/templates", tags=["templates"])

Condition = Literal["attribution", "share-alike", "no-derivatives", "non-commercial"]


class TemplateBody(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    header: str = Field("", max_length=2000)
    footer: str = Field("", max_length=2000)
    payment_terms: str = Field("", max_length=200)
    accent_colour: str = Field("#1f4e79", pattern=r"^#[0-9a-fA-F]{6}$")


class ConditionsBody(BaseModel):
    conditions: list[Condition] = []


class TakeUpBody(BaseModel):
    allowed: bool


class OwnerBody(BaseModel):
    group_id: str = Field(min_length=1)


def _ctx(director):
    return sc.store_for(director), sc.caller_of(director)


def _moved(store, caller, item, decision, number, act, **more) -> dict:
    """An act of the owner's that moves the template through no step."""
    saved = APPROVALS.write(store, {**item, **more, "access_number": number},
                            was=int(item["access_number"]))
    store.append(tr.record(act, sc.ref(REPO, TYPE, item["object_id"]), caller, rule="allowed",
                           number=number, group=decision.group))
    return for_owner(store, saved, caller)


@router.get("", dependencies=[Depends(require_permission("templates.read"))])
def list_templates(director: SampleAppDirector = Depends(porth)) -> list[dict]:
    """Every template the caller's groups own, the whole tenant's included, each with where
    it stands and the edits held for it. One that another group shared with the whole tenant
    is among those shared with the caller, on the sharing API."""
    store, caller = _ctx(director)
    return [for_owner(store, i, caller) for i in store.mine(REPO, TYPE, caller)]


@router.get("/me", dependencies=[Depends(require_permission("templates.read"))])
def me(director: SampleAppDirector = Depends(porth)) -> dict:
    """The caller's groups that may own a template, and the one a new template of theirs
    takes. Before ``/{object_id}``, which would take it for a template's id."""
    _, caller = _ctx(director)
    repository = sc.repository(REPO)
    return {"owner_groups": check.own_groups(caller, repository),
            "default_group": caller.default_group_in(repository)}


@router.post("", status_code=201, dependencies=[Depends(require_permission("templates.write"))])
def create_template(body: TemplateBody, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    decision = check.may_create(caller, sc.repository(REPO), TYPE)
    if not decision:
        raise HTTPException(status_code=403, detail={"reason": decision.reason, "detail": decision.detail})
    # Every flag on except take-up: copies need the owner's say-so.
    number = layout.build(object_access=layout.ALL_FLAGS & ~layout.flags("take-up"))
    item = {**body.model_dump(), "object_id": sc.new_id(caller.tenant_id),
            "owner_tenant_id": caller.tenant_id, "owner_organization_id": caller.organization_id,
            "owner_group": decision.group, "created_by": caller.user_id, "created_at": sc.now(),
            "access_number": number}
    item["hands"] = sc.hands(item, "create", sc.hand_of(caller))
    try:
        return for_owner(store, store.put(REPO, TYPE, item, expect=None), caller)
    except sc.Changed as exc:
        raise sc.refused(exc) from exc


@router.get("/{object_id}", dependencies=[Depends(require_permission("templates.read"))])
def read_template(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item, _ = sc.require(store, caller, REPO, TYPE, "view", object_id)
    return for_owner(store, item, caller) if store.owns(caller, item) else for_reader(item, caller)


@router.put("/{object_id}", dependencies=[Depends(require_permission("templates.write"))])
def edit_template(object_id: str, body: TemplateBody, response: Response,
                  director: SampleAppDirector = Depends(porth)) -> dict:
    """Live until a step shares the template. From then on it is held for the approver
    group of the widest step (202), and everybody keeps the approved version. Refused (409)
    while the template waits for an approver group."""
    store, caller = _ctx(director)
    item, _ = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    answer, held = APPROVALS.edit(store, caller, item, body.model_dump())
    if held:
        response.status_code = 202
    return answer


@router.put("/{object_id}/conditions", dependencies=[Depends(require_permission("templates.write"))])
def set_conditions(object_id: str, body: ConditionsBody,
                   director: SampleAppDirector = Depends(porth)) -> dict:
    """The template's condition bits (attribution, share-alike, no-derivatives,
    non-commercial): what EMS says they mean, carried by every copy taken. They change, like
    the rest of it, only while it waits for no approver group."""
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    APPROVALS.refuse_while_waiting(item)
    number = layout.write(int(item["access_number"]), layout.CONDITIONS.name,
                          APPROVALS.declared().condition_bits(sorted(set(body.conditions))))
    return _moved(store, caller, item, decision, number, "conditions",
                  hands=sc.hands(item, "edit", sc.hand_of(caller)))


@router.put("/{object_id}/take-up", dependencies=[Depends(require_permission("templates.share"))])
def set_take_up(object_id: str, body: TakeUpBody,
                director: SampleAppDirector = Depends(porth)) -> dict:
    """Whether readers may take up a copy: the template's take-up flag."""
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "share", object_id)
    number = moves.allow_take_up(int(item["access_number"]), body.allowed)
    return _moved(store, caller, item, decision, number, "allow-take-up")


@router.post("/{object_id}/share")
def share(object_id: str, body: StepBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """Propose the template to the whole tenant, the whole organisation, everyone or a group
    the tenant's administrator created, in any order. Anybody in that group may, whatever their
    role. It waits there for the group's approver group. One another tenant shared is proposed
    on the sharing API."""
    store, caller = _ctx(director)
    APPROVALS.propose(store, caller, object_id, body)
    return read_template(object_id, director)


@router.post("/{object_id}/unshare", dependencies=[Depends(require_permission("templates.share"))])
def unshare(object_id: str, body: StepBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """Withdraw a proposal still waiting, or remove access from that step's group, or from one
    created group. Readers stop reaching it on their next request; copies already taken stay
    theirs (recall asks for those)."""
    return APPROVALS.unshare(*_ctx(director), object_id, body)


@router.put("/{object_id}/owner", dependencies=[Depends(require_permission("templates.share"))])
def change_owner(object_id: str, body: OwnerBody,
                 director: SampleAppDirector = Depends(porth)) -> dict:
    """The owner group hands the template to another group of its tenant, or to the whole
    tenant."""
    return APPROVALS.change_owner(*_ctx(director), object_id, body.group_id)


@router.post("/{object_id}/recall", dependencies=[Depends(require_permission("templates.share"))])
def recall(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    """Ask every tenant that took a copy to delete it. Recorded on the track and sent
    as a notice; never written into their data."""
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "recall", object_id)
    source = sc.ref(REPO, TYPE, object_id)
    notifier = sc.notifier()
    notices = tr.notify_takers("recall", source, caller, store, notifier) if notifier else []
    store.append(tr.record("recall", source, caller, rule="allowed",
                           number=int(item["access_number"]), group=decision.group))
    return {"recalled": object_id, "notified_tenants": sorted({n.to_tenant_id for n in notices}),
            "notices_sent": notifier is not None}


@router.get("/{object_id}/track", dependencies=[Depends(require_permission("templates.share"))])
def where_used(object_id: str, director: SampleAppDirector = Depends(porth)) -> list[dict]:
    """Everything recorded about this template: shares, who read it, who copied it. The
    owner group's."""
    store, caller = _ctx(director)
    sc.require(store, caller, REPO, TYPE, "recall", object_id)
    return [asdict(r) for r in store.where_used(sc.ref(REPO, TYPE, object_id))]


# response_model=None and an empty Response: with `from __future__ import
# annotations`, FastAPI 0.111 (the version the Lambda pins) reads `-> None` as a
# NoneType response model and refuses a 204 at import, taking the whole app down.
@router.delete("/{object_id}", status_code=204, response_model=None,
               response_class=Response,
               dependencies=[Depends(require_permission("templates.write"))])
def delete_template(object_id: str, director: SampleAppDirector = Depends(porth)) -> None:
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "delete", object_id)
    source = sc.ref(REPO, TYPE, object_id)
    notifier = sc.notifier()
    if notifier:
        tr.notify_takers("withdrawn", source, caller, store, notifier)
    store.append(tr.record("delete", source, caller, rule="allowed",
                           number=int(item["access_number"]), group=decision.group))
    store.delete(REPO, TYPE, object_id)


@router.get("/{object_id}/logo-upload", dependencies=[Depends(require_permission("templates.write"))])
def logo_upload(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    """A five-minute link to upload this template's logo, under the tenant's own prefix.
    An upload is live at once, so there is none while edits are held for approval or the
    template waits for it. A link given just before it was proposed works until it runs out."""
    import os

    store, caller = _ctx(director)
    item, _ = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    APPROVALS.refuse_while_waiting(item)
    step = APPROVALS.held_at(item)
    if step is not None:
        raise HTTPException(status_code=409, detail={
            "reason": "edits_are_held",
            "detail": f"the {step} step shares this template, and a logo cannot wait for its "
                      "approver group; stop sharing it, change the logo and propose it again"})
    bucket = os.environ.get("SHARED_CONTENT_PICTURES_BUCKET", "")
    if not bucket:
        raise HTTPException(status_code=501, detail="no pictures bucket on this install")
    from porth_common.protocols.cloud_clients import OBJECT_STORE

    key = f"{director.environment}/{caller.tenant_id}/{object_id.split(':', 1)[1]}/logo"
    url = director.client(OBJECT_STORE).generate_presigned_url(
        "put_object", Params={"Bucket": bucket, "Key": key, "ContentType": "image/png"},
        ExpiresIn=300)
    APPROVALS.write(store, {**item, "logo_key": key,
                            "hands": sc.hands(item, "edit", sc.hand_of(caller))},
                    was=int(item["access_number"]))
    return {"upload_url": url, "content_type": "image/png"}
