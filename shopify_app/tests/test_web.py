"""The Users and roles page, and what its requests may see and change."""

from __future__ import annotations

import json
import logging

import pytest
from conftest import CLIENT_ID, HOST, STORE, page_token, record

VIEWER = [{"email": "grace@acme.example", "roles": ["viewer"]}]
#: The person on the page, who is always shown.
YOU = [{"email": "ada@acme.example", "roles": []}]


def who_has_what(body: dict) -> list[dict]:
    return [{"email": p["email"], "roles": p["roles"]} for p in body["people"]]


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
    store.user |= {"account_owner": True, "email": "Owner@Acme.example"}
    shown = call()
    assert shown.status_code == 200 and shown.headers["cache-control"] == "no-store"
    body = shown.json()
    assert (body["store"], body["digest"], body["unreadable"]) == (STORE, store.digest, False)
    assert body["you"] == {"email": "owner@acme.example", "owner": True}
    assert [(r["name"], r["own"], bool(r["says"])) for r in body["offered"]] == [
        ("viewer", False, True), ("ar-clerk", False, True), ("ap-clerk", False, True),
        ("controller", False, True), ("tenant-admin", False, True), ("auditor", True, False)]
    assert who_has_what(body) == [{"email": "ada@acme.example", "roles": ["viewer"]},
                                  {"email": "boss@acme.example", "roles": ["tenant-admin", "viewer"]},
                                  {"email": "owner@acme.example", "roles": []}]
    assert [p["saved"] for p in body["people"]] == [True, True, False] and "save" not in store.asked


def test_whoever_is_on_the_page_is_in_the_list_once(call, store):
    """Shopify gives an address as it was typed, and the record keeps it in lower case."""
    store.user["email"] = "Boss@Acme.example"
    assert [p["email"] for p in call().json()["people"]] == ["ada@acme.example", "boss@acme.example"]


def test_opening_the_app_puts_a_person_on_the_list_for_the_owner_to_give_a_role(call, store):
    """Nobody types them in, and being listed gives nothing."""
    store.user["email"] = "New@Acme.example"
    assert call().json() == {"error": "not_allowed"}
    assert call("POST", "/api/me").json() == {"store": STORE, "roles": []}
    assert call().json() == {"error": "not_allowed"}
    store.user |= {"email": "owner@acme.example", "account_owner": True}
    shown = call().json()
    assert {"email": "new@acme.example", "roles": []} in who_has_what(shown)
    people = [{**p, "roles": ["controller"]} if p["email"] == "new@acme.example" else p for p in shown["people"]]
    saved = call("PUT", json={"roles": ["auditor"], "people": people, "digest": shown["digest"]})
    assert saved.status_code == 200
    store.user |= {"email": "new@acme.example", "account_owner": False}
    assert call("POST", "/api/me").json()["roles"] == ["controller"]


def test_the_first_person_to_open_it_can_be_anyone(call, store):
    store.value = None
    assert call("POST", "/api/me").json()["roles"] == []
    assert json.loads(store.value) == {
        "format": 1, "roles": ["viewer", "ar-clerk", "ap-clerk", "controller", "tenant-admin"],
        "assignments": {"ada@acme.example": []}}


def test_a_record_that_cannot_be_read_takes_nobody(call, store):
    store.value = "{"
    assert call("POST", "/api/me").status_code == 422 and store.value == "{"


@pytest.mark.parametrize("email, status", [("boss@acme.example", 200), ("Boss@Acme.example", 200),
                                           ("ada@acme.example", 403), ("new@acme.example", 403)])
def test_anyone_else_sees_and_changes_them_only_as_a_tenant_admin(call, store, email, status):
    store.user["email"] = email
    before, digest = store.value, store.digest
    assert call().status_code == status
    changed = call("PUT", json={"roles": [], "people": VIEWER, "digest": digest})
    assert changed.status_code == status
    if status == 403:
        assert changed.json() == call().json() == {"error": "not_allowed"}
        assert store.value == before and "save" not in store.asked


def test_a_store_nobody_has_set_up_yet_is_the_owners_to_start(call, store):
    store.value = None
    assert call().json() == {"error": "not_allowed"}
    store.user["account_owner"] = True
    body = call().json()
    assert (who_has_what(body), body["digest"], body["unreadable"]) == (YOU, None, False)
    saved = call("PUT", json={"roles": [], "people": VIEWER, "digest": None}).json()
    assert (who_has_what(saved), saved["digest"]) == (VIEWER + YOU, store.digest)


