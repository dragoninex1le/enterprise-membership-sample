"""/sample/settings on Porth's director.tenant_settings (Porth tranche item 2).

API Gateway events through the real handler, as test_supplier_routes does. The
store is a stand-in keyed by the Director's own tenant: the routes never name a
tenant, so what one tenant writes another cannot read through them. What a caller
may read and change is porth-common's own TenantSettingsAccess, over the catalogue
built from this app's permission file, so these tests prove the declarations in
deploy/sample-app/permissions.json, not a copy of them.
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from porth_common import tenant_settings_catalogue as catalogue
from porth_common.tenant_settings import MASK, Setting, SettingNotFound, TenantSettingsError

from sample_app import handler
from sample_app.director import SampleAppDirector

HOST = "acme.api.porth-dau.ems.estynsoftware.cloud"
BOTH = ("settings.read", "settings.write", "settings.secrets.reveal")
PERMISSION_FILE = Path(__file__).resolve().parents[3] / "deploy" / "sample-app" / "permissions.json"


def declared() -> catalogue.Catalogue:
    raw = json.loads(PERMISSION_FILE.read_text())
    document = catalogue.merge(catalogue.empty_document(), raw["namespace"],
                               catalogue.definitions_from(raw["tenant_settings"]))
    return catalogue.Catalogue.from_document(document)


class FakeStore:
    """porth-common's TenantSettings surface, one partition per (environment, tenant)."""

    def __init__(self) -> None:
        self.rows: dict[tuple[str, str, str], Setting] = {}

    def bound(self, environment: str, tenant: str, actor: str) -> "Bound":
        return Bound(self, environment, tenant, actor)


class Bound:
    def __init__(self, store: FakeStore, environment: str, tenant: str, actor: str) -> None:
        self.store, self.env, self.tenant, self.actor = store, environment, tenant, actor
        self.environment, self.tenant_id = environment, tenant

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
    cat = declared()
    monkeypatch.setattr(SampleAppDirector, "tenant_settings", property(
        lambda self: catalogue.TenantSettingsAccess(
            fake.bound(self.environment, self.tenant_id, self.user_id), cat, self.can_perform, "tenant")))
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


def listed(context: dict) -> dict[str, dict]:
    status, body = send("GET", "/sample/settings", context)
    assert status == 200, body
    return {s["key"]: s for s in body["settings"]}


def test_a_plain_and_a_sensitive_value_round_trip(store):
    assert send("PUT", "/sample/settings/invoice.prefix", ctx(), {"value": "INV-"})[0] == 200
    # Sealed because the catalogue says so: the caller does not say sensitive.
    status, saved = send("PUT", "/sample/settings/supplierlink.api_key", ctx(), {"value": "s3cr3t"})
    assert status == 200 and saved["value"] == MASK and saved["sensitive"] is True
    assert send("GET", "/sample/settings/supplierlink.api_key", ctx())[1]["value"] == "s3cr3t"
    shown = listed(ctx())
    assert shown["invoice.prefix"]["value"] == "INV-" and shown["invoice.prefix"]["updated_by"] == "u-acme"
    assert shown["supplierlink.api_key"]["value"] == MASK


def test_the_list_offers_unset_settings_and_says_which_may_change(store):
    shown = listed(ctx())
    assert set(shown) == {"invoice.prefix", "supplierlink.api_key", "billing.plan"}
    assert shown["billing.plan"]["set"] is False and shown["billing.plan"]["can_write"] is False
    assert shown["invoice.prefix"]["can_write"] is True


def test_a_tenant_cannot_change_what_only_the_platform_sets(store):
    status, answer = send("PUT", "/sample/settings/billing.plan", ctx(), {"value": "gold"})
    assert status == 403 and "billing.plan" in json.dumps(answer)


PLATFORM_ONLY = ("billing.credit_limit", "support.notes")
EVERY_TENANT_PERMISSION = BOTH + ("approvals.read", "approvals.write")


def test_platform_only_settings_are_invisible_to_the_tenant(store):
    """Declared with no tenant-level access: not listed, and every route refuses,
    however many tenant permissions the caller holds."""
    admin = ctx(permissions=EVERY_TENANT_PERMISSION)
    assert not set(PLATFORM_ONLY) & set(listed(admin))
    for key in PLATFORM_ONLY:
        assert send("GET", f"/sample/settings/{key}", admin)[0] == 403
        assert send("PUT", f"/sample/settings/{key}", admin, {"value": 1})[0] == 403
        assert send("DELETE", f"/sample/settings/{key}", admin)[0] == 403


