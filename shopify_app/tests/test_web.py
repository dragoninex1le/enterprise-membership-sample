"""The People and roles page, and what its requests may see and change."""

from __future__ import annotations

import json
import logging

import pytest
from conftest import CLIENT_ID, HOST, STORE, page_token, record

VIEWER = [{"email": "grace@acme.example", "roles": ["viewer"]}]


# --- the page -------------------------------------------------------------------------


def test_the_page_opens_only_inside_the_admin_of_the_store_that_asked(call):
    page = call(path="/", params={"shop": STORE, "host": "abc", "id_token": "x"})
    assert page.status_code == 200 and f'content="{CLIENT_ID}"' in page.text
    assert page.headers["content-security-policy"] == (
        f"frame-ancestors https://{STORE} https://admin.shopify.com;")
    assert (page.headers["cache-control"], page.headers["x-content-type-options"]) == ("no-store", "nosniff")


@pytest.mark.parametrize("shop", [None, "", "evil.example", f"{STORE}.evil.example", f"{STORE}; *", f"{STORE}\n"])
def test_the_page_opened_anywhere_else_says_so_and_cannot_be_framed(call, shop):
    page = call(path="/", params={} if shop is None else {"shop": shop})
    assert page.headers["content-security-policy"] == "frame-ancestors 'none'"
    assert "works only inside Shopify" in page.text and "app-bridge" not in page.text


def test_the_pages_own_files_are_served(call):
    assert call(path="/app.js").headers["content-type"].startswith("text/javascript")
    assert call(path="/app.css").headers["content-type"].startswith("text/css")
    for other in ("/docs", "/openapi.json", "/elsewhere.html", "/page/index.html"):
        assert call(path=other).status_code == 404


@pytest.mark.parametrize("path", ["/", "/app.js", "/api/roles"])
@pytest.mark.parametrize("host", ["acme.api.porth-dau.ems.estynsoftware.cloud", f"{HOST}.evil.example", "x"])
def test_no_other_host_is_answered(call, store, path, host):
    """The same mapping is on every tenant's API host."""
    assert call(path=path, headers={"host": host}, params={"shop": STORE}).status_code == 404
    assert store.asked == []


# --- who sees it ----------------------------------------------------------------------


def test_the_owner_sees_who_has_which_role(call, store):
    store.user |= {"account_owner": True, "email": "owner@acme.example"}
    shown = call()
    assert shown.status_code == 200 and shown.headers["cache-control"] == "no-store"
    body = shown.json()
    assert (body["store"], body["digest"], body["unreadable"]) == (STORE, store.digest, False)
    assert body["you"] == {"email": "owner@acme.example", "owner": True}
    assert [r["name"] for r in body["offered"]] == ["viewer", "ar-clerk", "ap-clerk", "controller", "tenant-admin"]
    assert body["people"] == [{"email": "ada@acme.example", "roles": ["viewer"]},
                              {"email": "boss@acme.example", "roles": ["tenant-admin", "viewer"]}]


@pytest.mark.parametrize("email, status", [("boss@acme.example", 200), ("Boss@Acme.example", 200),
                                           ("ada@acme.example", 403), ("new@acme.example", 403)])
def test_anyone_else_sees_and_changes_them_only_as_a_tenant_admin(call, store, email, status):
    store.user["email"] = email
    before, digest = store.value, store.digest
    assert call().status_code == status
    changed = call("PUT", json={"people": VIEWER, "digest": digest})
    assert changed.status_code == status
    if status == 403:
        assert changed.json() == call().json() == {"error": "not_allowed"}
        assert store.value == before and "save" not in store.asked


def test_a_store_nobody_has_set_up_yet_is_the_owners_to_start(call, store):
    store.value = None
    assert call().json() == {"error": "not_allowed"}
    store.user["account_owner"] = True
    body = call().json()
    assert (body["people"], body["digest"], body["unreadable"]) == ([], None, False)
    saved = call("PUT", json={"people": VIEWER, "digest": None}).json()
    assert (saved["people"], saved["digest"]) == (VIEWER, store.digest)


def test_a_record_that_cannot_be_read_is_the_owners_to_replace(call, store, caplog):
    store.value = "{"
    assert call().status_code == 403
    store.user["account_owner"] = True
    body = call().json()
    assert (body["unreadable"], body["people"], body["digest"]) == (True, [], store.digest)
    assert "can't be read" in caplog.text
    assert call("PUT", json={"people": VIEWER, "digest": store.digest}).json()["unreadable"] is False


# --- saving ---------------------------------------------------------------------------


def test_a_save_is_what_porth_reads_at_sign_in(call, store):
    """Every role EMS offers is named, whoever has it: a role is used at sign-in only if
    the record says the application offered it."""
    store.user["email"] = "boss@acme.example"
    people = [{"email": " Grace@Acme.example", "roles": ["controller"]},
              {"email": "boss@acme.example", "roles": ["tenant-admin"]}]
    saved = call("PUT", json={"people": people, "digest": store.digest})
    assert saved.status_code == 200 and saved.json()["digest"] == store.digest
    assert json.loads(store.value) == {
        "format": 1, "roles": ["viewer", "ar-clerk", "ap-clerk", "controller", "tenant-admin"],
        "assignments": {"grace@acme.example": ["controller"], "boss@acme.example": ["tenant-admin"]}}


