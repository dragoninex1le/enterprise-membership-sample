"""Invoice templates: the owner's side (Porth repositories, group design; PORTH-780).

A template is owned by its tenant's whole-tenant group, so every user of the tenant owns
it, and a creator leaving changes nothing. Because everyone in the tenant is in the owner
group, these routes carry a permission (``templates.write`` to create, edit and delete,
``templates.share`` to share and remove access, ``templates.read`` to list and view); that
is also where the surface applies. Porth's repository check comes after it and consults no
permission: the caller's groups, then the template's own flags.

A template may be shared with the whole organisation and then with everyone; readers in
other tenants get what those tributaries declare (view and take up) through the sharing
API (``sample_app.sharing``), with no role for it in their own tenant. This router runs
on the ordinary tenant role, which reaches this tenant's templates and nothing else.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from porth_common.shared_content import check, layout, moves
from porth_common.shared_content import track as tr

from .. import shared_content as sc
from ..dependencies import porth, require_permission
from ..director import SampleAppDirector

REPO, TYPE = "invoice-templates", "template"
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


class GroupBody(BaseModel):
    group: Literal["organisation", "everyone"]


def _type():
    return sc.repository(REPO).object_type(TYPE)


def _ctx(director):
    return sc.store_for(director), sc.caller_of(director)


def _write(store, item: dict, number: int, *, was: int) -> dict:
    try:
        return store.put(REPO, TYPE, {**item, "access_number": number}, expect=was)
    except sc.Changed as exc:
        raise sc.refused(exc) from exc


def _moved(store, caller, item, decision, number, act, **kw) -> dict:
    saved = _write(store, item, number, was=int(item["access_number"]))
    store.append(tr.record(act, sc.ref(REPO, TYPE, item["object_id"]), caller, rule="allowed",
                           number=number, group=decision.group, **kw))
    return sc.describe(REPO, TYPE, saved)


@router.get("", dependencies=[Depends(require_permission("templates.read"))])
def list_templates(director: SampleAppDirector = Depends(porth)) -> list[dict]:
    """The tenant's templates: everything its whole-tenant group owns."""
    store, caller = _ctx(director)
    return [sc.describe(REPO, TYPE, i) for i in store.mine(REPO, TYPE, caller)]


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
        return sc.describe(REPO, TYPE, store.put(REPO, TYPE, item, expect=None))
    except sc.Changed as exc:
        raise sc.refused(exc) from exc


@router.get("/{object_id}", dependencies=[Depends(require_permission("templates.read"))])
def read_template(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item, _ = sc.require(store, caller, REPO, TYPE, "view", object_id)
    return sc.describe(REPO, TYPE, item)


@router.put("/{object_id}", dependencies=[Depends(require_permission("templates.write"))])
def edit_template(object_id: str, body: TemplateBody,
                  director: SampleAppDirector = Depends(porth)) -> dict:
    """No step of a template needs approval, so an edit goes live at once."""
    store, caller = _ctx(director)
    item, _ = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    number = int(item["access_number"])
    return sc.describe(REPO, TYPE, _write(store, {**item, **body.model_dump()}, number, was=number))


@router.put("/{object_id}/conditions", dependencies=[Depends(require_permission("templates.write"))])
def set_conditions(object_id: str, body: ConditionsBody,
                   director: SampleAppDirector = Depends(porth)) -> dict:
    """The template's condition bits (attribution, share-alike, no-derivatives,
    non-commercial): what EMS says they mean, carried by every copy taken."""
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    number = layout.write(int(item["access_number"]), layout.CONDITIONS.name,
                          _type().condition_bits(sorted(set(body.conditions))))
    return _moved(store, caller, item, decision, number, "conditions")


@router.put("/{object_id}/take-up", dependencies=[Depends(require_permission("templates.share"))])
def set_take_up(object_id: str, body: TakeUpBody,
                director: SampleAppDirector = Depends(porth)) -> dict:
    """Whether readers may take up a copy: the template's take-up flag."""
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "share", object_id)
    number = moves.allow_take_up(int(item["access_number"]), body.allowed)
    return _moved(store, caller, item, decision, number, "allow-take-up")


@router.post("/{object_id}/share", dependencies=[Depends(require_permission("templates.share"))])
def share(object_id: str, body: GroupBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """Share with the whole organisation, then with everyone. A tenant in no organisation
    goes straight to everyone."""
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "share", object_id)
    try:
        number = moves.share(int(item["access_number"]), _type(), body.group,
                             owner_has_organisation=bool(item.get("owner_organization_id")))
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    return _moved(store, caller, item, decision, number, "share", tributary=body.group)


@router.post("/{object_id}/unshare", dependencies=[Depends(require_permission("templates.share"))])
def unshare(object_id: str, body: GroupBody, director: SampleAppDirector = Depends(porth)) -> dict:
    """Remove access, from that group and every step after it. Readers stop reaching it
    on their next request; copies already taken stay theirs (recall asks for those)."""
    store, caller = _ctx(director)
    item, decision = sc.require(store, caller, REPO, TYPE, "unshare", object_id)
    try:
        number = moves.unshare(int(item["access_number"]), _type(), body.group)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    return _moved(store, caller, item, decision, number, "unshare", tributary=body.group)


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
    """A five-minute link to upload this template's logo, under the tenant's own prefix."""
    import os

    store, caller = _ctx(director)
    item, _ = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    bucket = os.environ.get("SHARED_CONTENT_PICTURES_BUCKET", "")
    if not bucket:
        raise HTTPException(status_code=501, detail="no pictures bucket on this install")
    from porth_common.protocols.cloud_clients import OBJECT_STORE

    key = f"{director.environment}/{caller.tenant_id}/{object_id.split(':', 1)[1]}/logo"
    url = director.client(OBJECT_STORE).generate_presigned_url(
        "put_object", Params={"Bucket": bucket, "Key": key, "ContentType": "image/png"},
        ExpiresIn=300)
    number = int(item["access_number"])
    _write(store, {**item, "logo_key": key}, number, was=number)
    return {"upload_url": url, "content_type": "image/png"}
