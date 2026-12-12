"""The function, with EMS's settings table and one store's Shopify stood in for."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import pathlib
import sys
import time

import httpx
import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

SLOT = "porth-dau"
HOST = f"shopify.api.{SLOT}.ems.estynsoftware.cloud"
CLIENT_ID, SECRET = "app-dau", "shpss_test"
STORE = "ems-test.myshopify.com"

# Pinned, not defaulted: the deploy workflow exports the slot it is deploying.
os.environ |= {"ENVIRONMENT_SLOT": SLOT, "SHOPIFY_CLIENT_ID": CLIENT_ID, "SHOPIFY_APP_HOST": HOST}


def page_token(secret: str = SECRET, **claims) -> str:
    """What Shopify gives the page."""
    def part(value) -> str:
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    now = int(time.time())
    signed = ".".join((part({"alg": "HS256", "typ": "JWT"}), part({
        "iss": f"https://{STORE}/admin", "dest": f"https://{STORE}", "aud": CLIENT_ID, "sub": "7",
        "exp": now + 60, "nbf": now, "iat": now, **claims})))
    return f"{signed}.{part(hmac.new(secret.encode(), signed.encode(), hashlib.sha256).digest())}"


class Store:
    """One store: who is on the page, and the record the app has saved there."""

    def __init__(self, value: str | None):
        self.value = value
        self.user = {"id": 7, "first_name": "Ada", "last_name": "Lovelace", "account_owner": False,
                     "email": "ada@acme.example", "email_verified": True}
        self.scope = "read_products"
        #: Who Shopify says works here, or None when the store's plan doesn't let an app see.
        self.staff: list[dict] | None = None
        self.down = False
        self.asked: list[str] = []

    @property
    def digest(self) -> str | None:
        return None if self.value is None else hashlib.sha256(self.value.encode()).hexdigest()

    def answer(self, request: httpx.Request) -> httpx.Response:
        assert request.url.host == STORE
        body = json.loads(request.content)
        if self.down:
            self.asked.append("down")
            return httpx.Response(502)
        if request.url.path == "/admin/oauth/access_token":
            self.asked.append("swap")
            assert (body["client_id"], body["client_secret"]) == (CLIENT_ID, SECRET)
            return httpx.Response(200, json={"access_token": "shpua_x", "associated_user": self.user,
                                             "associated_user_scope": self.scope})
        assert request.headers["X-Shopify-Access-Token"] == "shpua_x"
        if "staffMembers" in body["query"]:
            self.asked.append("staff")
            if self.staff is None:
                return httpx.Response(200, json={"data": None, "errors": [
                    {"message": "Access denied", "extensions": {"code": "ACCESS_DENIED"}}]})
            return httpx.Response(200, json={"data": {"staffMembers": {
                "nodes": self.staff, "pageInfo": {"hasNextPage": False, "endCursor": None}}}})
        if "metafieldsSet" not in body["query"]:
            self.asked.append("read")
            saved = None if self.value is None else {"value": self.value, "compareDigest": self.digest}
            return httpx.Response(200, json={"data": {"currentAppInstallation": {
                "id": "gid://shopify/AppInstallation/1", "metafield": saved}}})
        self.asked.append("save")
        [given] = body["variables"]["metafields"]
        assert given["compareDigest"] == self.digest
        self.value = given["value"]
        return httpx.Response(200, json={"data": {"metafieldsSet": {
            "metafields": [{"compareDigest": self.digest}], "userErrors": []}}})


def record(**assignments: list[str]) -> str:
    return json.dumps({"format": 1, "roles": ["viewer", "tenant-admin", "auditor"],
                       "assignments": {f"{who}@acme.example": roles for who, roles in assignments.items()}})


@pytest.fixture
def settings_table():
    """EMS's settings table as Porth's install writes it: this slot's app, and another's."""
    import estyn_settings as es
    from estyn_shopify_auth import settings as items

    store, keys = es.Store.memory(), es.Keys.memory()
    es.ensure_table(store, keys, secret_name="ems-settings/key", freshness_check_seconds=0)

    def write(**apps: dict[str, str]) -> None:
        values = {"@install": {**items.STANDARD_VALUES, items.APPS: {}, items.CLIENT_SECRETS: {}}}
        for slot, secrets in apps.items():
            values[slot.replace("_", "-")] = {
                items.APPS: {app: {"scopes": "read_products"} for app in secrets},
                items.CLIENT_SECRETS: secrets}
        plan = es.plan(store, items.declaration(read_permission="r", write_permission="w"), values)
        assert plan.errors == []
        es.apply(store, plan)

    write(porth_dau={CLIENT_ID: SECRET}, porth_sample={"app-sample": "shpss_other"})
    return store, keys, write


@pytest.fixture
def installed(settings_table, monkeypatch):
    """The function's settings come from that table."""
    import estyn_settings as es

    from shopify_app import app_settings

    store, keys, write = settings_table
    monkeypatch.setattr(app_settings, "_settings", None)
    monkeypatch.setattr(es, "connect_from_env",
                        lambda *, environments=None: es.Settings.connect(store, keys, environments=environments))
    return write


@pytest.fixture
def store() -> Store:
    return Store(record(ada=["viewer"], boss=["tenant-admin", "viewer"]))


@pytest.fixture
def call(installed, store):
    """Ask the function, as a page open in the store would."""
    from fastapi.testclient import TestClient

    from shopify_app import web

    api = web.build()
    api.dependency_overrides[web.shopify] = lambda: httpx.Client(transport=httpx.MockTransport(store.answer))
    client = TestClient(api, base_url=f"https://{HOST}")

    def ask(method: str = "GET", path: str = "/api/roles", *, token: str | None = None, **kw) -> httpx.Response:
        headers = {"authorization": f"Bearer {page_token() if token is None else token}", **kw.pop("headers", {})}
        return client.request(method, path, headers=headers, **kw)

    return ask
