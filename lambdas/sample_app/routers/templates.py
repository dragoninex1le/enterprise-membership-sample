"""Invoice templates: a tenant's own, and what it shares (Porth repositories).

Every route that touches one template runs Porth's three-part check first
(``shared_content.require``): the permission in the session, the owner role on the
object, and the action enabled on it. The ``require_permission`` dependency in front
is the coarse gate the rest of the app uses; the check is what decides.

Reading another tenant's shared template, and copying one, is the sharing API's job
(``sample_app.sharing``): this router runs on the ordinary tenant role, which reaches
this tenant's templates and nothing else.
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from porth_common.shared_content import layout, moves
from porth_common.shared_content import track as tr

from .. import shared_content as sc
from ..dependencies import porth, require_permission
from ..director import SampleAppDirector

REPO, TYPE = "invoice-templates", "template"
router = APIRouter(prefix="/sample/templates", tags=["templates"])

CONDITIONS = {"BY": layout.CC_ATTRIBUTION, "SA": layout.CC_SHARE_ALIKE,
              "ND": layout.CC_NO_DERIVATIVES, "NC": layout.CC_NON_COMMERCIAL}


class TemplateBody(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    header: str = Field("", max_length=2000)
    footer: str = Field("", max_length=2000)
    payment_terms: str = Field("", max_length=200)
    accent_colour: str = Field("#1f4e79", pattern=r"^#[0-9a-fA-F]{6}$")


class LicenceBody(BaseModel):
    audience: Literal["none", "custodian", "organisation", "public"]
    conditions: list[Literal["BY", "SA", "ND", "NC"]] = []


class CopyingBody(BaseModel):
    allowed: bool


class TributaryBody(BaseModel):
    tributary: Literal["organisation", "public"]


def _ctx(director):
    return sc.store_for(director), sc.caller_of(director)


def _save(store, item, number, caller, act, **kw):
    item = store.put(REPO, TYPE, {**item, "access_number": number})
    store.append(tr.record(act, sc.ref(REPO, TYPE, item["object_id"]), caller,
                           rule="allowed", number=number, **kw))
    return sc.describe(REPO, item)


@router.get("", dependencies=[Depends(require_permission("templates.read"))])
def list_templates(director: SampleAppDirector = Depends(porth)) -> list[dict]:
    store, caller = _ctx(director)
    return [sc.describe(REPO, i) for i in store.list_owned(REPO, TYPE, caller.tenant_id)]


@router.post("", status_code=201, dependencies=[Depends(require_permission("templates.write"))])
def create_template(body: TemplateBody, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    number = layout.build(object_access=sc.repository(REPO).object_type(TYPE).all_actions())
    item = {**body.model_dump(), "object_id": sc.new_id(caller.tenant_id),
            "owner_tenant_id": caller.tenant_id, "owner_organization_id": caller.organization_id,
            "created_by": caller.user_id, "created_at": sc.now()}
    return sc.describe(REPO, store.put(REPO, TYPE, {**item, "access_number": number}))


@router.get("/{object_id}", dependencies=[Depends(require_permission("templates.read"))])
def read_template(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    return sc.describe(REPO, sc.require(store, caller, REPO, TYPE, "view", object_id))


@router.put("/{object_id}", dependencies=[Depends(require_permission("templates.write"))])
def edit_template(object_id: str, body: TemplateBody,
                  director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    return sc.describe(REPO, store.put(REPO, TYPE, {**item, **body.model_dump()}))


@router.put("/{object_id}/licence", dependencies=[Depends(require_permission("templates.write"))])
def set_licence(object_id: str, body: LicenceBody,
                director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    conditions = 0
    for c in set(body.conditions):
        conditions |= CONDITIONS[c]
    number = moves.set_licence(int(item["access_number"]), body.audience,
                               conditions=conditions)
    return _save(store, item, number, caller, "licence")


@router.put("/{object_id}/copying", dependencies=[Depends(require_permission("templates.share"))])
def set_copying(object_id: str, body: CopyingBody,
                director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "unshare", object_id)
    number = moves.allow_copying(int(item["access_number"]), body.allowed)
    return _save(store, item, number, caller, "allow-copying")


@router.post("/{object_id}/share", dependencies=[Depends(require_permission("templates.share"))])
def share(object_id: str, body: TributaryBody,
          director: SampleAppDirector = Depends(porth)) -> dict:
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, f"share-{body.tributary}", object_id)
    try:
        number = moves.share(int(item["access_number"]), sc.repository(REPO), body.tributary)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    return _save(store, item, number, caller, "share", tributary=body.tributary)


@router.post("/{object_id}/unshare", dependencies=[Depends(require_permission("templates.share"))])
def unshare(object_id: str, body: TributaryBody,
            director: SampleAppDirector = Depends(porth)) -> dict:
    """Remove access. The audience stops reaching it on their next request; copies they
    already took stay theirs (use recall to ask for those back)."""
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "unshare", object_id)
    try:
        number = moves.unshare(int(item["access_number"]), sc.repository(REPO), body.tributary)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    return _save(store, item, number, caller, "unshare", tributary=body.tributary)


@router.post("/{object_id}/recall", dependencies=[Depends(require_permission("templates.share"))])
def recall(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    """Ask every tenant that took a copy to delete it. Recorded on the track and sent
    as a notice; never written into their data."""
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "unshare", object_id)
    source = sc.ref(REPO, TYPE, object_id)
    notifier = sc.notifier()
    notices = tr.notify_takers("recall", source, caller.tenant_id, store, notifier) if notifier else []
    store.append(tr.record("recall", source, caller, rule="allowed",
                           number=int(item["access_number"])))
    return {"recalled": object_id, "notified_tenants": sorted({n.to_tenant_id for n in notices}),
            "notices_sent": notifier is not None}


@router.get("/{object_id}/track", dependencies=[Depends(require_permission("templates.share"))])
def where_used(object_id: str, director: SampleAppDirector = Depends(porth)) -> list[dict]:
    """Everything recorded about this template: shares, who read it, who copied it."""
    store, caller = _ctx(director)
    sc.require(store, caller, REPO, TYPE, "unshare", object_id)
    from dataclasses import asdict

    return [asdict(r) for r in store.where_used(sc.ref(REPO, TYPE, object_id))]


# response_model=None and an empty Response: with `from __future__ import
# annotations`, FastAPI 0.111 (the version the Lambda pins) reads `-> None` as a
# NoneType response model and refuses a 204 at import, taking the whole app down.
@router.delete("/{object_id}", status_code=204, response_model=None,
               response_class=Response,
               dependencies=[Depends(require_permission("templates.write"))])
def delete_template(object_id: str, director: SampleAppDirector = Depends(porth)) -> None:
    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "delete", object_id)
    source = sc.ref(REPO, TYPE, object_id)
    notifier = sc.notifier()
    if notifier:
        tr.notify_takers("withdrawn", source, caller.tenant_id, store, notifier)
    store.append(tr.record("delete", source, caller, rule="allowed",
                           number=int(item["access_number"])))
    store.delete(REPO, TYPE, object_id)


@router.get("/{object_id}/logo-upload", dependencies=[Depends(require_permission("templates.write"))])
def logo_upload(object_id: str, director: SampleAppDirector = Depends(porth)) -> dict:
    """A five-minute link to upload this template's logo, under the tenant's own prefix."""
    import os

    store, caller = _ctx(director)
    item = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    bucket = os.environ.get("SHARED_CONTENT_PICTURES_BUCKET", "")
    if not bucket:
        raise HTTPException(status_code=501, detail="no pictures bucket on this install")
    from porth_common.protocols.cloud_clients import OBJECT_STORE

    key = f"{director.environment}/{caller.tenant_id}/{object_id.split(':', 1)[1]}/logo"
    url = director.client(OBJECT_STORE).generate_presigned_url(
        "put_object", Params={"Bucket": bucket, "Key": key, "ContentType": "image/png"},
        ExpiresIn=300)
    store.put(REPO, TYPE, {**item, "logo_key": key})
    return {"upload_url": url, "content_type": "image/png"}
