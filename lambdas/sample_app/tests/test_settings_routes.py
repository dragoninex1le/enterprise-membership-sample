"""/sample/settings on Porth's director.tenant_settings (Porth tranche item 2).

API Gateway events through the real handler, as test_supplier_routes does. The
store is a stand-in keyed by the Director's own tenant: the routes never name a
tenant, so what one tenant writes another cannot read through them.
"""
from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from porth_common.tenant_settings import MASK, Setting, SettingNotFound, TenantSettingsError

from sample_app import handler
from sample_app.director import SampleAppDirector

HOST = "acme.api.porth-dau.ems.estynsoftware.cloud"
BOTH = ("settings.read", "settings.write")


class FakeStore:
    """porth-common's TenantSettings surface, one partition per (environment, tenant)."""

    def __init__(self) -> None:
        self.rows: dict[tuple[str, str, str], Setting] = {}

    def bound(self, environment: str, tenant: str, actor: str) -> "Bound":
        return Bound(self, environment, tenant, actor)


class Bound:
    def __init__(self, store: FakeStore, environment: str, tenant: str, actor: str) -> None:
        self.store, self.env, self.tenant, self.actor = store, environment, tenant, actor

    def _k(self, key: str) -> tuple[str, str, str]:
        return (self.env, self.tenant, key)

    def get_setting(self, key: str) -> Setting:
        if self._k(key) not in self.store.rows:
            raise SettingNotFound(key)
        return self.store.rows[self._k(key)]

    def list(self, prefix: str = "", *, reveal: bool = False) -> list[Setting]:
        out = []
        for (env, tenant, key), s in sorted(self.store.rows.items()):
            if (env, tenant) == (self.env, self.tenant) and key.startswith(prefix):
                out.append(s if reveal or not s.sensitive else Setting(**{**s.__dict__, "value": MASK}))
        return out

    def set(self, key: str, value: Any, *, sensitive: bool = False, expected_version=None) -> Setting:
        old = self.store.rows.get(self._k(key))
        s = Setting(key=key, value=value, sensitive=sensitive, version=(old.version + 1 if old else 1),
                    updated_at="2026-12-07T00:00:00Z", updated_by=self.actor)
        self.store.rows[self._k(key)] = s
        return s if not sensitive else Setting(**{**s.__dict__, "value": MASK})

    def delete(self, key: str) -> bool:
        return self.store.rows.pop(self._k(key), None) is not None


@pytest.fixture
def store(monkeypatch) -> FakeStore:
    fake = FakeStore()
    monkeypatch.setattr(SampleAppDirector, "tenant_settings",
                        property(lambda self: fake.bound(self.environment, self.tenant_id, self.user_id)))
    asyncio.set_event_loop(asyncio.new_event_loop())
    return fake


def ctx(tenant: str = "acme", permissions=BOTH) -> dict[str, str]:
    return {"tenant_id": tenant, "environment": "porth-dau", "user_id": f"u-{tenant}",
            "organization_id": f"org-{tenant}", "external_id": "ext-1", "roles": "tenant-admin",
            "permissions": ",".join(sorted(permissions))}


def send(method: str, path: str, context: dict, body: Any = None) -> tuple[int, Any]:
    event = {
        "version": "2.0", "routeKey": "ANY /{proxy+}", "rawPath": path, "rawQueryString": "",
        "headers": {"host": HOST, "content-type": "application/json"},
        "requestContext": {"http": {"method": method, "path": path, "protocol": "HTTP/1.1",
                                    "sourceIp": "203.0.113.4", "userAgent": "t"},
                           "domainName": HOST, "stage": "$default", "requestId": "r",
                           "authorizer": {"lambda": context}},
        "body": json.dumps(body) if body is not None else "", "isBase64Encoded": False,
    }
    out = handler.handler(event, None)
    try:
        return out["statusCode"], json.loads(out["body"] or "null")
    except json.JSONDecodeError:
        return out["statusCode"], out["body"]


def test_a_plain_and_a_sensitive_value_round_trip(store):
    assert send("PUT", "/sample/settings/greeting", ctx(), {"value": "hello"})[0] == 200
    status, saved = send("PUT", "/sample/settings/partner.api_key", ctx(), {"value": "s3cr3t", "sensitive": True})
    assert status == 200 and saved["value"] == MASK and saved["sensitive"] is True
    assert send("GET", "/sample/settings/partner.api_key", ctx())[1]["value"] == "s3cr3t"
    listed = {s["key"]: s for s in send("GET", "/sample/settings", ctx())[1]["settings"]}
    assert listed["greeting"]["value"] == "hello" and listed["partner.api_key"]["value"] == MASK
    assert listed["greeting"]["updated_by"] == "u-acme"


def test_another_tenant_sees_none_of_it(store):
    send("PUT", "/sample/settings/probe", ctx("acme"), {"value": "acme-only"})
    assert send("GET", "/sample/settings/probe", ctx("globex"))[0] == 404
    assert send("GET", "/sample/settings", ctx("globex"))[1] == {"settings": []}
    send("PUT", "/sample/settings/probe", ctx("globex"), {"value": "globex"})
    assert send("GET", "/sample/settings/probe", ctx("acme"))[1]["value"] == "acme-only"


def test_delete(store):
    send("PUT", "/sample/settings/gone", ctx(), {"value": 1})
    assert send("DELETE", "/sample/settings/gone", ctx())[0] == 204
    assert send("DELETE", "/sample/settings/gone", ctx())[0] == 404


@pytest.mark.parametrize("method,path,body,needs", [
    ("GET", "/sample/settings", None, "settings.read"),
    ("GET", "/sample/settings/greeting", None, "settings.read"),
    ("PUT", "/sample/settings/greeting", {"value": 1}, "settings.write"),
    ("DELETE", "/sample/settings/greeting", None, "settings.write"),
])
def test_each_route_needs_its_permission(store, method, path, body, needs):
    """Without the feature on, Porth hands neither permission: every route is 403."""
    others = tuple(p for p in BOTH if p != needs)
    status, answer = send(method, path, ctx(permissions=others), body)
    assert status == 403 and needs in json.dumps(answer)


def test_a_key_porth_would_refuse_is_422(store):
    assert send("PUT", "/sample/settings/-bad", ctx(), {"value": 1})[0] == 422


def test_settings_that_are_not_installed_are_503(monkeypatch):
    def broken(self):
        raise TenantSettingsError("the install key's ARN could not be read")
    monkeypatch.setattr(SampleAppDirector, "tenant_settings", property(broken))
    asyncio.set_event_loop(asyncio.new_event_loop())
    assert send("GET", "/sample/settings", ctx())[0] == 503
