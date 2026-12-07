"""Tenant settings: the tenant's own key/value store, on Porth's ``director.tenant_settings``.

Porth ≥ 0.4.36 (porth-common 0.0.36) keeps a settings table per install, keyed by
environment and tenant, and seals a value marked ``sensitive`` under the tenant's
own data key. The app never sees a key, a ciphertext or another tenant's row: the
Director's narrowed credentials reach only this tenant's partition and secret.

Both permissions sit behind the ``tenant-settings`` feature
(deploy/sample-app/permissions.json): until a platform admin turns it on for a
tenant, nobody in that tenant holds them, whatever their role says.
"""
from __future__ import annotations

import logging
import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from ..dependencies import porth, require_permission
from ..director import SampleAppDirector

log = logging.getLogger(__name__)

router = APIRouter(prefix="/sample/settings", tags=["settings"])

#: porth-common's own key rule, checked here so a bad key is a 422, not a 503.
KEY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$")


class NewValue(BaseModel):
    value: Any
    sensitive: bool = False


def _shown(setting: Any) -> dict:
    return {"key": setting.key, "value": setting.value, "sensitive": setting.sensitive,
            "version": setting.version, "updated_at": setting.updated_at, "updated_by": setting.updated_by}


def _settings(director: SampleAppDirector) -> Any:
    from porth_common.tenant_settings import TenantSettingsError

    try:
        return director.tenant_settings
    except TenantSettingsError as exc:
        log.error("tenant_settings.unavailable tenant=%s reason=%s", director.tenant_id, exc)
        raise HTTPException(status_code=503, detail="Tenant settings are not available") from exc


def _checked(key: str) -> str:
    if not KEY.match(key):
        raise HTTPException(status_code=422, detail=f"Not a setting key: {key!r}")
    return key


def _failed(director: SampleAppDirector, action: str, key: str, exc: Exception) -> HTTPException:
    log.error("tenant_settings.%s_failed tenant=%s key=%s reason=%s: %s",
              action, director.tenant_id, key, type(exc).__name__, str(exc)[:300])
    return HTTPException(status_code=503, detail="Tenant settings are not available")


@router.get("", dependencies=[Depends(require_permission("settings.read"))])
def list_settings(director: SampleAppDirector = Depends(porth)) -> dict:
    """Every setting of this tenant; sensitive values masked."""
    settings = _settings(director)
    try:
        return {"settings": [_shown(s) for s in settings.list()]}
    except Exception as exc:  # noqa: BLE001 — an AWS refusal here is configuration, said once in the log
        raise _failed(director, "list", "*", exc) from exc


@router.get("/{key:path}", dependencies=[Depends(require_permission("settings.read"))])
def get_setting(key: str, director: SampleAppDirector = Depends(porth)) -> dict:
    """One setting, its value decrypted when it is sensitive."""
    from porth_common.tenant_settings import SettingNotFound

    settings = _settings(director)
    try:
        return _shown(settings.get_setting(_checked(key)))
    except SettingNotFound:
        raise HTTPException(status_code=404, detail=f"No setting {key!r}") from None
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _failed(director, "get", key, exc) from exc


@router.put("/{key:path}", dependencies=[Depends(require_permission("settings.write"))])
def put_setting(key: str, body: NewValue, director: SampleAppDirector = Depends(porth)) -> dict:
    """Set one setting. The answer masks a sensitive value; reading it back opens it."""
    settings = _settings(director)
    try:
        saved = settings.set(_checked(key), body.value, sensitive=body.sensitive)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _failed(director, "set", key, exc) from exc
    log.info("tenant_settings.set tenant=%s key=%s sensitive=%s version=%s",
             director.tenant_id, saved.key, saved.sensitive, saved.version)
    return _shown(saved)


@router.delete("/{key:path}", status_code=204, dependencies=[Depends(require_permission("settings.write"))])
def delete_setting(key: str, director: SampleAppDirector = Depends(porth)) -> Response:
    settings = _settings(director)
    try:
        gone = settings.delete(_checked(key))
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _failed(director, "delete", key, exc) from exc
    if not gone:
        raise HTTPException(status_code=404, detail=f"No setting {key!r}")
    return Response(status_code=204)
