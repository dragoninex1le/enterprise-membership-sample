"""Expenses: an object that belongs to one person, shared out group by group (PORTH-722).

Richard, 1 January 2027: "We are using an expense report use case as an example - but it's
functionality is about having objects which are owned by single user and sharing them out";
"Yes management will be groups". So Accounting is a group an administrator made, Management
the approver group that says what comes into it, and globex's auditors a group another tenant
made and opened."""
from __future__ import annotations

from collections import namedtuple

import pytest

from porth_common import app_groups
from porth_common.models.approver_group import approver_token, approves_entry

from sample_app import shared_content as sc
from sample_app.sharing import expenses
from sample_app.tests.test_shared_content import _deliver, apis, table  # noqa: F401  (fixtures)

REPOSITORY = "sample-app:expenses"
ACCOUNTING, MANAGEMENT = "acme:accounting", "acme:approver:management"
AUDITORS, PARTNERS = "globex:auditors", "globex:approver:partners"
INTO_ACCOUNTING, INTO_AUDITORS = ({"group": "tenant-groups", "to_group": g} for g in (ACCOUNTING, AUDITORS))
Named = namedtuple("Named", "user_display_name user_email")
LUNCH = {"title": "Lunch", "amount": 4250, "currency": "GBP", "spent_on": "2026-12-30", "category": "meals"}


def _group(group_id, name, tenant_name="", repository_id=REPOSITORY):
    return app_groups.ReceivingGroup(id=group_id, name=name, tenant_id=group_id.partition(":")[0],
                                     tenant_name=tenant_name, repository_id=repository_id)


@pytest.fixture
def opened(monkeypatch):
    """The groups Porth knows, a tenant's own and those open to others; and what it was asked."""
    there = {AUDITORS: _group(AUDITORS, "Auditors", "Globex"), ACCOUNTING: _group(ACCOUNTING, "Accounting")}
    there["asked"] = []

    def receiving_group(group_id, *, tenant_id, environment, function_name, client=None):
        there["asked"].append((group_id, tenant_id, environment, function_name))
        return there.get(group_id)

    monkeypatch.setenv("PORTH_APP_GROUPS_FUNCTION", "porth-dev-app-groups")
    monkeypatch.setattr(app_groups, "receiving_group", receiving_group)
    return there


@pytest.fixture
def who(apis, opened):  # noqa: F811
    def person(user, *groups, tenant="acme", org="org-1", into=(), perms=("expenses.write",), **kw):
        approving = tuple(approves_entry(approver_token(REPOSITORY, "expense", "tenant-groups", g), a)
                          for g, a in into)
        groups = (*groups, *(a for _, a in into))
        made = {g: "expenses" for g in groups}
        return apis(tenant, user, org=org, sharing=True, groups=groups, approving=approving,
                    perms=perms, group_for=made, **kw)

    return {
        "person": person, "ann": person("ann"), "bob": person("bob"),
        "clerk": person("clerk", ACCOUNTING), "manager": person("mia", into=[(ACCOUNTING, MANAGEMENT)]),
        "auditor": person("gus", AUDITORS, tenant="globex", org="org-2"),
        "partner": person("pat", tenant="globex", org="org-2", into=[(AUDITORS, PARTNERS)]),
    }


def _make(client, **more):
    made = client.post("/shared/expenses", json={**LUNCH, **more})
    assert made.status_code == 201, made.text
    return made.json()["object_id"]


def _ids(client, path=""):
    return [e["object_id"] for e in client.get(f"/shared/expenses{path}").json()]


def _act(client, oid, act, body):
    return client.post(f"/shared/expenses/{oid}/{act}", json=body)


def _desk(client):
    return [(e["kind"], e["scope"], e["expense"]["title"]) for e in client.get("/shared/expenses/desk").json()]


def _reason(response):
    return response.status_code, response.json()["detail"]["reason"]