def test_a_save_over_somebody_elses_is_refused(call, store):
    store.user["account_owner"] = True
    seen, store.value = store.digest, record(ada=["viewer"], grace=["viewer"])
    theirs = store.value
    answer = call("PUT", json={"people": VIEWER, "digest": seen})
    assert (answer.status_code, answer.json()) == (409, {"error": "changed"}) and store.value == theirs


@pytest.mark.parametrize("people, why", [
    ([{"email": "grace@acme.example", "roles": ["supplier"]}], "person 1 has a role that is not offered"),
    ([{"email": "grace@acme.example", "roles": ["auditor"]}], "person 1 has a role that is not offered"),
    ([*VIEWER, {"email": "grace", "roles": ["viewer"]}], "person 2 has no valid email"),
    ([*VIEWER, {"email": "ada@acme.example", "roles": []}], "person 2 has no role"),
    ([{"email": "grace@acme.example"}], "malformed: body.people.0.roles"),
    ([{"email": "grace@acme.example", "roles": "viewer"}], "malformed: body.people.0.roles"),
    (None, "malformed: body.people"),
])
def test_a_save_that_is_not_people_and_roles_is_refused(call, store, people, why):
    store.user["account_owner"] = True
    before = store.value
    answer = call("PUT", json={"people": people, "digest": store.digest})
    assert answer.status_code == 422 and answer.json()["error"] == "invalid"
    assert why in answer.json()["detail"] and "acme.example" not in answer.text
    assert store.value == before


def test_a_save_says_which_version_it_replaces(call, store):
    store.user["account_owner"] = True
    assert call("PUT", json={"people": VIEWER}).json()["detail"] == "malformed: body.digest"


# --- refusals -------------------------------------------------------------------------


@pytest.mark.parametrize("method", ["GET", "PUT"])
@pytest.mark.parametrize("token", ["", "not-a-token", page_token("shpss_other"), page_token(aud="another-app")])
def test_a_request_without_shopifys_token_is_refused_before_anything_else(call, store, method, token):
    answer = call(method, token=token, **({"json": {"people": VIEWER, "digest": None}} if method == "PUT" else {}))
    assert (answer.status_code, answer.json()) == (401, {"error": "page_token"})
    assert answer.headers["x-shopify-retry-invalid-session-request"] == "1"
    assert store.asked == []


def test_only_a_bearer_token_is_one(call, store):
    assert call(headers={"authorization": f"Basic {page_token()}"}).status_code == 401
    assert call(headers={"authorization": page_token()}).status_code == 401


def test_a_person_shopify_has_not_verified_is_refused(call, store):
    store.user |= {"account_owner": True, "email_verified": False}
    answer = call()
    assert (answer.status_code, answer.json()) == (403, {"error": "not_verified"})


def test_shopify_not_answering_is_said_as_that(call, store):
    store.down = True
    answer = call()
    assert (answer.status_code, answer.json()) == (503, {"error": "shopify_unavailable"})


@pytest.mark.parametrize("apps", [{"porth_dau": {}}, {"porth_dau": {"another-app": "shpss_test"}}])
def test_an_environment_without_this_app_answers_nobody(call, store, installed, caplog, apps):
    installed(**apps)
    answer = call()
    assert (answer.status_code, answer.json()) == (503, {"error": "not_configured"})
    assert "UnknownAppError" in caplog.text and store.asked == []


def test_a_table_that_cannot_be_read_answers_nobody(call, store, caplog, monkeypatch):
    import estyn_settings as es

    def refuse(**_):
        raise es.SettingsError("AccessDenied")

    monkeypatch.setattr(es, "connect_from_env", refuse)
    assert call().json() == {"error": "not_configured"} and "AccessDenied" in caplog.text


def test_a_new_secret_is_used_without_a_restart(call, store, installed, monkeypatch):
    import conftest

    assert call().status_code == 403  # read once with the old one
    installed(porth_dau={CLIENT_ID: "shpss_new"})
    monkeypatch.setattr(conftest, "SECRET", "shpss_new")
    assert call().status_code == 401  # the old secret no longer makes a token
    assert call(token=page_token("shpss_new")).status_code == 403


def test_nothing_personal_is_logged(call, store, caplog):
    caplog.set_level(logging.DEBUG, logger="shopify_app")
    caplog.set_level(logging.DEBUG, logger="estyn_shopify_auth")
    token = page_token()
    call(token=token)
    call("PUT", token=token, json={"people": [{"email": "no-one"}], "digest": None})
    call("PUT", token=token, json={"people": VIEWER, "digest": store.digest})
    store.user["account_owner"] = True
    call("PUT", token=token, json={"people": VIEWER, "digest": store.digest})
    ours = "\n".join(r.getMessage() for r in caplog.records if r.name.startswith(("shopify_app", "estyn_shopify")))
    assert "roles saved" in ours and "error=not_allowed" in ours
    for private in ("acme.example", "Ada", "no-one", token, "shpua_x", "shpss_test"):
        assert private not in ours
