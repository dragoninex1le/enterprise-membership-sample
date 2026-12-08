"""Tenant settings: the tenant's own settings, on Porth's ``director.tenant_settings``.

Porth ≥ 0.4.39 (porth-common 0.0.37) declares every tenant setting in a catalogue
in EMS's settings table, written from ``tenant_settings`` in
deploy/sample-app/permissions.json by ``porth-install register-permissions``. Each
entry says what the setting means, whether its value is a secret, and which
permission reads and which changes it, at tenant level and at platform level.

So these routes check no permission themselves: ``director.tenant_settings``
checks each key against the catalogue with the caller's permissions, and seals a
value its definition calls sensitive. A key the catalogue does not declare is a
404, one the caller may not read or change a 403. The list holds only what the
caller may read, unset settings included, each saying whether it may be changed.

``settings.read`` and ``settings.write`` still sit behind the ``tenant-settings``
feature: until a platform admin turns it on for a tenant, nobody there holds them,
so only settings declared under other permissions (approvals.threshold) show.

A platform operator reaches the same settings through Porth's own
``/porth/tenants/{id}/settings`` routes, at platform level.
"""
from __future__ import annotations

import logging
import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from ..dependencies import porth
from ..director import SampleAppDirector

log = logging.getLogger(__name__)

router = APIRouter(prefix="/sample/settings", tags=["settings"])

#: porth-common's own key rule, checked here so a bad key is a 422, not a 503.
KEY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$")


class NewValue(BaseModel):
    value: Any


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


def _call(director: SampleAppDirector, action: str, key: str, fn: Any) -> Any:
    """Run one catalogue-checked call, its refusals mapped to status codes."""
    from porth_common.tenant_settings import SettingNotFound, TenantSettingsError
    from porth_common.tenant_settings_catalogue import SettingAccessDenied, SettingNotDeclared

    try:
        return fn()
    except HTTPException:
        raise
    except SettingNotDeclared:
        raise HTTPException(status_code=404, detail=f"No tenant setting {key!r} is declared") from None
    except SettingAccessDenied as exc:
        log.info("tenant_settings.%s_denied tenant=%s key=%s", action, director.tenant_id, key)
        raise HTTPException(status_code=403, detail=str(exc)) from None
    except SettingNotFound:
        raise HTTPException(status_code=404, detail=f"No value for {key!r}") from None
    except TenantSettingsError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except Exception as exc:  # noqa: BLE001 — an AWS refusal here is configuration, said once in the log
        log.error("tenant_settings.%s_failed tenant=%s key=%s reason=%s: %s",
                  action, director.tenant_id, key, type(exc).__name__, str(exc)[:300])
        raise HTTPException(status_code=503, detail="Tenant settings are not available") from exc


@router.get("")
def list_settings(director: SampleAppDirector = Depends(porth)) -> dict:
    """Every declared setting this caller may read, set or not; sensitive values masked."""
    settings = _settings(director)
    views = _call(director, "list", "*", settings.list)
    return {"settings": [v.as_dict() for v in views]}


@router.get("/{key:path}")
def get_setting(key: str, director: SampleAppDirector = Depends(porth)) -> dict:
    """One setting's value, decrypted when it is sensitive."""
    settings = _settings(director)
    return _shown(_call(director, "get", key, lambda: settings.get_setting(_checked(key))))


@router.put("/{key:path}")
def put_setting(key: str, body: NewValue, director: SampleAppDirector = Depends(porth)) -> dict:
    """Set one setting. Its definition decides whether it is sealed; the answer masks it."""
    settings = _settings(director)
    saved = _call(director, "set", key, lambda: settings.set(_checked(key), body.value))
    log.info("tenant_settings.set tenant=%s key=%s sensitive=%s version=%s",
             director.tenant_id, saved.key, saved.sensitive, saved.version)
    return _shown(saved)


@router.delete("/{key:path}", status_code=204)
def delete_setting(key: str, director: SampleAppDirector = Depends(porth)) -> Response:
    settings = _settings(director)
    gone = _call(director, "delete", key, lambda: settings.delete(_checked(key)))
    if not gone:
        raise HTTPException(status_code=404, detail=f"No value for {key!r}")
    return Response(status_code=204)