def test_an_expense_is_its_makers_alone(who):
    oid = _make(who["ann"])
    mine = who["ann"].get("/shared/expenses/mine").json()
    assert [(e["object_id"], e["owner_user_id"], e["amount"]) for e in mine] == [(oid, "ann", 4250)]
    # Nobody else in the tenant finds it or opens it, its administrator and Accounting included.
    admin = who["person"]("root", perms=("expenses.write", "expenses.appoint.tenant"))
    for other in (who["bob"], who["clerk"], who["manager"], who["auditor"], admin):
        assert _ids(other) == _ids(other, "/mine") == []
        assert _reason(other.get(f"/shared/expenses/{oid}"))[0] == 404
        assert other.put(f"/shared/expenses/{oid}", json=LUNCH).status_code == 404
        assert other.delete(f"/shared/expenses/{oid}").status_code == 404
        assert _act(other, oid, "share", INTO_ACCOUNTING).status_code == 404
    assert who["ann"].put(f"/shared/expenses/{oid}", json={**LUNCH, "amount": 1}).json()["amount"] == 1
    # The same user id in another tenant is somebody else.
    assert who["person"]("ann", tenant="globex").get(f"/shared/expenses/{oid}").status_code == 404
    assert who["ann"].delete(f"/shared/expenses/{oid}").status_code == 204 and _ids(who["ann"], "/mine") == []


def test_who_may_make_one(who):
    assert who["ann"].get("/shared/expenses/me").json()["may_write"] is True
    reader = who["person"]("ria", perms=())
    assert reader.get("/shared/expenses/me").json()["may_write"] is False
    assert _reason(reader.post("/shared/expenses", json=LUNCH)) == (403, "permission_denied")
    for wrong in ({"amount": 0}, {"amount": 12.5}, {"currency": "XXX"}, {"spent_on": "soon"}, {"title": ""}):
        assert who["ann"].post("/shared/expenses", json={**LUNCH, **wrong}).status_code == 422, wrong


def test_shared_with_a_group_it_waits_for_that_groups_approver(who):
    """She shares it with Accounting, which she is not in."""
    oid = _make(who["ann"])
    shared = _act(who["ann"], oid, "share", INTO_ACCOUNTING)
    assert shared.status_code == 200 and shared.json()["status"]["groups"] == [
        {"group_id": ACCOUNTING, "waiting": True}]
    assert _ids(who["clerk"]) == [] and who["clerk"].get(f"/shared/expenses/{oid}").status_code == 404
    assert _desk(who["manager"]) == [("proposal", ACCOUNTING, "Lunch")]
    assert _ids(who["manager"]) == []
    for nobody in (who["ann"], who["clerk"], who["bob"], who["partner"]):
        assert _act(nobody, oid, "approve", INTO_ACCOUNTING).status_code in (403, 404)
    # While it waits it does not change, and is not deleted.
    assert _reason(who["ann"].put(f"/shared/expenses/{oid}", json={**LUNCH, "amount": 9})) == (409, "waiting_for_approval")
    assert _reason(who["ann"].delete(f"/shared/expenses/{oid}")) == (409, "still_shared")

    sent_back = _act(who["manager"], oid, "decline", {**INTO_ACCOUNTING, "reason": "No receipt"})
    assert sent_back.status_code == 200 and "sent_back" not in sent_back.json()
    [mine] = who["ann"].get("/shared/expenses/mine").json()
    assert mine["status"]["sent_back"]["reason"] == "No receipt" and mine["status"]["groups"] == []
    assert who["ann"].put(f"/shared/expenses/{oid}", json={**LUNCH, "notes": "Receipt 12"}).status_code == 200
    _act(who["ann"], oid, "share", INTO_ACCOUNTING)
    assert _act(who["manager"], oid, "approve", INTO_ACCOUNTING).status_code == 200

    assert _ids(who["clerk"]) == [oid] and _ids(who["bob"]) == []
    read = who["clerk"].get(f"/shared/expenses/{oid}").json()
    assert read["notes"] == "Receipt 12" and read["status"]["groups"] == [{"group_id": ACCOUNTING, "waiting": False}]
    # A reader reads: they neither change it nor pass it on.
    assert who["clerk"].put(f"/shared/expenses/{oid}", json=LUNCH).status_code == 403
    assert _act(who["clerk"], oid, "share", INTO_AUDITORS).status_code == 403
    assert _act(who["clerk"], oid, "unshare", INTO_ACCOUNTING).status_code == 403
    # She takes it back, and it is hers alone again.
    _act(who["ann"], oid, "unshare", INTO_ACCOUNTING)
    assert _ids(who["clerk"]) == [] and _ids(who["ann"], "/mine") == [oid]


