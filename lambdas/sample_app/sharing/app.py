"""The sharing API's routes and its Lambda entry point (``sample_app.sharing.app.handler``).

Two repositories are read here: invoice templates other tenants shared (this module;
PORTH-780) and the shared glossary, all of whose routes are on this API
(``sample_app.sharing.glossary``; PORTH-779). Every object is checked by Porth's
repository check on every request before it is returned or changed.
"""

from __future__ import annotations

import os

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from mangum import Mangum

from porth_common.models import group as groups
from porth_common.shared_content import check, moves
from porth_common.shared_content import track as tr

from .. import shared_content as sc
from .. import trace
from ..mapping_key import RestoreMappingKey
from . import glossary
from .session import Middleware, SharingDirector, context, director  # noqa: F401  (re-exported)

# ---- invoice templates shared with the reader ------------------------------------------

templates = APIRouter(prefix="/shared/templates", tags=["shared templates"])
T_REPO, T_TYPE = "invoice-templates", "template"
#: Taking up a copy is a reader's route, so it carries the reader's permission (PORTH-780).
ADOPT = "templates.adopt"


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
    each checked. A template has no group rows (it is owned by the whole tenant and
    declares no tenant-groups tributary), so the indexed row is all the check needs."""
    store, caller, _ = ctx
    repository = sc.repository(T_REPO)
    return [sc.describe(T_REPO, T_TYPE, item) for item in store.audience(T_REPO, T_TYPE, caller)
            if item.get("owner_tenant_id") != caller.tenant_id
            and check.check(caller, repository, T_TYPE, "view", sc.facts_of(item))]


@templates.get("/{object_id}")
def shared_template(object_id: str, ctx=Depends(context)) -> dict:
    store, caller, d = ctx
    item, decision = sc.require(store, caller, T_REPO, T_TYPE, "view", object_id)
    store.append(tr.record("read-shared", sc.ref(T_REPO, T_TYPE, object_id), caller,
                           rule="allowed", number=int(item["access_number"]), group=decision.group))
    return {**sc.describe(T_REPO, T_TYPE, item), "logo_url": _picture(d, item)}


@templates.post("/{object_id}/take-up", status_code=201)
def take_up(object_id: str, ctx=Depends(context)) -> dict:
    """Copy a shared template into the reader's own tenant. The copy is owned by the
    reader's whole-tenant group, cannot be shared on, and keeps the source's condition
    bits."""
    store, caller, _ = ctx
    if ADOPT not in caller.permissions:
        raise HTTPException(status_code=403, detail=f"Missing permission: {ADOPT}")
    item, decision = sc.require(store, caller, T_REPO, T_TYPE, "take-up", object_id)
    try:
        number = moves.take_up(int(item["access_number"]))
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    content = {k: item[k] for k in ("name", "header", "footer", "payment_terms", "accent_colour")
               if k in item}
    copy = store.put(T_REPO, T_TYPE, {
        **content, "object_id": sc.new_id(caller.tenant_id), "owner_tenant_id": caller.tenant_id,
        "owner_organization_id": caller.organization_id,
        "owner_group": groups.whole_tenant(caller.tenant_id), "created_by": caller.user_id,
        "created_at": sc.now(), "source": object_id, "access_number": number,
        "hands": [sc.hand_of(caller)],
    }, expect=None)
    store.append(tr.record("take-up", sc.ref(T_REPO, T_TYPE, copy["object_id"]), caller,
                           rule="allowed", number=number, group=decision.group,
                           tributary=decision.audience,
                           source=sc.ref(T_REPO, T_TYPE, object_id)))
    return sc.describe(T_REPO, T_TYPE, copy)


def build() -> FastAPI:
    from ..handler import _allow_credentials, _allowed_origins, _origin_regex

    api = FastAPI(title="EMS sharing API")
    api.include_router(templates)
    api.include_router(glossary.router)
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