def test_a_record_that_cannot_be_read_is_the_owners_to_replace(call, store, caplog):
    store.value = "{"
    assert call().status_code == 403
    store.user["account_owner"] = True
    body = call().json()
    assert (body["unreadable"], who_has_what(body), body["digest"]) == (True, YOU, store.digest)
    assert "can't be read" in caplog.text
    assert call("PUT", json={"roles": [], "people": VIEWER, "digest": store.digest}).json()["unreadable"] is False


# --- the store's users, where Shopify gives them ---------------------------------------


def account(name: str, **more) -> dict:
    return {"email": f"{name.lower()}@acme.example", "name": name, "active": True, "accountType": "REGULAR", **more}


@pytest.fixture
def owner(store):
    store.user |= {"email": "owner@acme.example", "account_owner": True}
    return store


def test_where_shopify_gives_the_stores_users_they_are_all_listed(call, owner):
    """Who has a role but no longer works there is still shown, to be taken off."""
    owner.scope, owner.staff = "read_products,read_users", [account("Owner"), account("Ada"), account("Grace")]
    body = call().json()
    assert body["staff_list"] is True
    assert [(p["email"], p["name"], p["roles"], p["saved"], p["staff"]) for p in body["people"]] == [
        ("ada@acme.example", "Ada", ["viewer"], True, True),
        ("boss@acme.example", "", ["tenant-admin", "viewer"], True, False),
        ("owner@acme.example", "Ada Lovelace", [], False, True), ("grace@acme.example", "Grace", [], False, True)]
    assert "save" not in owner.asked


@pytest.mark.parametrize("scope, staff, asked", [
    ("read_products", [account("Grace")], False),  # the app doesn't have the permission
    ("read_products,read_users", None, True),      # it does, and the store's plan doesn't
])
def test_where_shopify_does_not_people_are_added_by_hand(call, owner, scope, staff, asked):
    owner.scope, owner.staff = scope, staff
    body = call().json()
    assert (body["staff_list"], "staff" in owner.asked) == (False, asked)
    assert [p["email"] for p in body["people"]] == ["ada@acme.example", "boss@acme.example", "owner@acme.example"]
    saved = call("PUT", json={"roles": ["auditor"], "people": VIEWER, "digest": body["digest"]})
    assert who_has_what(saved.json())[0] == VIEWER[0]


def test_the_stores_users_are_read_only_for_someone_who_may_change_roles(call, store):
    store.scope, store.staff = "read_users", [account("Grace")]
    assert call().status_code == 403 and "staff" not in store.asked
    assert call("POST", "/api/me").json() == {"store": STORE, "roles": ["viewer"]} and "staff" not in store.asked


# --- saving ---------------------------------------------------------------------------


def test_a_save_is_what_porth_reads_at_sign_in(call, store):
    """Every role EMS offers is named, whoever has it: a role is used at sign-in only if
    the record says the application offered it."""
    store.user["email"] = "boss@acme.example"
    people = [{"email": " Grace@Acme.example", "roles": ["controller"]},
              {"email": "boss@acme.example", "roles": ["tenant-admin"]}]
    saved = call("PUT", json={"roles": [], "people": people, "digest": store.digest})
    assert saved.status_code == 200 and saved.json()["digest"] == store.digest
    assert json.loads(store.value) == {
        "format": 1, "roles": ["viewer", "ar-clerk", "ap-clerk", "controller", "tenant-admin"],
        "assignments": {"grace@acme.example": ["controller"], "boss@acme.example": ["tenant-admin"]}}


def test_a_save_over_somebody_elses_is_refused(call, store):
    store.user["account_owner"] = True
    seen, store.value = store.digest, record(ada=["viewer"], grace=["viewer"])
    theirs = store.value
    answer = call("PUT", json={"roles": [], "people": VIEWER, "digest": seen})
    assert (answer.status_code, answer.json()) == (409, {"error": "changed"}) and store.value == theirs


@pytest.mark.parametrize("people, why", [
    ([{"email": "grace@acme.example", "roles": ["supplier"]}], "person 1 has a role that is not offered"),
    ([{"email": "grace@acme.example", "roles": ["auditor"]}], "person 1 has a role that is not offered"),
    ([*VIEWER, {"email": "grace", "roles": ["viewer"]}], "person 2 has no valid email"),
    ([*VIEWER, *VIEWER], "person 2 is listed twice"),
    ([{"email": "grace@acme.example"}], "malformed: body.people.0.roles"),
    ([{"email": "grace@acme.example", "roles": "viewer"}], "malformed: body.people.0.roles"),
    (None, "malformed: body.people"),
])
def test_a_save_that_is_not_people_and_roles_is_refused(call, store, people, why):
    store.user["account_owner"] = True
    before = store.value
    answer = call("PUT", json={"roles": [], "people": people, "digest": store.digest})
    assert answer.status_code == 422 and answer.json()["error"] == "invalid"
    assert why in answer.json()["detail"] and "acme.example" not in answer.text
    assert store.value == before