def test_an_approved_expense_changes_when_the_approver_says_so(who):
    oid = _make(who["ann"])
    _act(who["ann"], oid, "share", INTO_ACCOUNTING), _act(who["manager"], oid, "approve", INTO_ACCOUNTING)
    held = who["ann"].put(f"/shared/expenses/{oid}", json={**LUNCH, "amount": 9900})
    assert held.status_code == 202 and held.json()["edit_held"] is True
    assert [(h["amount"], h["mine"]) for h in held.json()["held"]] == [(9900, True)]
    assert who["clerk"].get(f"/shared/expenses/{oid}").json()["amount"] == 4250
    [entry] = who["manager"].get("/shared/expenses/desk").json()
    assert (entry["kind"], entry["expense"]["amount"], entry["suggestion"]["amount"]) == ("change", 4250, 9900)
    accepted = _act(who["manager"], oid, f"suggestions/{entry['suggestion']['id']}/accept", {})
    assert accepted.status_code == 200
    assert who["clerk"].get(f"/shared/expenses/{oid}").json()["amount"] == 9900
    # And it can be taken back out of the group.
    out = _act(who["manager"], oid, "take-out", {**INTO_ACCOUNTING, "reason": "Paid twice"})
    assert out.status_code == 200 and _ids(who["clerk"]) == []
    assert who["ann"].get(f"/shared/expenses/{oid}").json()["status"]["taken_out"]["reason"] == "Paid twice"


def test_shared_with_a_group_another_tenant_opened(who, opened):
    oid = _make(who["ann"])
    shared = _act(who["ann"], oid, "share", INTO_AUDITORS)
    assert shared.status_code == 200, shared.text
    assert opened["asked"] == [(AUDITORS, "acme", "e-test", "porth-dev-app-groups")]
    assert shared.json()["status"]["groups"] == [
        {"group_id": AUDITORS, "waiting": True, "name": "Auditors", "tenant_name": "Globex"}]
    # Its own approver group decides, not her tenant's.
    assert _desk(who["manager"]) == [] and _desk(who["partner"]) == [("proposal", AUDITORS, "Lunch")]
    assert _act(who["manager"], oid, "approve", INTO_AUDITORS).status_code == 403
    assert _act(who["partner"], oid, "approve", INTO_AUDITORS).status_code == 200
    assert _ids(who["auditor"]) == [oid]
    read = who["auditor"].get(f"/shared/expenses/{oid}").json()
    assert read["amount"] == 4250 and read["owner_tenant_id"] == "acme"
    assert not {"hands", "returned", "outside_groups", "held"} & set(read)
    # Globex's people see that one alone, and nobody else at Globex sees even that.
    _make(who["ann"], title="Taxi")
    assert _ids(who["auditor"]) == [oid]
    assert _ids(who["person"]("gil", tenant="globex", org="org-2")) == []
    # Shared with Accounting too, neither group is told of the other.
    _act(who["ann"], oid, "share", INTO_ACCOUNTING), _act(who["manager"], oid, "approve", INTO_ACCOUNTING)
    for reader, group in ((who["auditor"], AUDITORS), (who["clerk"], ACCOUNTING)):
        [only] = reader.get(f"/shared/expenses/{oid}").json()["status"]["groups"]
        assert only["group_id"] == group
    assert len(who["ann"].get(f"/shared/expenses/{oid}").json()["status"]["groups"]) == 2