def test_platform_only_settings_are_the_platforms(store):
    cat = declared()
    for key in PLATFORM_ONLY:
        definition = cat.get(key)
        assert definition.tenant == catalogue.Access()
        assert definition.platform.read == "platform.tenant_settings.read"
        assert definition.platform.write == "platform.tenant_settings.write"


def test_an_undeclared_key_is_404_both_ways(store):
    assert send("PUT", "/sample/settings/greeting", ctx(), {"value": "hello"})[0] == 404
    assert send("GET", "/sample/settings/greeting", ctx())[0] == 404


def test_each_setting_answers_to_its_own_permissions(store):
    """With the tenant-settings feature off a tenant holds neither settings.*
    permission, but approvals.threshold answers to the approvals permissions."""
    approver = ctx(permissions=("approvals.read", "approvals.write"))
    assert set(listed(approver)) == {"approvals.threshold"}
    assert send("PUT", "/sample/settings/approvals.threshold", approver, {"value": 5000})[0] == 200
    assert send("PUT", "/sample/settings/invoice.prefix", approver, {"value": "X"})[0] == 403
    reader = ctx(permissions=("settings.read",))
    assert send("PUT", "/sample/settings/invoice.prefix", reader, {"value": "X"})[0] == 403


def test_revealing_the_secret_is_its_own_permission(store):
    send("PUT", "/sample/settings/supplierlink.api_key", ctx(), {"value": "s3cr3t"})
    editor = ctx(permissions=("settings.read", "settings.write"))
    shown = listed(editor)["supplierlink.api_key"]
    assert shown["set"] is True and shown["value"] == MASK
    assert shown["can_write"] is True and shown["can_reveal"] is False
    status, answer = send("GET", "/sample/settings/supplierlink.api_key", editor)
    assert status == 403 and "settings.secrets.reveal" in json.dumps(answer)
    # Replacing it needs no reveal.
    assert send("PUT", "/sample/settings/supplierlink.api_key", editor, {"value": "rotated"})[0] == 200
    assert listed(ctx())["supplierlink.api_key"]["can_reveal"] is True
    assert send("GET", "/sample/settings/supplierlink.api_key", ctx())[1]["value"] == "rotated"


def test_another_tenant_sees_none_of_it(store):
    send("PUT", "/sample/settings/invoice.prefix", ctx("acme"), {"value": "acme-only"})
    assert send("GET", "/sample/settings/invoice.prefix", ctx("globex"))[0] == 404
    assert listed(ctx("globex"))["invoice.prefix"]["set"] is False
    send("PUT", "/sample/settings/invoice.prefix", ctx("globex"), {"value": "globex"})
    assert send("GET", "/sample/settings/invoice.prefix", ctx("acme"))[1]["value"] == "acme-only"


def test_delete(store):
    send("PUT", "/sample/settings/invoice.prefix", ctx(), {"value": 1})
    assert send("DELETE", "/sample/settings/invoice.prefix", ctx())[0] == 204
    assert send("DELETE", "/sample/settings/invoice.prefix", ctx())[0] == 404


def test_a_key_porth_would_refuse_is_422(store):
    assert send("PUT", "/sample/settings/-bad", ctx(), {"value": 1})[0] == 422


def test_no_catalogue_closes_everything(monkeypatch):
    fake = FakeStore()
    empty = catalogue.Catalogue.from_document(None, installed=False)
    monkeypatch.setattr(SampleAppDirector, "tenant_settings", property(
        lambda self: catalogue.TenantSettingsAccess(
            fake.bound(self.environment, self.tenant_id, self.user_id), empty, self.can_perform, "tenant")))
    asyncio.set_event_loop(asyncio.new_event_loop())
    assert listed(ctx()) == {}
    status, answer = send("PUT", "/sample/settings/invoice.prefix", ctx(), {"value": 1})
    assert status == 404


def test_settings_that_are_not_installed_are_503(monkeypatch):
    def broken(self):
        raise TenantSettingsError("the install key's ARN could not be read")
    monkeypatch.setattr(SampleAppDirector, "tenant_settings", property(broken))
    asyncio.set_event_loop(asyncio.new_event_loop())
    assert send("GET", "/sample/settings", ctx())[0] == 503