def test_a_role_the_store_creates_is_saved_and_given_like_emss_own(call, store):
    store.user["account_owner"] = True
    people = [{"email": "grace@acme.example", "roles": ["viewer", "Store manager"]}]
    saved = call("PUT", json={"roles": ["Store manager", "Gérant"], "people": people,
                              "digest": store.digest}).json()
    assert [r for r in saved["offered"] if r["own"]] == [
        {"name": "Store manager", "says": "", "own": True}, {"name": "Gérant", "says": "", "own": True}]
    assert who_has_what(saved) == people + YOU and call().json() == saved
    # What Porth reads at sign-in, as the shared package reads it.
    from estyn_shopify_auth import RoleRecord

    assert RoleRecord.parse(store.value).names_for("Grace@acme.example") == ["viewer", "Store manager"]


def test_a_role_left_out_is_taken_away_once_nobody_has_it(call, store):
    """``auditor`` is the store's own in the saved record."""
    store.user["account_owner"] = True
    grace = [{"email": "grace@acme.example", "roles": ["auditor"]}]
    refused = call("PUT", json={"roles": [], "people": grace, "digest": store.digest})
    assert refused.status_code == 422 and "not offered: ['auditor']" in refused.json()["detail"]
    assert call("PUT", json={"roles": ["auditor"], "people": grace, "digest": store.digest}).status_code == 200
    call("PUT", json={"roles": [], "people": VIEWER, "digest": store.digest})
    assert "auditor" not in store.value


@pytest.mark.parametrize("names, why", [
    ([""], "new role 1 has no usable name"), ([" till"], "new role 1 has no usable name"),
    (["till", "a  b"], "new role 2 has no usable name"), (["a\nb"], "new role 1 has no usable name"),
    (["a\u202eb"], "new role 1 has no usable name"), (["x" * 61], "new role 1 has a name over 60"),
    (["Viewer"], "already a role called Viewer"), (["TENANT-ADMIN"], "already a role called TENANT-ADMIN"),
    (["Till", "till"], "already a role called till"), (["Supplier"], "supplier is for suppliers"),
    ([f"role {n}" for n in range(21)], "at most 20 roles"),
    (None, "malformed: body.roles"), ([1], "malformed: body.roles.0"),
])
def test_a_role_name_that_could_not_be_used_is_refused(call, store, names, why):
    """EMS takes names that differ only in capitals as one role, and Porth matches them
    exactly, so a second spelling would be a role that does nothing."""
    store.user["account_owner"] = True
    before = store.value
    answer = call("PUT", json={"roles": names, "people": VIEWER, "digest": store.digest})
    assert answer.status_code == 422 and why in answer.json()["detail"]
    assert store.value == before


def test_a_save_that_does_not_name_the_stores_roles_takes_none_away(call, store):
    store.user["account_owner"] = True
    answer = call("PUT", json={"people": VIEWER, "digest": store.digest})
    assert (answer.status_code, answer.json()["detail"]) == (422, "malformed: body.roles")


def test_only_someone_who_may_change_roles_can_create_one(call, store):
    before = store.value
    assert call("PUT", json={"roles": ["Till"], "people": VIEWER, "digest": store.digest}).status_code == 403
    assert store.value == before


def test_a_save_says_which_version_it_replaces(call, store):
    store.user["account_owner"] = True
    assert call("PUT", json={"roles": [], "people": VIEWER}).json()["detail"] == "malformed: body.digest"


# --- refusals -------------------------------------------------------------------------


@pytest.mark.parametrize("method", ["GET", "PUT", "POST"])
@pytest.mark.parametrize("token", ["", "not-a-token", page_token("shpss_other"), page_token(aud="another-app")])
def test_a_request_without_shopifys_token_is_refused_before_anything_else(call, store, method, token):
    answer = call(method, "/api/me" if method == "POST" else "/api/roles", token=token, **({"json": {"roles": [], "people": VIEWER, "digest": None}} if method == "PUT" else {}))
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
    call("PUT", token=token, json={"roles": [], "people": [{"email": "no-one"}], "digest": None})
    store.value = record()
    call("POST", "/api/me", token=token)
    call("PUT", token=token, json={"roles": [], "people": VIEWER, "digest": store.digest})
    store.user["account_owner"] = True
    call("PUT", token=token, json={"roles": [], "people": VIEWER, "digest": store.digest})
    ours = "\n".join(r.getMessage() for r in caplog.records if r.name.startswith(("shopify_app", "estyn_shopify")))
    assert "person added" in ours and "roles saved" in ours and "error=not_allowed" in ours
    for private in ("acme.example", "Ada", "no-one", token, "shpua_x", "shpss_test"):
        assert private not in ours