def test_where_an_expense_cannot_go(who, opened, monkeypatch):
    oid = _make(who["ann"])
    share = lambda group: _act(who["ann"], oid, "share", {"group": "tenant-groups", "to_group": group})  # noqa: E731
    assert _reason(share("globex:board")) == (409, "group_not_open")
    # Porth says what a group is for, hers or not: she isn't in it, so her session doesn't.
    opened["initech:sales"] = _group("initech:sales", "Sales", "Initech", "sample-app:glossary")
    opened["acme:shops"] = _group("acme:shops", "Shops", repository_id="sample-app:glossary")
    opened["acme:old"] = _group("acme:old", "Made before groups had a feature", repository_id=None)
    for for_terms in ("initech:sales", "acme:shops", "acme:old"):
        assert _reason(share(for_terms)) == (409, "group_of_another_repository"), for_terms
    # One deleted while she had the page open, or never there.
    assert _reason(share("acme:gone")) == (409, "no_such_group")
    for not_a_group_to_share_into in ("acme:tenant", MANAGEMENT, PARTNERS,
                                      "platform:app:sample-app:glossary-everyone"):
        assert share(not_a_group_to_share_into).status_code == 409, not_a_group_to_share_into
    for step in ("tenant", "organisation", "everyone"):
        assert _act(who["ann"], oid, "share", {"group": step}).status_code in (403, 409)
    share(AUDITORS)
    assert _reason(share(AUDITORS)) == (409, "already_shared")

    def unreachable(*_, **__):
        raise app_groups.AppGroupsError("unavailable", "no answer")

    monkeypatch.setattr(app_groups, "receiving_group", unreachable)
    other = _make(who["ann"], title="Taxi")
    for into in (INTO_AUDITORS, INTO_ACCOUNTING):
        assert _reason(_act(who["ann"], other, "share", into)) == (503, "porth_unavailable")


def test_a_term_is_proposed_without_asking_porth(apis, opened):  # noqa: F811
    """Whoever proposes one is in the group, so the session says what it is for; and it goes to
    no other tenant's."""
    writer = apis("acme", "ann", sharing=True, groups=("acme:shops",), group_for={"acme:shops": "glossary"},
                  perms=("glossary.write",))
    made = writer.post("/shared/glossary", json={"title": "Accrual", "body": "x"})
    assert made.status_code == 201, made.text
    at = f"/shared/glossary/{made.json()['object_id']}/share"
    assert _reason(writer.post(at, json=INTO_AUDITORS)) == (409, "group_outside_tenant")
    shared = writer.post(at, json={"group": "tenant-groups", "to_group": "acme:shops"})
    assert shared.status_code == 200, shared.text
    assert opened["asked"] == []


def test_an_edit_that_lands_while_it_is_being_shared_is_kept(who, opened, monkeypatch):
    """Sharing asks Porth between reading the expense and writing it."""
    oid, answer = _make(who["ann"]), app_groups.receiving_group

    def meanwhile(*args, **kw):
        assert who["ann"].put(f"/shared/expenses/{oid}", json={**LUNCH, "amount": 9999}).status_code == 200
        return answer(*args, **kw)

    monkeypatch.setattr(app_groups, "receiving_group", meanwhile)
    assert _reason(_act(who["ann"], oid, "share", INTO_ACCOUNTING)) == (409, "changed_meanwhile")
    now = who["ann"].get(f"/shared/expenses/{oid}").json()
    assert now["amount"] == 9999 and now["status"]["groups"] == []


def test_people_are_not_named_to_another_tenant(who):
    """Its readers and approvers see what the maker is called, never an address; the owner is
    not told who sent it back."""
    oid = _make(who["ann"])
    _act(who["ann"], oid, "share", INTO_AUDITORS)
    _act(who["partner"], oid, "decline", {**INTO_AUDITORS, "reason": "Too much"})
    back = who["ann"].get(f"/shared/expenses/{oid}")
    assert back.json()["status"]["sent_back"]["reason"] == "Too much" and "pat" not in back.text
    _act(who["ann"], oid, "share", INTO_AUDITORS), _act(who["partner"], oid, "approve", INTO_AUDITORS)
    who["ann"].put(f"/shared/expenses/{oid}", json={**LUNCH, "amount": 1})
    [edit] = who["partner"].get("/shared/expenses/desk").json()
    _act(who["partner"], oid, f"suggestions/{edit['suggestion']['id']}/reject", {"reason": "No"})
    mine = who["ann"].get(f"/shared/expenses/{oid}")
    assert mine.json()["returned"][0]["reason"] == "No" and "pat" not in mine.text
    for d, name in ((Named("", "ann.lee@acme.test"), "ann.lee"), (Named("Ann Lee", "a@b.c"), "Ann Lee"),
                    (Named("ann.lee@acme.test", ""), "ann.lee")):
        assert expenses._named(d) == name


def test_an_expense_has_one_owner_who_is_a_user(who, table):  # noqa: F811
    """Richard, 1 January 2027: "have an owner, which is the user, but not have to create a
    group for each owner". It is filed under her, and no group is named on it anywhere."""
    oid = _make(who["ann"])
    [row] = [i for i in table.scan()["Items"] if i["sk"] == sc.OBJECT]
    assert row["gpk"] == "ENV#e-test#TENANT#acme#USER#ann" and "owner_group" not in row
    store = sc.SharedContentStore(table, "e-test")
    item = store.get("expenses", "expense", oid)
    with pytest.raises(ValueError, match="one owner"):
        store.put("expenses", "expense", {**item, "owner_group": ACCOUNTING},
                  expect=int(item["access_number"]))


def test_what_somebody_shared_outlasts_them(who):
    """She has left. Accounting still reads what it has; nobody takes her place on the rest."""
    shared, kept = _make(who["ann"]), _make(who["ann"], title="Taxi")
    _act(who["ann"], shared, "share", INTO_ACCOUNTING), _act(who["manager"], shared, "approve", INTO_ACCOUNTING)
    admin = who["person"]("root", ACCOUNTING, perms=("expenses.write", "expenses.appoint.tenant"))
    assert _ids(admin) == [shared] and admin.get(f"/shared/expenses/{kept}").status_code == 404
    assert admin.put(f"/shared/expenses/{shared}", json=LUNCH).status_code == 403


def test_nobody_approves_their_own(who):
    """A manager's own expense waits for somebody else in Management."""
    boss = who["person"]("mia", into=[(ACCOUNTING, MANAGEMENT)])
    oid = _make(boss)
    _act(boss, oid, "share", INTO_ACCOUNTING)
    assert _reason(_act(boss, oid, "approve", INTO_ACCOUNTING)) == (403, "had_a_hand")
    assert _act(who["person"]("max", into=[(ACCOUNTING, MANAGEMENT)]), oid, "approve", INTO_ACCOUNTING).status_code == 200


@pytest.mark.parametrize("still_open", [True, False])
def test_a_deleted_groups_expenses_wait_for_the_group_that_takes_over(who, table, still_open):  # noqa: F811
    """Another tenant's go on to the successor only where that is open to them too."""
    oid, own = _make(who["ann"]), _make(who["person"]("gil", tenant="globex", org="org-2"))
    gil = who["person"]("gil", tenant="globex", org="org-2")
    _act(who["ann"], oid, "share", INTO_AUDITORS), _act(gil, own, "share", INTO_AUDITORS)
    _act(who["partner"], oid, "approve", INTO_AUDITORS), _act(who["partner"], own, "approve", INTO_AUDITORS)
    assert sorted(_ids(who["auditor"])) == sorted([oid, own])
    done = _deliver(table, "group.replaced", {
        "tenant_id": "globex", "group_id": AUDITORS, "actor": "admin", "action": "replaced",
        "data": {"successor_id": "globex:review", "successor_repository_id": REPOSITORY,
                 **({"successor_open_to_tenants": True} if still_open else {})}})
    assert (done["rows_moved"], done["rows_dropped"]) == ((2, 0) if still_open else (1, 1))
    store = sc.SharedContentStore(table, "e-test")
    waiting = {"globex:review": True}
    assert {g: s["pending"] for g, s in sc.shares_of(store.get("expenses", "expense", own)).items()} == waiting
    assert {g: s["pending"] for g, s in sc.shares_of(store.get("expenses", "expense", oid)).items()} == (
        waiting if still_open else {})
