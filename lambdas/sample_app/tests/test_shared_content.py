"""EMS's repository content on the group design: invoice templates and the glossary.

The store passes Porth's conformance pack (PORTH-778), and the two APIs behave end to end
on a stand-in table: a template owned by a group, shared with its tenant and then the
organisation, and taken up (PORTH-780); a glossary term written as a private addition and approved step
by step by approver groups, with held edits and taking back out (PORTH-779).

moto does not enforce IAM, so the tenant fence on the table and the by-group index is
proven on a real install, not here.
"""
from __future__ import annotations

import boto3
import pytest
from moto import mock_aws
from starlette.testclient import TestClient

from porth_common.auth.sharing_marker import SHARING_CONTEXT_KEY
from porth_common.models import group as groups_model
from porth_common.models.approver_group import approver_token, approves_entry
from porth_common.shared_content import conformance, layout
from porth_common.shared_content.moves import GroupShare

from sample_app import shared_content as sc

TABLE = "repository-test"

#: Each feature's whole-tenant group in acme.
ACME_TEMPLATES = "acme:tenant:sample-app:invoice-templates"
ACME_GLOSSARY = "acme:tenant:sample-app:glossary"


def _table():
    ddb = boto3.resource("dynamodb", region_name="us-east-1")
    names = ("pk", "sk", "gpk", "gsk", "apk", "ask", "ppk", "psk", "tpk", "tsk")
    index = lambda name, h, r, projection="ALL": {  # noqa: E731
        "IndexName": name, "Projection": {"ProjectionType": projection},
        "KeySchema": [{"AttributeName": h, "KeyType": "HASH"}, {"AttributeName": r, "KeyType": "RANGE"}]}
    return ddb.create_table(
        TableName=TABLE, BillingMode="PAY_PER_REQUEST",
        AttributeDefinitions=[{"AttributeName": n, "AttributeType": "S"} for n in names],
        KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
        GlobalSecondaryIndexes=[index(sc.GROUP_INDEX, "gpk", "gsk"),
                                index(sc.AUDIENCE_INDEX, "apk", "ask"),
                                index(sc.PENDING_INDEX, "ppk", "psk"),
                                index(sc.TENANT_INDEX, "tpk", "tsk", "KEYS_ONLY")],
    )


@pytest.fixture
def table():
    with mock_aws():
        yield _table()


# ---- the conformance pack ---------------------------------------------------------------


class Target:
    """The pack's repository on EMS's store. Object ids are EMS's (owner-prefixed), so
    the pack's plain ids are mapped onto them."""

    def __init__(self, table):
        self.store = _Mapped(sc.SharedContentStore(table, "e-test"))
        self.table = table

    def reset(self):
        for item in self.table.scan()["Items"]:
            self.table.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
        self.store.ids.clear()

    def _real(self, object_id, owner):
        return self.store.ids.setdefault(object_id, f"{owner or sc.ROOT}:{object_id}")

    def put(self, repository, object_type, object_id, *, owner_tenant_id, owner_organization_id,
            owner_group, access_number, owner_user_id=None):
        real = self._real(object_id, owner_tenant_id)
        if layout.read(access_number, layout.VERSION.name) != layout.LAYOUT_VERSION:
            # A row an older layout left behind. The store never writes one, so it is
            # planted as it would be found, for the pack to prove it is refused on read.
            self.table.put_item(Item={
                "pk": self.store.inner.partition(repository, object_type, real), "sk": sc.OBJECT,
                "object_id": real, "owner_tenant_id": owner_tenant_id,
                "owner_group": owner_group, "access_number": access_number})
            return
        before = self.store.inner.get(repository, object_type, real)
        self.store.inner.put(repository, object_type, {
            "object_id": real, "owner_tenant_id": owner_tenant_id,
            "owner_organization_id": owner_organization_id, "owner_group": owner_group,
            "owner_user_id": owner_user_id,
            "access_number": access_number, "group_shares": sc.shares_of(before or {}),
            "updated_at": (before or {}).get("updated_at")},
            expect=None if before is None else int(before["access_number"]))

    def put_group_row(self, repository, object_type, object_id, group_id, rights, pending=False):
        _share_with(self.store.inner, repository, object_type, self.store.ids[object_id],
                    GroupShare(group_id, rights, pending))


def _share_with(store, repository, object_type, object_id, share):
    item = store.get(repository, object_type, object_id)
    return store.put(repository, object_type, item, expect=int(item["access_number"]), share=share)


class _Mapped:
    def __init__(self, inner):
        self.inner, self.ids = inner, {}

    def facts(self, repository, object_type, object_id):
        real = self.ids.get(object_id)
        return self.inner.facts(repository, object_type, real) if real else None


@pytest.mark.parametrize("case", conformance.CASES, ids=lambda c: c.name)
def test_ems_store_passes_porths_conformance_pack(case, table, monkeypatch):
    # The pack brings its own repositories, declared beside EMS's.
    packs = {r.key: r for r in (conformance.REPOSITORY, conformance.TERMS)}
    monkeypatch.setattr(sc, "repositories", lambda: packs)
    case.run(Target(table))


def test_an_object_and_its_group_shares_come_back_from_one_read(table):
    store = sc.SharedContentStore(table, "e-test")
    oid = "acme:t1"
    store.put("glossary", "term", {"object_id": oid, "owner_tenant_id": "acme",
                                   "owner_organization_id": "org-1", "owner_group": "acme:finance",
                                   "access_number": layout.build(object_access=layout.ALL_FLAGS)},
              expect=None)
    _share_with(store, "glossary", "term", oid, GroupShare("acme:legal", layout.flags("view")))
    _share_with(store, "glossary", "term", oid, GroupShare("acme:audit", layout.flags("view"), pending=True))
    queries = []
    real = table.query
    table.query = lambda **kw: queries.append(kw) or real(**kw)
    facts = store.facts("glossary", "term", oid)
    assert queries == []  # one GetItem
    assert facts.owner_group == "acme:finance"
    assert facts.group_rows == {"acme:legal": layout.flags("view")}
    assert facts.pending_rows == frozenset({"acme:audit"})
    # Everything a group owns, and what waits on a desk, from an index, not a scan.
    assert [i["object_id"] for i in store.owned_by("glossary", "term", "acme", "acme:finance")] == [oid]
    assert [r["sk"] for r in store.waiting("glossary", "term", "tenant-groups", "acme:audit")] == ["GROUP#acme:audit"]
    assert store.waiting("glossary", "term", "tenant-groups", "acme:legal") == []
    assert store.shared_with_group("glossary", "term", "acme", "acme:legal") == [oid]
    assert {q["IndexName"] for q in queries} == {sc.GROUP_INDEX, sc.PENDING_INDEX}
    # No longer shared, it is found from neither group, and its row is gone with the share.
    for group in ("acme:legal", "acme:audit"):
        item = store.get("glossary", "term", oid)
        store.put("glossary", "term", item, expect=int(item["access_number"]), unshare=group)
    assert store.shared_with_group("glossary", "term", "acme", "acme:legal") == []
    assert store.waiting("glossary", "term", "tenant-groups", "acme:audit") == []
    assert [r["sk"] for r in table.scan()["Items"]] == [sc.OBJECT]


def test_a_write_decided_on_an_old_number_is_refused(table):
    store = sc.SharedContentStore(table, "e-test")
    number = layout.build(object_access=layout.ALL_FLAGS)
    item = {"object_id": "acme:t1", "owner_tenant_id": "acme", "owner_group": "acme:tenant",
            "access_number": number}
    first = store.put("glossary", "term", item, expect=None)
    with pytest.raises(sc.Changed):
        store.put("glossary", "term", item, expect=None)  # already there
    moved = layout.write(number, layout.PENDING.name, layout.wide("tenant"))
    store.put("glossary", "term", {**first, "access_number": moved}, expect=number)
    with pytest.raises(sc.Changed):
        store.put("glossary", "term", first, expect=number)  # someone moved it first
    # So is one decided on the groups it was shared with then, and it writes nothing.
    read = store.get("glossary", "term", "acme:t1")
    share = GroupShare("acme:legal", layout.flags("view"))
    store.put("glossary", "term", read, expect=moved, share=share)
    for late in ({}, {"share": GroupShare("acme:audit", layout.flags("view"))}, {"unshare": "acme:legal"}):
        with pytest.raises(sc.Changed):
            store.put("glossary", "term", read, expect=moved, **late)
    assert sorted(sc.shares_of(store.get("glossary", "term", "acme:t1"))) == ["acme:legal"]


# ---- the two APIs, end to end ----------------------------------------------------------

TEMPLATES = {"templates.read", "templates.write", "templates.share", "templates.adopt"}
GLOSSARY = "sample-app:glossary"


def approves(step, scope, group):
    return approves_entry(approver_token(GLOSSARY, "term", step, scope), group)


def approves_templates(step, scope, group):
    return approves_entry(
        approver_token("sample-app:invoice-templates", "template", step, scope), group)


def ems_group(feature, step, org=""):
    """One of the groups EMS keeps for a feature (tenant_groups.py), as a session names it."""
    return groups_model.application(
        "platform", "sample-app", groups_model.step_key(f"{feature}-{step}", org))


def _kept(org, features=("templates", "glossary")):
    """The groups EMS puts a tenant of *org* in, so everyone in it."""
    return tuple(group for f in features for group in (
        ems_group(f, "everyone"), *((ems_group(f, "organisation", org),) if org else ())))


def _event(tenant, user, org="org-1", sharing=False, perms=(), groups=(), default="",
           approving=(), operator=False, owns_roots=(), kept=None, defaults=None, group_for=None):
    """*defaults*: the user's default group by feature; *group_for*: the feature of each of
    their groups that is for one."""
    groups = (*groups, *(_kept(org) if kept is None else kept))
    entry = lambda feature, g: groups_model.repository_entry(f"sample-app:{feature}", g)  # noqa: E731
    ctx = {"tenant_id": tenant, "environment": "e-test", "user_id": user, "porth_user_id": user,
           "organization_id": org or "", "permissions": ",".join(sorted(perms)),
           "groups": ",".join(groups), "default_group": default or f"{tenant}:tenant",
           "default_groups": ",".join(entry(f, g) for f, g in (defaults or {}).items()),
           "group_repositories": ",".join(entry(f, g) for g, f in (group_for or {}).items()),
           "approves": ",".join(approving), "owns_roots": ",".join(owns_roots),
           "route_kind": "session",
           "surface": "sample-app:admin", "hatch": "identity-provider:auth0"}
    if sharing:
        ctx[SHARING_CONTEXT_KEY] = "1"
    if operator:
        ctx["platform_operator"] = "true"
    return ctx


@pytest.fixture
def apis(table, monkeypatch):
    """The owner app and the sharing app, each called as one tenant's user."""
    from sample_app.handler import app as owner_app
    from sample_app.sharing.app import app as sharing_app

    monkeypatch.setattr(sc, "store_for", lambda d: sc.SharedContentStore(table, d.environment))

    def client(app, ctx):
        def inject(scope_app):
            async def asgi(scope, receive, send):
                scope.setdefault("aws.event", {"requestContext": {"authorizer": {"lambda": ctx}}})
                await scope_app(scope, receive, send)
            return asgi
        return TestClient(inject(app), headers={"host": "localhost"})

    def as_(tenant, user, org="org-1", sharing=False, perms=(), **kw):
        return client(sharing_app if sharing else owner_app,
                      _event(tenant, user, org, sharing, perms, **kw))
    return as_


# ---- invoice templates (PORTH-780), approved at each step (PORTH-790) ---------------------


@pytest.fixture
def desks(apis):
    """acme and globex share org-1; initech is in org-2. acme's checkers approve templates
    proposed to the whole of acme, globex's reviewers those proposed to org-1, and initech's
    curators those proposed to everyone."""
    return {
        "tenant": apis("acme", "t1", sharing=True, groups=("acme:approver:checkers",),
                       approving=(approves_templates("tenant", "acme", "acme:approver:checkers"),)),
        "organisation": apis("globex", "o1", sharing=True, groups=("globex:reviewers",),
                             approving=(approves_templates("organisation", "org-1", "globex:reviewers"),)),
        "everyone": apis("initech", "e1", org="org-2", sharing=True, groups=("initech:curators",),
                         approving=(approves_templates("everyone", "*", "initech:curators"),)),
    }


def _template(owner, **body):
    return owner.post("/sample/templates", json={"name": "Standard", **body}).json()["object_id"]


def _share(owner, desks, tid, *steps):
    for step in steps:
        proposed = owner.post(f"/sample/templates/{tid}/share", json={"group": step})
        assert proposed.status_code == 200, proposed.text
        approved = desks[step].post(f"/shared/templates/{tid}/approve", json={"group": step})
        assert approved.status_code == 200, approved.text


def _waiting(client):
    return [(e["kind"], e["step"], e["template"]["name"])
            for e in client.get("/shared/templates/desk").json()["waiting"]]


def test_a_template_shared_with_the_organisation(apis, desks):
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme, payment_terms="30 days")
    _share(acme, desks, tid, "tenant")
    proposed = acme.post(f"/sample/templates/{tid}/share", json={"group": "organisation"}).json()
    assert proposed["status"]["waiting"] == ["organisation"] and proposed["shared"] == ["tenant"]

    # Proposed is not shared: readers have nothing until the approver group approves, and
    # the approver group reads it, on its desk and not in its list of shared templates.
    globex = apis("globex", "u2", sharing=True, perms=TEMPLATES)
    assert globex.get("/shared/templates").json() == []
    assert globex.get(f"/shared/templates/{tid}").status_code == 404
    assert _waiting(globex) == [] and _waiting(desks["everyone"]) == []
    assert _waiting(desks["organisation"]) == [("proposal", "organisation", "Standard")]
    assert desks["organisation"].get("/shared/templates").json() == []
    assert desks["organisation"].get(f"/shared/templates/{tid}").json()["name"] == "Standard"
    for who in (globex, desks["everyone"]):
        assert who.post(f"/shared/templates/{tid}/approve",
                        json={"group": "organisation"}).status_code in (403, 404)

    shared = desks["organisation"].post(f"/shared/templates/{tid}/approve",
                                        json={"group": "organisation"}).json()
    assert shared["shared"] == ["tenant", "organisation"] and shared["owner_group"] == ACME_TEMPLATES
    assert _waiting(desks["organisation"]) == []
    assert [t["object_id"] for t in globex.get("/shared/templates").json()] == [tid]
    read = globex.get(f"/shared/templates/{tid}").json()
    assert read["name"] == "Standard" and "hands" not in read and "returned" not in read
    assert apis("initech", "u3", org="org-2", sharing=True).get(f"/shared/templates/{tid}").status_code == 404

    # Copying needs the owner's say-so, and the reader's permission at the route.
    refused = globex.post(f"/shared/templates/{tid}/take-up")
    assert refused.status_code == 403 and refused.json()["detail"]["reason"] == "action_disabled_on_object"
    acme.put(f"/sample/templates/{tid}/take-up", json={"allowed": True})
    assert apis("globex", "u4", sharing=True).post(f"/shared/templates/{tid}/take-up").status_code == 403
    acme.put(f"/sample/templates/{tid}/conditions", json={"conditions": ["attribution"]})
    copy = globex.post(f"/shared/templates/{tid}/take-up").json()
    assert copy["owner_tenant_id"] == "globex" and copy["owner_group"] == "globex:tenant:sample-app:invoice-templates"
    assert copy["source"] == tid and copy["conditions"] == ["attribution"]
    mine = apis("globex", "u2", perms=TEMPLATES)
    assert [t["object_id"] for t in mine.get("/sample/templates").json()] == [copy["object_id"]]
    # The copy cannot be shared on.
    again = mine.post(f"/sample/templates/{copy['object_id']}/share", json={"group": "organisation"})
    assert again.status_code == 403 and again.json()["detail"]["reason"] == "action_disabled_on_object"

    track = acme.get(f"/sample/templates/{tid}/track").json()
    assert {r["act"] for r in track} >= {"share", "approve", "read-shared", "take-up"}

    acme.post(f"/sample/templates/{tid}/unshare", json={"group": "organisation"})
    assert globex.get(f"/shared/templates/{tid}").status_code == 404
    assert globex.get("/shared/templates").json() == []


def test_who_reads_a_shared_template_is_who_is_in_the_group_it_was_shared_into(apis, desks):
    """The groups are EMS's to fill (PORTH-789). Being in the organisation, or signed in,
    gives nothing by itself; being in the group does, listed and opened alike."""
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme)
    _share(acme, desks, tid, "tenant", "organisation")

    def reads(**who):
        reader = apis(who.pop("tenant", "globex"), "u2", sharing=True, **who)
        listed = [t["object_id"] for t in reader.get("/shared/templates").json()] == [tid]
        opened = reader.get(f"/shared/templates/{tid}").status_code == 200
        assert listed == opened
        return opened

    org, everyone = ems_group("templates", "organisation", "org-1"), ems_group("templates", "everyone")
    assert reads() and reads(kept=(org,))
    assert not reads(kept=()) and not reads(kept=(everyone,))
    # Another organisation's group, or another application's, is not this one.
    assert not reads(kept=(ems_group("templates", "organisation", "org-2"),))
    assert not reads(kept=(groups_model.application("platform", "other-app", "organisation.org-1"),))

    # Nor are the glossary's groups: each feature has its own.
    assert not reads(kept=_kept("org-1", features=("glossary",)))

    # Shared with everyone as well, it is found through either group.
    _share(acme, desks, tid, "everyone")
    assert not reads(kept=_kept("org-1", features=("glossary",)))
    assert reads(kept=(org,)) and reads(kept=(everyone,)) and not reads(kept=())
    assert reads(tenant="initech", org="org-2") and reads(tenant="solo", org=None)


def test_the_groups_ems_shares_into_approve_nothing(apis, desks):
    """Everybody is in them, so an entry naming one as an approver group counts for nothing."""
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme)
    _share(acme, desks, tid, "tenant")
    acme.post(f"/sample/templates/{tid}/share", json={"group": "organisation"})
    group = ems_group("templates", "organisation", "org-1")
    reader = apis("globex", "u2", sharing=True,
                  approving=(approves_templates("organisation", "org-1", group),))
    assert reader.get("/shared/templates/desk").json() == {"desks": [], "waiting": []}
    assert reader.post(f"/shared/templates/{tid}/approve",
                       json={"group": "organisation"}).status_code in (403, 404)


def test_a_template_sent_back_says_why_and_can_be_proposed_again(apis, desks):
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme)
    _share(acme, desks, tid, "tenant")
    acme.post(f"/sample/templates/{tid}/share", json={"group": "organisation"})
    back = desks["organisation"].post(f"/shared/templates/{tid}/decline",
                                      json={"group": "organisation", "reason": "no VAT number"})
    assert back.status_code == 200
    status = acme.get(f"/sample/templates/{tid}").json()["status"]
    assert status["waiting"] == [] and status["shared"] == ["tenant"]
    assert status["sent_back"]["reason"] == "no VAT number" and status["sent_back"]["by_tenant"] == "globex"
    # Out of the tenant too, nothing shares it: the correction is live, and it is proposed again.
    acme.post(f"/sample/templates/{tid}/unshare", json={"group": "tenant"})
    fixed = acme.put(f"/sample/templates/{tid}", json={"name": "With VAT"})
    assert fixed.status_code == 200 and fixed.json()["name"] == "With VAT"
    _share(acme, desks, tid, "tenant", "organisation", "everyone")
    assert [t["name"] for t in apis("initech", "u3", org="org-2", sharing=True)
            .get("/shared/templates").json()] == ["With VAT"]
    assert acme.get(f"/sample/templates/{tid}").json()["status"]["sent_back"] is None


def test_an_edit_to_a_shared_template_waits_for_the_widest_step(apis, desks):
    acme = apis("acme", "u1", perms=TEMPLATES)
    reader = apis("globex", "u2", sharing=True)
    tid = _template(acme, footer="Old")
    _share(acme, desks, tid, "tenant", "organisation")

    held = acme.put(f"/sample/templates/{tid}", json={"name": "Standard", "footer": "New"})
    assert held.status_code == 202 and held.json()["step"] == "organisation"
    assert reader.get(f"/shared/templates/{tid}").json()["footer"] == "Old"
    (mine,) = acme.get("/sample/templates").json()
    assert mine["footer"] == "Old" and [(h["footer"], h["mine"]) for h in mine["held"]] == [("New", True)]
    assert _waiting(desks["organisation"]) == [("change", "organisation", "Standard")]

    # Approved for everyone, the wider step decides what is held.
    _share(acme, desks, tid, "everyone")
    assert _waiting(desks["organisation"]) == []
    (entry,) = desks["everyone"].get("/shared/templates/desk").json()["waiting"]
    sid = entry["suggestion"]["id"]
    assert desks["organisation"].post(
        f"/shared/templates/{tid}/suggestions/{sid}/accept").status_code == 403
    accepted = desks["everyone"].post(f"/shared/templates/{tid}/suggestions/{sid}/accept")
    assert accepted.status_code == 200 and accepted.json()["footer"] == "New"
    assert reader.get(f"/shared/templates/{tid}").json()["footer"] == "New"

    # The next one is sent back with a reason, and nothing changes for readers.
    acme.put(f"/sample/templates/{tid}", json={"name": "Standard", "footer": "Worse"})
    (entry,) = desks["everyone"].get("/shared/templates/desk").json()["waiting"]
    desks["everyone"].post(f"/shared/templates/{tid}/suggestions/{entry['suggestion']['id']}/reject",
                           json={"reason": "wrong bank"})
    now = acme.get(f"/sample/templates/{tid}").json()
    assert now["footer"] == "New" and now["held"] == []
    assert [(r["footer"], r["reason"]) for r in now["returned"]] == [("Worse", "wrong bank")]
    # A logo upload is live at once, so there is none while edits are held.
    logo = acme.get(f"/sample/templates/{tid}/logo-upload")
    assert logo.status_code == 409 and logo.json()["detail"]["reason"] == "edits_are_held"


def test_what_is_held_goes_back_when_the_template_is_no_longer_shared(apis, desks):
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme)
    _share(acme, desks, tid, "tenant", "organisation")
    acme.put(f"/sample/templates/{tid}", json={"name": "Later"})
    # Out of the organisation, the whole tenant's approver group has it to decide.
    acme.post(f"/sample/templates/{tid}/unshare", json={"group": "organisation"})
    assert _waiting(desks["tenant"]) == [("change", "tenant", "Standard")]
    acme.post(f"/sample/templates/{tid}/unshare", json={"group": "tenant"})
    now = acme.get(f"/sample/templates/{tid}").json()
    assert now["name"] == "Standard" and now["held"] == []
    assert [r["name"] for r in now["returned"]] == ["Later"]
    assert _waiting(desks["organisation"]) == [] == _waiting(desks["tenant"])


def test_an_approver_group_takes_a_template_back_out(apis, desks):
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme)
    _share(acme, desks, tid, "tenant", "organisation", "everyone")
    out = desks["organisation"].post(f"/shared/templates/{tid}/take-out",
                                     json={"group": "organisation", "reason": "out of date"})
    # Everywhere else it is was another approver's decision, and stays.
    assert out.status_code == 200 and out.json()["shared"] == ["tenant", "everyone"]
    status = acme.get(f"/sample/templates/{tid}").json()["status"]
    assert status["taken_out"]["step"] == "organisation" and status["taken_out"]["reason"] == "out of date"
    reader = apis("initech", "u3", org="org-2", sharing=True)
    assert [t["object_id"] for t in reader.get("/shared/templates").json()] == [tid]
    desks["everyone"].post(f"/shared/templates/{tid}/take-out", json={"group": "everyone"})
    assert reader.get("/shared/templates").json() == []


def test_nobody_decides_a_template_they_had_a_hand_in(apis, desks):
    """The approver group of the whole tenant's step has the same people in it as write the
    templates: whoever created, proposed or edited one still does not decide it, and a member
    who did none of that does."""
    reviewers = "acme:approver:reviewers"
    approving = (approves_templates("tenant", "acme", reviewers),)

    def person(user, sharing=False):
        return apis("acme", user, sharing=sharing, perms=TEMPLATES, groups=(reviewers,), approving=approving)

    tid = _template(person("creator"))
    person("editor").put(f"/sample/templates/{tid}", json={"name": "Standard", "footer": "x"})
    person("licensor").put(f"/sample/templates/{tid}/conditions", json={"conditions": ["attribution"]})
    person("proposer").post(f"/sample/templates/{tid}/share", json={"group": "tenant"})
    for user in ("creator", "editor", "licensor", "proposer"):
        refused = person(user, sharing=True).post(f"/shared/templates/{tid}/approve",
                                                  json={"group": "tenant"})
        assert refused.status_code == 403 and refused.json()["detail"]["reason"] == sc.HAD_A_HAND, user
        assert _waiting(person(user, sharing=True)) == []
    assert person("colleague", sharing=True).post(
        f"/shared/templates/{tid}/approve", json={"group": "tenant"}).status_code == 200
    # Nor does whoever made a held edit accept it.
    sid = person("editor").put(f"/sample/templates/{tid}", json={"name": "Again"}).json()["suggestion"]["id"]
    own = person("editor", sharing=True).post(f"/shared/templates/{tid}/suggestions/{sid}/accept")
    assert own.status_code == 403 and own.json()["detail"]["reason"] == sc.HAD_A_HAND
    assert person("creator", sharing=True).post(
        f"/shared/templates/{tid}/suggestions/{sid}/accept").json()["name"] == "Again"


def test_a_template_shared_before_approval_was_needed_stays_shared(apis, desks, table):
    """Its readers keep it; its next edit is held like any other. Nor does it go back for the
    whole tenant's step, which came later (PORTH-789): it goes on to everyone."""
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme)
    store = sc.SharedContentStore(table, "e-test")
    item = store.get("invoice-templates", "template", tid)
    was = int(item["access_number"])
    store.put("invoice-templates", "template", {
        **{k: v for k, v in item.items() if k != "hands"},
        "access_number": layout.write(was, layout.SHARING.name, layout.wide("organisation"))}, expect=was)
    reader = apis("globex", "u2", sharing=True)
    assert [t["object_id"] for t in reader.get("/shared/templates").json()] == [tid]
    assert acme.put(f"/sample/templates/{tid}", json={"name": "New"}).status_code == 202
    assert _waiting(desks["organisation"]) == [("change", "organisation", "Standard")]
    _share(acme, desks, tid, "everyone")


def test_a_template_belongs_to_the_whole_tenant_unless_its_writer_has_a_default_group(apis):
    creator = apis("acme", "u1", perms=TEMPLATES)
    tid = creator.post("/sample/templates", json={"name": "Standard"}).json()["object_id"]
    # Another user of the tenant, with the edit permission, edits it: the creator's
    # leaving changes nothing.
    colleague = apis("acme", "u2", perms=TEMPLATES)
    assert colleague.put(f"/sample/templates/{tid}", json={"name": "Renamed"}).json()["name"] == "Renamed"
    # Without it they are refused at the route, with the permission named, and still view.
    viewer = apis("acme", "u3", perms={"templates.read"})
    refused = viewer.put(f"/sample/templates/{tid}", json={"name": "No"})
    assert refused.status_code == 403 and "templates.write" in refused.text
    assert viewer.get(f"/sample/templates/{tid}").json()["name"] == "Renamed"
    # Proposing takes no permission, only being in the group that owns it. Taking it back does.
    proposed = viewer.post(f"/sample/templates/{tid}/share", json={"group": "tenant"})
    assert proposed.status_code == 200 and proposed.json()["status"]["waiting"] == ["tenant"]
    withdrawn = viewer.post(f"/sample/templates/{tid}/unshare", json={"group": "tenant"})
    assert withdrawn.status_code == 403 and "templates.share" in withdrawn.text
    # Another tenant's user never reaches it on the owner routes.
    assert apis("globex", "u9", perms=TEMPLATES).get(f"/sample/templates/{tid}").status_code == 404


def _designer(apis, user, **more):
    """Somebody in acme's templates group, who writes for it, and in its glossary group."""
    return apis("acme", user, perms=TEMPLATES | {"glossary.write"},
                groups=("acme:designers", "acme:writers"),
                defaults={"invoice-templates": "acme:designers", "glossary": "acme:writers"},
                group_for={"acme:designers": "invoice-templates", "acme:writers": "glossary"}, **more)


def test_a_groups_template_is_its_own_until_the_whole_tenant_approves_it(apis, desks):
    """PORTH-789: a template works like a glossary term, with a group of its tenant for owner."""
    designer, colleague = _designer(apis, "d1"), apis("acme", "u2", perms=TEMPLATES)
    reading = apis("acme", "u2", sharing=True, perms=TEMPLATES)
    tid = _template(designer, footer="Draft")
    assert designer.get(f"/sample/templates/{tid}").json()["owner_group"] == "acme:designers"
    assert _designer(apis, "d2").put(f"/sample/templates/{tid}",
                                     json={"name": "Standard", "footer": "Ready"}).status_code == 200
    # The rest of the tenant neither lists nor opens it, whatever their role allows.
    assert colleague.get("/sample/templates").json() == [] == reading.get("/shared/templates").json()
    assert colleague.get(f"/sample/templates/{tid}").status_code == 404
    assert colleague.post(f"/sample/templates/{tid}/share", json={"group": "tenant"}).status_code == 404

    designer.post(f"/sample/templates/{tid}/share", json={"group": "tenant"})
    assert _waiting(desks["tenant"]) == [("proposal", "tenant", "Standard")]
    assert reading.get("/shared/templates").json() == []
    assert desks["tenant"].post(f"/shared/templates/{tid}/approve", json={"group": "tenant"}).status_code == 200
    # Approved, the whole tenant reads it as readers do, and its owners as theirs.
    assert [t["object_id"] for t in reading.get("/shared/templates").json()] == [tid]
    assert _designer(apis, "d2", sharing=True).get("/shared/templates").json() == []
    assert "held" not in colleague.get(f"/sample/templates/{tid}").json()
    assert "held" in designer.get(f"/sample/templates/{tid}").json()
    assert colleague.put(f"/sample/templates/{tid}", json={"name": "No"}).status_code == 403
    # Whoever reads it may propose it to a group they are in, its owner or not.
    assert colleague.post(f"/sample/templates/{tid}/share", json={"group": "organisation"}).status_code == 200
    assert apis("globex", "u3", sharing=True).get("/shared/templates").json() == []
    # While it waits nothing about it changes (PORTH-722): not its text, its conditions or logo.
    for refused in (designer.put(f"/sample/templates/{tid}", json={"name": "Later"}),
                    designer.put(f"/sample/templates/{tid}/conditions", json={"conditions": ["attribution"]}),
                    designer.get(f"/sample/templates/{tid}/logo-upload")):
        assert refused.status_code == 409 and refused.json()["detail"]["reason"] == "waiting_for_approval"
    # Withdrawn, its next edit waits for the whole tenant's approver group.
    designer.post(f"/sample/templates/{tid}/unshare", json={"group": "organisation"})
    assert designer.put(f"/sample/templates/{tid}", json={"name": "Later"}).status_code == 202
    assert _waiting(desks["tenant"]) == [("change", "tenant", "Standard")]


def test_a_template_is_handed_to_a_group_for_templates(apis):
    designer = _designer(apis, "d1")
    assert designer.get("/sample/templates/me").json() == {
        "owner_groups": [ACME_TEMPLATES, "acme:designers"], "default_group": "acme:designers"}
    tid = _template(designer)

    def hand_to(group, who=designer):
        return who.put(f"/sample/templates/{tid}/owner", json={"group_id": group})

    for group, reason in (("acme:writers", "owner_group_of_another_repository"),
                          (ACME_GLOSSARY, "owner_group_outside_tenant"),
                          ("acme:approver:checkers", "owner_group_outside_tenant"),
                          ("globex:tenant", "owner_group_outside_tenant")):
        refused = hand_to(group)
        assert refused.status_code == 409 and refused.json()["detail"]["reason"] == reason, group
    assert hand_to("acme:tenant").json()["owner_group"] == ACME_TEMPLATES
    # It is the whole tenant's now, so anyone there with the permission hands it on.
    assert hand_to("acme:designers", apis("acme", "u2", perms={"templates.read"})).status_code == 403
    colleague = apis("acme", "u2", perms=TEMPLATES)
    assert [t["object_id"] for t in colleague.get("/sample/templates").json()] == [tid]
    assert hand_to("acme:designers", colleague).json()["owner_group"] == "acme:designers"
    assert colleague.get("/sample/templates").json() == []
    assert [r["act"] for r in designer.get(f"/sample/templates/{tid}/track").json()].count("change-owner") == 2


def test_a_copy_belongs_to_the_group_its_taker_writes_templates_for(apis, desks):
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = _template(acme)
    acme.put(f"/sample/templates/{tid}/take-up", json={"allowed": True})
    _share(acme, desks, tid, "tenant", "organisation")
    taker = apis("globex", "u2", sharing=True, perms=TEMPLATES, groups=("globex:design",),
                 defaults={"invoice-templates": "globex:design"})
    assert taker.post(f"/shared/templates/{tid}/take-up").json()["owner_group"] == "globex:design"


def test_each_feature_has_a_default_group_and_owner_groups_of_its_own(apis):
    me = _designer(apis, "d1", sharing=True)
    term = me.post("/shared/glossary", json={"title": "Accrual"}).json()
    assert term["owner_group"] == "acme:writers"
    said = me.get("/shared/glossary/me").json()
    assert (said["default_group"], said["owner_groups"]) == ("acme:writers", [ACME_GLOSSARY, "acme:writers"])
    refused = me.put(f"/shared/glossary/{term['object_id']}/owner", json={"group_id": "acme:designers"})
    assert refused.status_code == 409
    assert refused.json()["detail"]["reason"] == "owner_group_of_another_repository"


def test_a_group_from_before_groups_had_a_feature_owns_terms_alone(apis):
    """Only a term could belong to a group then, so none of its templates can turn up in a
    group an administrator has since made the glossary's."""
    old = {"groups": ("acme:old",), "default": "acme:old", "perms": TEMPLATES | {"glossary.write"}}
    me, reading = apis("acme", "u1", **old), apis("acme", "u1", sharing=True, **old)
    assert me.get("/sample/templates/me").json() == {
        "owner_groups": [ACME_TEMPLATES], "default_group": ACME_TEMPLATES}
    tid = _template(me)
    assert me.get(f"/sample/templates/{tid}").json()["owner_group"] == ACME_TEMPLATES
    refused = me.put(f"/sample/templates/{tid}/owner", json={"group_id": "acme:old"})
    assert refused.status_code == 409

    said = reading.get("/shared/glossary/me").json()
    assert (said["default_group"], said["owner_groups"]) == ("acme:old", [ACME_GLOSSARY, "acme:old"])
    assert reading.post("/shared/glossary", json={"title": "Accrual"}).json()["owner_group"] == "acme:old"
    # A default chosen for the glossary since then stands.
    since = apis("acme", "u1", sharing=True, perms=TEMPLATES, groups=("acme:old", "acme:writers"), default="acme:old",
                 defaults={"glossary": "acme:writers"}, group_for={"acme:writers": "glossary"})
    assert since.get("/shared/glossary/me").json()["default_group"] == "acme:writers"


def test_a_tenant_in_no_organisation_shares_with_everyone_directly(apis, desks):
    solo = apis("solo", "u1", org=None, perms=TEMPLATES)
    tid = solo.post("/sample/templates", json={"name": "Solo"}).json()["object_id"]
    refused = solo.post(f"/sample/templates/{tid}/share", json={"group": "organisation"})
    assert refused.status_code == 409 and refused.json()["detail"]["reason"] == "no_organisation"
    checker = apis("solo", "t1", org=None, sharing=True, groups=("solo:approver:checkers",),
                   approving=(approves_templates("tenant", "solo", "solo:approver:checkers"),))
    _share(solo, {**desks, "tenant": checker}, tid, "tenant", "everyone")
    assert [t["object_id"] for t in apis("initech", "u3", org="org-2", sharing=True)
            .get("/shared/templates").json()] == [tid]


def test_the_two_sides_refuse_each_others_requests():
    from porth_common.auth.sharing_marker import SharingContextRefused

    from sample_app.director import SampleAppDirector
    from sample_app.sharing.session import SharingDirector

    def event(ctx):
        return {"requestContext": {"authorizer": {"lambda": ctx}}}

    with pytest.raises(SharingContextRefused):
        SampleAppDirector(event(_event("acme", "u1", sharing=True)))
    with pytest.raises(SharingContextRefused):
        SharingDirector(event(_event("acme", "u1")))


# ---- the glossary (PORTH-779) ------------------------------------------------------------


@pytest.fixture
def people(apis):
    """acme and globex share org-1; initech is in org-2. u1 writes in acme's finance team
    (its default group). acme's approvers approve the tenant step for acme; globex's
    editors the organisation step for org-1; initech's curators the everyone step."""
    g = lambda *a, **k: apis(*a, sharing=True, **k)  # noqa: E731
    return {
        "writer": g("acme", "u1", perms={"glossary.write"}, groups=("acme:finance",),
                    default="acme:finance"),
        "teammate": g("acme", "u5", groups=("acme:finance",)),
        "colleague": g("acme", "u2"),
        "a1": g("acme", "a1", groups=("acme:approvers",),
                approving=(approves("tenant", "acme", "acme:approvers"),)),
        "o1": g("globex", "o1", groups=("globex:editors",),
                approving=(approves("organisation", "org-1", "globex:editors"),)),
        "globex": g("globex", "u3"),
        "e1": g("initech", "e1", org="org-2", groups=("initech:curators",),
                approving=(approves("everyone", "*", "initech:curators"),)),
        "initech": g("initech", "u4", org="org-2"),
    }


def _titles(client):
    return [t["title"] for t in client.get("/shared/glossary").json()]


def _desk(client):
    return [(e["kind"], e["step"], e["term"]["title"]) for e in client.get("/shared/glossary/desk").json()]


def _write(p, title="Remittance advice", body="A note"):
    return p["writer"].post("/shared/glossary", json={"title": title, "body": body}).json()["object_id"]


def test_a_term_travels_from_a_private_addition_to_every_tenant(people):
    p = people
    w = p["writer"]
    term = w.post("/shared/glossary", json={"title": "Remittance advice", "body": "A note"}).json()
    oid = term["object_id"]
    assert term["owner_group"] == "acme:finance" and term["status"]["waiting"] == []
    # A private addition: its owner group sees it; the rest of the tenant does not.
    assert [t["title"] for t in p["teammate"].get("/shared/glossary/mine").json()] == ["Remittance advice"]
    assert p["teammate"].put(f"/shared/glossary/{oid}", json={"title": "Remittance advice",
                                                               "body": "Edited"}).status_code == 200
    assert p["colleague"].get(f"/shared/glossary/{oid}").status_code == 404
    assert _desk(p["a1"]) == []
    # Proposed to the whole tenant: on the tenant approver group's desk, nobody else's.
    assert w.post(f"/shared/glossary/{oid}/share", json={"group": "tenant"}).json()["status"]["waiting"] == ["tenant"]
    assert _desk(p["a1"]) == [("proposal", "tenant", "Remittance advice")]
    assert _desk(p["o1"]) == [] and _titles(p["colleague"]) == []
    # Nobody proposes what they can't read.
    assert p["colleague"].post(f"/shared/glossary/{oid}/share", json={"group": "organisation"}).status_code == 404
    # Approved: every user of the tenant reads it, nobody outside.
    assert p["a1"].post(f"/shared/glossary/{oid}/approve", json={"group": "tenant"}).status_code == 200
    assert _titles(p["colleague"]) == ["Remittance advice"]
    assert _titles(p["globex"]) == [] and _titles(p["initech"]) == []
    # The organisation: globex's editors approve for org-1; initech's curators do not.
    assert w.post(f"/shared/glossary/{oid}/share", json={"group": "organisation"}).status_code == 200
    assert _desk(p["o1"]) == [("proposal", "organisation", "Remittance advice")]
    refused = p["e1"].post(f"/shared/glossary/{oid}/approve", json={"group": "organisation"})
    assert refused.status_code in (403, 404)
    assert p["o1"].post(f"/shared/glossary/{oid}/approve", json={"group": "organisation"}).status_code == 200
    # A reader in the second tenant sees it with no role for it in their own tenant.
    assert _titles(p["globex"]) == ["Remittance advice"] and _titles(p["initech"]) == []
    # Everyone.
    assert w.post(f"/shared/glossary/{oid}/share", json={"group": "everyone"}).status_code == 200
    assert _desk(p["e1"]) == [("proposal", "everyone", "Remittance advice")]
    # The last step's approval promotes it into the shared root (PORTH-770): a root term,
    # owned by the root's owner group through Porth's marker, shared with everyone.
    promoted = p["e1"].post(f"/shared/glossary/{oid}/approve", json={"group": "everyone"})
    assert promoted.status_code == 200, promoted.text
    root = promoted.json()
    assert root["object_id"].startswith("root:") and root["status"]["in_root"] is True
    assert _titles(p["initech"]) == ["Remittance advice"]
    assert _titles(p["colleague"]) == ["Remittance advice"]
    # The addition is closed; its identifier resolves to the root term through the track.
    final = w.get(f"/shared/glossary/{oid}").json()
    assert final["object_id"] == root["object_id"]
    assert final["owner_group"] == f"root:{GLOSSARY}"
    assert final.get("owner_tenant_id") is None
    assert final["status"]["shared"] == ["everyone"]
    assert final["status"]["edits_decided_at"] is None
    assert final["promoted_from"] == {"object_id": oid, "tenant_id": "acme", "group": "acme:finance"}
    assert w.get("/shared/glossary/mine").json() == []
    assert _desk(p["e1"]) == []


def _to_everyone(p, title="Remittance advice", body="A note"):
    oid = _write(p, title, body)
    for step, who in (("tenant", "a1"), ("organisation", "o1"), ("everyone", "e1")):
        p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": step})
        last = p[who].post(f"/shared/glossary/{oid}/approve", json={"group": step})
    return oid, last.json()


def test_a_term_a_reader_can_open_is_in_their_list(people, apis):
    """Shared with its tenant and then its organisation, it is filed under the wider of the
    two. A colleague reads it through their tenant, so they find it listed even while the
    organisation's group doesn't hold their tenant yet."""
    p = people
    oid = _write(p)
    for step, desk in (("tenant", "a1"), ("organisation", "o1")):
        assert p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": step}).status_code == 200
        assert p[desk].post(f"/shared/glossary/{oid}/approve", json={"group": step}).status_code == 200
    for tenant, reads in (("acme", True), ("globex", False)):
        reader = apis(tenant, "u9", sharing=True, kept=())
        assert (reader.get(f"/shared/glossary/{oid}").status_code == 200) is reads
        assert (_titles(reader) == ["Remittance advice"]) is reads


def test_a_root_term_is_looked_after_by_the_roots_owner_group(people, apis, table):
    """PORTH-770: on a root term the owner group's edits go live, readers' suggestions
    wait on the root's desk for it, and nothing is approved, declined or taken out."""
    p = people
    curator = apis("initech", "c1", org="org-2", sharing=True, groups=("initech:curators",),
                   owns_roots=(GLOSSARY,))
    oid = _write(p, "Dunning", "Old")
    for step, who in (("tenant", "a1"), ("organisation", "o1")):
        p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": step})
        p[who].post(f"/shared/glossary/{oid}/approve", json={"group": step})
    held = p["globex"].post(f"/shared/glossary/{oid}/suggestions", json={"title": "Dunning", "body": "Held"})
    assert held.status_code == 201
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "everyone"})
    rid = p["e1"].post(f"/shared/glossary/{oid}/approve", json={"group": "everyone"}).json()["object_id"]

    # The suggestion held before the promotion moved to the root's desk.
    assert _desk(curator) == [("change", "root", "Dunning")]
    assert _desk(p["e1"]) == [] and _desk(p["o1"]) == []
    assert curator.get("/shared/glossary/me").json()["owns_root"] is True
    # The root owner group's edit goes live.
    edited = curator.put(f"/shared/glossary/{rid}", json={"title": "Dunning", "body": "Curated"})
    assert edited.status_code == 200 and edited.json()["body"] == "Curated"
    assert [t["body"] for t in p["globex"].get("/shared/glossary").json()] == ["Curated"]
    # A reader's suggestion waits for it, and it decides.
    s = p["initech"].post(f"/shared/glossary/{rid}/suggestions", json={"title": "Dunning", "body": "Better"})
    assert s.status_code == 201
    assert [e[:2] for e in _desk(curator)] == [("change", "root")] * 2
    assert p["e1"].post(f"/shared/glossary/{rid}/suggestions/{s.json()['id']}/accept").status_code == 403
    accepted = curator.post(f"/shared/glossary/{rid}/suggestions/{s.json()['id']}/accept").json()
    assert accepted["body"] == "Better" and accepted["history"][-1]["body"] == "Curated"
    # The addition's owner group no longer edits it; the everyone step's approver group
    # has nothing to decide on it; the owner group is changed only in Porth.
    assert p["writer"].put(f"/shared/glossary/{rid}", json={"title": "x"}).status_code in (403, 404)
    out = p["e1"].post(f"/shared/glossary/{rid}/take-out", json={"group": "everyone"})
    assert out.status_code == 403 and out.json()["detail"]["reason"] == "nothing_to_decide"
    moved = curator.put(f"/shared/glossary/{rid}/owner", json={"group_id": "initech:tenant"})
    assert moved.status_code == 409 and moved.json()["detail"]["reason"] == "root_owner_set_in_porth"
    # The closed addition's id resolves from the row it left; only the owner group deletes.
    assert sc.SharedContentStore(table, "e-test").moved_to("glossary", "term", oid) == rid
    assert p["writer"].delete(f"/shared/glossary/{rid}").status_code in (403, 404)
    assert curator.delete(f"/shared/glossary/{rid}").status_code == 204
    assert _titles(p["globex"]) == []


def test_two_approvals_at_once_make_one_root_term(people, table):
    """The addition is closed on the number the approval was decided on, so a second
    approval decided on the same number reads changed_meanwhile."""
    from porth_common.shared_content import moves
    from sample_app.sharing import glossary as gl

    p = people
    oid = _write(p)
    for step, who in (("tenant", "a1"), ("organisation", "o1")):
        p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": step})
        p[who].post(f"/shared/glossary/{oid}/approve", json={"group": step})
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "everyone"})
    store = sc.SharedContentStore(table, "e-test")
    stale = store.get("glossary", "term", oid)
    assert p["e1"].post(f"/shared/glossary/{oid}/approve", json={"group": "everyone"}).status_code == 200
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as exc:
        gl.APPROVALS.write(store, {**stale, "access_number": moves.moved(int(stale["access_number"]))},
                           was=int(stale["access_number"]))
    assert exc.value.detail["reason"] == "changed_meanwhile"
    roots = [i for i in table.scan()["Items"] if i["sk"] == sc.OBJECT and i["pk"].startswith("ENV#e-test#ROOT#")]
    assert len(roots) == 1


def test_what_the_whole_tenant_owned_before_the_split_is_each_features(apis, table):
    """PORTH-789: a row that names the tenant's one whole-tenant group, as every row did, is
    found, changed and saved as its own feature's."""
    acme = apis("acme", "u1", perms=TEMPLATES)
    tid = acme.post("/sample/templates", json={"name": "Standard"}).json()["object_id"]
    loner = apis("acme", "u7", sharing=True, perms={"glossary.write"})
    oid = loner.post("/shared/glossary", json={"title": "Accrual"}).json()["object_id"]
    rows = [i for i in table.scan()["Items"] if i["sk"] == sc.OBJECT]
    assert {i["owner_group"] for i in rows} == {ACME_TEMPLATES, ACME_GLOSSARY}
    assert {i["gpk"] for i in rows} == {"ENV#e-test#TENANT#acme#OWNER#acme:tenant"}
    for row in rows:
        table.put_item(Item={**row, "owner_group": "acme:tenant"})

    assert [t["object_id"] for t in acme.get("/sample/templates").json()] == [tid]
    mine = loner.get("/shared/glossary/mine").json()
    assert [(t["object_id"], t["owner_group"]) for t in mine] == [(oid, ACME_GLOSSARY)]
    assert acme.put(f"/sample/templates/{tid}", json={"name": "Renamed"}).status_code == 200
    assert loner.put(f"/shared/glossary/{oid}", json={"title": "Accrual", "body": "x"}).status_code == 200
    assert {i["owner_group"] for i in table.scan()["Items"] if i["sk"] == sc.OBJECT} == {
        ACME_TEMPLATES, ACME_GLOSSARY}


def test_a_writer_in_no_group_writes_for_the_whole_tenant(apis):
    loner = apis("acme", "u7", sharing=True, perms={"glossary.write"})
    term = loner.post("/shared/glossary", json={"title": "Accrual"}).json()
    assert term["owner_group"] == ACME_GLOSSARY
    me = loner.get("/shared/glossary/me").json()
    assert me["default_group"] == ACME_GLOSSARY
    assert [g for g in me["groups"] if g.startswith("acme:")] == [ACME_GLOSSARY]
    # Another user of the tenant is in the whole-tenant group too, so edits it.
    other = apis("acme", "u8", sharing=True)
    assert other.put(f"/shared/glossary/{term['object_id']}", json={"title": "Accrual",
                                                                    "body": "x"}).status_code == 200
    # Writing needs the create permission, and nothing else in the glossary does.
    refused = other.post("/shared/glossary", json={"title": "No"})
    assert refused.status_code == 403 and refused.json()["detail"]["reason"] == "permission_denied"


def test_a_declined_term_keeps_its_reach(people):
    p = people
    oid = _write(p)
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "tenant"})
    p["a1"].post(f"/shared/glossary/{oid}/approve", json={"group": "tenant"})
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "organisation"})
    # Only the organisation's approver group declines there.
    assert p["a1"].post(f"/shared/glossary/{oid}/decline",
                        json={"group": "organisation", "reason": "no"}).status_code == 403
    sent = p["o1"].post(f"/shared/glossary/{oid}/decline",
                        json={"group": "organisation", "reason": "Say what it is for"}).json()
    assert sent["status"]["waiting"] == [] and sent["status"]["shared"] == ["tenant"]
    assert sent["status"]["sent_back"]["reason"] == "Say what it is for"
    assert _titles(p["colleague"]) == ["Remittance advice"] and _desk(p["o1"]) == []


def test_edits_after_approval_are_held_for_the_widest_step(people):
    p = people
    oid = _write(p, "Dunning", "Old")
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "tenant"})
    p["a1"].post(f"/shared/glossary/{oid}/approve", json={"group": "tenant"})
    # The owner group's own edit is held; readers keep the approved text.
    held = p["writer"].put(f"/shared/glossary/{oid}", json={"title": "Dunning", "body": "New"})
    assert held.status_code == 202 and held.json()["step"] == "tenant"
    assert [t["body"] for t in p["colleague"].get("/shared/glossary").json()] == ["Old"]
    # A reader suggests one too; both wait on the tenant approver group's desk.
    s = p["colleague"].post(f"/shared/glossary/{oid}/suggestions",
                            json={"title": "Dunning", "body": "Worse"}).json()
    assert _desk(p["a1"]) == [("change", "tenant", "Dunning"), ("change", "tenant", "Dunning")]
    mine = p["colleague"].get(f"/shared/glossary/{oid}").json()["my_suggestions"]
    assert [x["id"] for x in mine] == [s["id"]]
    # Proposed and approved for the organisation: the held edits move to its desk.
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "organisation"})
    p["o1"].post(f"/shared/glossary/{oid}/approve", json={"group": "organisation"})
    assert [e[:2] for e in _desk(p["o1"]) if e[0] == "change"] == [("change", "organisation")] * 2
    assert _desk(p["a1"]) == []
    refused = p["a1"].post(f"/shared/glossary/{oid}/suggestions/{s['id']}/accept")
    assert refused.status_code == 403 and refused.json()["detail"]["reason"] == "not_approver"
    rejected = p["o1"].post(f"/shared/glossary/{oid}/suggestions/{s['id']}/reject", json={"reason": "Too vague"})
    assert rejected.status_code == 200
    owners = held.json()["suggestion"]["id"]
    accepted = p["o1"].post(f"/shared/glossary/{oid}/suggestions/{owners}/accept").json()
    assert accepted["body"] == "New" and accepted["history"][-1]["body"] == "Old"
    seen = p["colleague"].get(f"/shared/glossary/{oid}").json()
    assert seen["my_suggestions"] == [] and seen["my_returned"][0]["reason"] == "Too vague"



def test_nobody_decides_a_term_they_had_a_hand_in(people, apis):
    """PORTH-786, EMS's own rule (Porth's check allows the group; EMS refuses the
    person): whoever created a term, proposed it or edited it since its last approval
    does not approve or decline it, and whoever made a held edit does not accept or
    reject it; another member of the approver group does."""
    p = people
    both = apis("acme", "a2", sharing=True, perms={"glossary.write"},
                groups=("acme:finance", "acme:approvers"), default="acme:finance",
                approving=(approves("tenant", "acme", "acme:approvers"),))

    def refused(response):
        return response.status_code == 403 and response.json()["detail"]["reason"] == "had_a_hand"

    # Created by a2, who also approves the tenant step: not theirs to decide.
    own = both.post("/shared/glossary", json={"title": "Accrual", "body": "A"}).json()["object_id"]
    both.post(f"/shared/glossary/{own}/share", json={"group": "tenant"})
    assert refused(both.post(f"/shared/glossary/{own}/approve", json={"group": "tenant"}))
    assert refused(both.post(f"/shared/glossary/{own}/decline", json={"group": "tenant", "reason": "x"}))
    assert _desk(both) == [] and _desk(p["a1"]) == [("proposal", "tenant", "Accrual")]

    # Written by u1, edited by a2 before it was proposed, proposed by u1: a2 edited it.
    edited = _write(p, "Dunning", "Old")
    both.put(f"/shared/glossary/{edited}", json={"title": "Dunning", "body": "Mine"})
    p["writer"].post(f"/shared/glossary/{edited}/share", json={"group": "tenant"})
    assert refused(both.post(f"/shared/glossary/{edited}/approve", json={"group": "tenant"}))

    # Written by u1 and proposed by a2: a2 proposed it.
    proposed = _write(p, "Remittance", "Note")
    both.post(f"/shared/glossary/{proposed}/share", json={"group": "tenant"})
    assert refused(both.post(f"/shared/glossary/{proposed}/approve", json={"group": "tenant"}))
    panel = both.get(f"/shared/glossary/{proposed}/permissions").json()
    assert panel["hands"] == ["acme/a2", "acme/u1"]
    approve = next(a for a in panel["you"]["actions"] if a["action"] == "approve" and a["step"] == "tenant")
    assert approve["reason"] == "had_a_hand"

    # Another member of the approver group decides; approval leaves only the creator.
    approved = p["a1"].post(f"/shared/glossary/{proposed}/approve", json={"group": "tenant"})
    assert approved.status_code == 200 and approved.json()["hands"] == ["acme/u1"]

    # A held edit: whoever made it does not accept it; another member does.
    held = both.put(f"/shared/glossary/{proposed}", json={"title": "Remittance", "body": "New"})
    assert held.status_code == 202
    sid = held.json()["suggestion"]["id"]
    assert [e[0] for e in _desk(both)] == []
    assert refused(both.post(f"/shared/glossary/{proposed}/suggestions/{sid}/accept"))
    assert refused(both.post(f"/shared/glossary/{proposed}/suggestions/{sid}/reject", json={"reason": "x"}))
    accepted = p["a1"].post(f"/shared/glossary/{proposed}/suggestions/{sid}/accept")
    assert accepted.status_code == 200 and accepted.json()["body"] == "New"
    assert accepted.json()["hands"] == ["acme/a2", "acme/u1"]  # the edit's author, not a1
    assert p["a1"].post(f"/shared/glossary/{proposed}/suggestions/nope/accept").status_code == 404

def test_an_approver_group_takes_a_term_back_out(people):
    p = people
    oid = _write(p)
    for step, who in (("tenant", "a1"), ("organisation", "o1")):
        p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": step})
        p[who].post(f"/shared/glossary/{oid}/approve", json={"group": step})
    # Each step's approver group takes it out of that step; the other's readers keep it.
    out = p["o1"].post(f"/shared/glossary/{oid}/take-out", json={"group": "organisation", "reason": "Wrong"}).json()
    assert out["status"]["shared"] == ["tenant"] and out["status"]["taken_out"]["reason"] == "Wrong"
    assert _titles(p["colleague"]) == ["Remittance advice"] and _titles(p["globex"]) == []
    p["a1"].post(f"/shared/glossary/{oid}/take-out", json={"group": "tenant"})
    assert _titles(p["colleague"]) == []
    # An approver group never edits or deletes.
    assert p["a1"].put(f"/shared/glossary/{oid}", json={"title": "x"}).status_code in (403, 404)


def test_the_owner_group_changes_and_deletes(people, apis):
    p = people
    oid = _write(p)
    # Only within the tenant.
    out = p["writer"].put(f"/shared/glossary/{oid}/owner", json={"group_id": "globex:editors"})
    assert out.status_code == 409 and out.json()["detail"]["reason"] == "owner_group_outside_tenant"
    moved = p["writer"].put(f"/shared/glossary/{oid}/owner", json={"group_id": "acme:legal"}).json()
    assert moved["owner_group"] == "acme:legal"
    # The whole tenant that may own a term is the glossary's, not the templates'.
    legal = apis("acme", "u6", sharing=True, groups=("acme:legal",))
    out = legal.put(f"/shared/glossary/{oid}/owner", json={"group_id": ACME_TEMPLATES})
    assert out.status_code == 409 and out.json()["detail"]["reason"] == "owner_group_outside_tenant"
    assert p["writer"].get(f"/shared/glossary/{oid}").status_code == 404  # finance no longer owns it
    legal = apis("acme", "u6", sharing=True, groups=("acme:legal",))
    assert [t["object_id"] for t in legal.get("/shared/glossary/mine").json()] == [oid]
    legal.post(f"/shared/glossary/{oid}/share", json={"group": "tenant"})
    assert legal.delete(f"/shared/glossary/{oid}").status_code == 409  # still waiting
    legal.post(f"/shared/glossary/{oid}/unshare", json={"group": "tenant"})
    assert legal.delete(f"/shared/glossary/{oid}").status_code == 204


def test_a_terms_permissions_name_the_deciding_group(people):
    p = people
    oid = _write(p)
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "tenant"})
    shown = p["writer"].get(f"/shared/glossary/{oid}/permissions").json()
    assert shown["owner_group"] == "acme:finance"
    assert [s["group"] for s in shown["steps"] if s["waiting"]] == ["tenant"]
    decided = {(a["action"], a["step"]): a for a in shown["you"]["actions"]}
    assert decided[("edit", None)]["allowed"] and decided[("edit", None)]["group"] == "acme:finance"
    assert decided[("approve", "tenant")]["reason"] == "not_approver"
    approver = p["a1"].get(f"/shared/glossary/{oid}/permissions").json()
    decided = {(a["action"], a["step"]): a for a in approver["you"]["actions"]}
    assert decided[("approve", "tenant")]["allowed"] and decided[("approve", "tenant")]["group"] == "acme:approvers"
    assert not decided[("edit", None)]["allowed"]
    # Approved for the organisation, a reader sees which of EMS's groups reaches it.
    p["a1"].post(f"/shared/glossary/{oid}/approve", json={"group": "tenant"})
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "organisation"})
    p["o1"].post(f"/shared/glossary/{oid}/approve", json={"group": "organisation"})
    reader = p["globex"].get(f"/shared/glossary/{oid}/permissions").json()
    assert reader["you"]["reach"] == [{"group": ems_group("glossary", "organisation", "org-1"),
                                       "rights": ["view", "suggest"]}]
    me = p["a1"].get("/shared/glossary/me").json()
    assert [(d["tributary"], d["scope"], d["group"]) for d in me["desks"]] == [("tenant", "acme", "acme:approvers")]
    assert me["may_write"] is False


def test_every_204_route_answers_with_an_empty_response():
    """FastAPI 0.111, which the Lambda pins, refuses at import a 204 route with a
    response model, and `-> None` under `from __future__ import annotations` is one
    (NoneType). Newer FastAPI allows it, so the tests passed locally while the Lambda
    could not start (PORTH-722, deploy run 183). A 204 route names response_model=None
    and response_class=Response; the class is visible on every FastAPI version."""
    from fastapi.routing import APIRoute
    from starlette.responses import Response

    from sample_app import handler
    from sample_app.sharing import app as sharing

    routes = [*handler.app.routes, *sharing.app.routes]
    no_content = [r for r in routes if isinstance(r, APIRoute) and r.status_code == 204]
    assert len(no_content) >= 2, "the deletes no longer answer 204; update this test"
    wrong = [r.path for r in no_content if r.response_model or r.response_class is not Response]
    assert not wrong, f"204 routes without response_model=None, response_class=Response: {wrong}"


# ---- groups an administrator made to share into, each with its own approver (PORTH-789) ------
#
# Richard, 30 December 2026: "I create a group to share items into, and then the approver is
# the people in the approve group. The group is the people who approve the sharing into that
# group of those objects."

INTO_SHOPS, INTO_AUDIT = ({"group": "tenant-groups", "to_group": f"acme:{g}"} for g in ("shops", "audit"))


SHARED_INTO = ("acme:shops", "acme:audit", "platform:partners")
#: The two of acme's, for somebody who proposes to both.
BOTH = SHARED_INTO[:2]


class Feature:
    """One feature, called the same way whichever API and permissions it has."""

    def __init__(self, apis, name):
        self.apis, self.name, self.is_terms = apis, name, name == "glossary"
        self.own, self.shared = (("/shared/glossary",) * 2 if self.is_terms
                                 else ("/sample/templates", "/shared/templates"))
        self.noun = "term" if self.is_terms else "template"
        self.repository, self.type = f"sample-app:{name}", self.noun

    def person(self, user, *groups, tenant="acme", org="org-1", into=(), **kw):
        """Somebody in *groups*. *into*: (created group, their approver group for it)."""
        approving = tuple(approves_entry(approver_token(self.repository, self.type, "tenant-groups", into_), g)
                          for into_, g in into)
        groups = (*groups, *(g for _, g in into))
        kw["group_for"] = {**{g: self.name for g in SHARED_INTO if g in groups}, **kw.get("group_for", {})}
        make = lambda sharing: self.apis(  # noqa: E731
            tenant, user, org=org, sharing=sharing, groups=groups, approving=approving,
            perms=TEMPLATES | {"glossary.write"}, **kw)
        return make(self.is_terms), make(True)  # as an owner, and as everybody else

    def write(self, who, text="First"):
        body = {"title": "Accrual", "body": text} if self.is_terms else {"name": "Accrual", "header": text}
        made = who[0].post(self.own, json=body)
        assert made.status_code == 201, made.text
        return made.json()["object_id"]

    def edit(self, who, oid, text):
        body = {"title": "Accrual", "body": text} if self.is_terms else {"name": "Accrual", "header": text}
        return who[0].put(f"{self.own}/{oid}", json=body)

    def owner_act(self, who, oid, act, body):
        return who[0].post(f"{self.own}/{oid}/{act}", json=body)

    def act(self, who, oid, act, body=None):
        return who[1].post(f"{self.shared}/{oid}/{act}", json=body or {})

    def text(self, who, oid):
        read = who[1].get(f"{self.shared}/{oid}")
        return read.json()["body" if self.is_terms else "header"] if read.status_code == 200 else read.status_code

    def listed(self, who):
        return [i["object_id"] for i in who[1].get(self.shared).json()]

    def proposed_at(self, who, oid):
        """What the desk says an approver is reading there."""
        [at] = [e["proposed_at"] for e in self.on_desk(who)
                if e["kind"] == "proposal" and e[self.noun]["object_id"] == oid]
        return at

    def accept_waits(self, who):
        return [e["waits"] for e in self.on_desk(who) if e["kind"] == "change"]

    def on_desk(self, who):
        found = who[1].get(f"{self.shared}/desk").json()
        return found if self.is_terms else found["waiting"]

    def desk(self, who):
        return [(e["kind"], e["scope"], e.get("suggestion", {}).get("id")) for e in self.on_desk(who)]


@pytest.fixture(params=["glossary", "invoice-templates"])
def feature(apis, request):
    return Feature(apis, request.param)


def test_an_item_is_shared_into_a_created_group_once_its_own_approver_says_so(feature):
    f = feature
    owner = f.person("u1", *BOTH)
    shopkeeper, auditor, colleague = f.person("u2", "acme:shops"), f.person("u3", "acme:audit"), f.person("u4")
    for_shops = f.person("a1", into=[("acme:shops", "acme:approver:sales")])
    for_audit = f.person("a2", into=[("acme:audit", "acme:approver:legal")])
    everyone = (shopkeeper, auditor, colleague, for_shops, for_audit)
    oid = f.write(owner)

    shown = f.owner_act(owner, oid, "share", INTO_SHOPS)
    assert shown.status_code == 200, shown.text
    assert shown.json()["status"]["groups"] == [{"group_id": "acme:shops", "waiting": True}]
    # It waits for the people who approve what comes into that group, and for nobody else.
    assert [f.desk(w) for w in everyone] == [[], [], [], [("proposal", "acme:shops", None)], []]
    assert f.act(for_audit, oid, "approve", INTO_SHOPS).status_code in (403, 404)
    assert f.act(shopkeeper, oid, "approve", INTO_SHOPS).status_code in (403, 404)

    approved = f.act(for_shops, oid, "approve", INTO_SHOPS)
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"]["groups"] == [{"group_id": "acme:shops", "waiting": False}]
    assert f.desk(for_shops) == []
    # Another group is another decision, by its own approver.
    assert f.owner_act(owner, oid, "share", INTO_AUDIT).status_code == 200
    assert f.desk(for_shops) == [] and f.desk(for_audit) == [("proposal", "acme:audit", None)]
    back = f.act(for_audit, oid, "decline", {**INTO_AUDIT, "reason": "not for audit"})
    assert back.status_code == 200, back.text
    status = back.json()["status"]
    assert status["groups"] == [{"group_id": "acme:shops", "waiting": False}]
    assert (status["sent_back"]["to_group"], status["sent_back"]["reason"]) == ("acme:audit", "not for audit")

    # Only the approver of the group it is in may take it out.
    refused = f.act(for_audit, oid, "take-out", {**INTO_SHOPS, "reason": "x"})
    assert refused.status_code in (403, 404)
    out = f.act(for_shops, oid, "take-out", {**INTO_SHOPS, "reason": "old"})
    assert out.status_code == 200 and out.json()["status"]["groups"] == []
    assert out.json()["status"]["taken_out"]["to_group"] == "acme:shops"


def test_the_people_in_the_group_have_it_and_nobody_else(feature):
    """The owner here is a group, so the item is private to it until it is shared."""
    f = feature
    mine = {"defaults": {f.name: "acme:makers"}, "group_for": {"acme:makers": f.name}}
    owner = f.person("u1", "acme:makers", "acme:shops", **mine)
    shopkeeper, colleague = f.person("u2", "acme:shops"), f.person("u4")
    for_shops = f.person("a1", into=[("acme:shops", "acme:approver:sales")])
    oid = f.write(owner)
    f.owner_act(owner, oid, "share", INTO_SHOPS)
    assert [f.listed(w) for w in (shopkeeper, colleague)] == [[], []]
    assert f.text(shopkeeper, oid) == 404  # waiting is not shared
    assert f.text(for_shops, oid) == "First"  # its approver reads what they decide

    assert f.act(for_shops, oid, "approve", INTO_SHOPS).status_code == 200
    assert f.listed(shopkeeper) == [oid] and f.text(shopkeeper, oid) == "First"
    assert f.listed(colleague) == [] and f.text(colleague, oid) == 404

    # The whole tenant is another step with another approver, and says nothing of who else has it.
    whole = approves_entry(approver_token(f.repository, f.type, "tenant", "acme"), "acme:approver:all")
    for_all = f.apis("acme", "a9", sharing=True, groups=("acme:approver:all",), approving=(whole,))
    assert f.owner_act(owner, oid, "share", {"group": "tenant"}).status_code == 200
    assert for_all.post(f"{f.shared}/{oid}/approve", json={"group": "tenant"}).status_code == 200
    seen = lambda who: next(i for i in who[1].get(f.shared).json() if i["object_id"] == oid)["status"]  # noqa: E731
    assert seen(colleague)["groups"] == [] and seen(colleague)["shared"] == ["tenant"]
    assert seen(shopkeeper)["groups"] == [{"group_id": "acme:shops", "waiting": False}]
    # Stopping that leaves the group.
    f.owner_act(owner, oid, "unshare", {"group": "tenant"})
    assert f.listed(colleague) == [] and f.listed(shopkeeper) == [oid]
    f.owner_act(owner, oid, "unshare", INTO_SHOPS)
    assert f.listed(shopkeeper) == [] and f.text(shopkeeper, oid) == 404


def test_an_edit_waits_for_the_approver_of_any_group_that_has_the_item(feature):
    f = feature
    owner, shopkeeper = f.person("u1", *BOTH), f.person("u2", "acme:shops", tenant="acme")
    for_shops = f.person("a1", into=[("acme:shops", "acme:approver:sales")])
    for_audit = f.person("a2", into=[("acme:audit", "acme:approver:legal")])
    both = f.person("a3", into=[("acme:shops", "acme:approver:sales"), ("acme:audit", "acme:approver:legal")])
    oid = f.write(owner)
    assert f.edit(owner, oid, "Second").status_code == 200  # nobody else has it: live
    f.owner_act(owner, oid, "share", INTO_SHOPS)
    f.act(for_shops, oid, "approve", INTO_SHOPS)

    held = f.edit(owner, oid, "Third")
    assert held.status_code == 202 and held.json()["step"] == "tenant-groups"
    sid = held.json()["suggestion"]["id"]
    assert f.desk(for_shops) == [("change", "acme:shops", sid)] and f.desk(for_audit) == []
    assert f.text(shopkeeper, oid) == "Second"
    # A second group has it too: its approver may decide the edit as well, and sees it once.
    f.owner_act(owner, oid, "share", INTO_AUDIT)
    assert f.act(for_audit, oid, "approve", INTO_AUDIT).status_code == 200
    assert f.desk(for_audit) == [("change", "acme:audit", sid)] and len(f.desk(both)) == 1
    # Out of the first, it is no longer the first one's to decide.
    f.owner_act(owner, oid, "unshare", INTO_SHOPS)
    assert f.desk(for_shops) == [] and f.desk(for_audit) == [("change", "acme:audit", sid)]
    f.owner_act(owner, oid, "share", INTO_SHOPS), f.act(for_shops, oid, "approve", INTO_SHOPS)
    # The first to decide settles it, on every desk.
    assert f.act(for_shops, oid, f"suggestions/{sid}/accept").status_code == 200
    assert f.desk(for_shops) == f.desk(for_audit) == [] and f.text(shopkeeper, oid) == "Third"
    # Shared with nobody any more, an edit nobody can decide goes back to who made it.
    sid = f.edit(owner, oid, "Fourth").json()["suggestion"]["id"]
    f.owner_act(owner, oid, "unshare", INTO_SHOPS), f.owner_act(owner, oid, "unshare", INTO_AUDIT)
    assert f.desk(for_shops) == f.desk(for_audit) == []
    assert f.edit(owner, oid, "Fifth").status_code == 200


def test_what_waits_for_approval_does_not_change(feature):
    """Richard approved this on 1 January 2027: an approver group approves what it read."""
    f = feature
    owner = f.person("u1", *BOTH)
    for_shops = f.person("a1", into=[("acme:shops", "acme:approver:sales")])
    for_audit = f.person("a2", into=[("acme:audit", "acme:approver:legal")])
    oid = f.write(owner)
    f.owner_act(owner, oid, "share", INTO_SHOPS)
    refused = f.edit(owner, oid, "Second")
    assert refused.status_code == 409 and refused.json()["detail"]["reason"] == "waiting_for_approval"
    # Withdrawn, changed and proposed again, it is not what the approver had on screen.
    seen = f.proposed_at(for_shops, oid)
    f.owner_act(owner, oid, "unshare", INTO_SHOPS)
    assert f.edit(owner, oid, "Second").status_code == 200
    f.owner_act(owner, oid, "share", INTO_SHOPS)
    stale = f.act(for_shops, oid, "approve", {**INTO_SHOPS, "seen": seen})
    assert stale.status_code == 409 and stale.json()["detail"]["reason"] == "changed_meanwhile"
    now = f.proposed_at(for_shops, oid)
    # Proposed to another group since, it is still what they read.
    f.owner_act(owner, oid, "share", INTO_AUDIT)
    assert f.act(for_shops, oid, "approve", {**INTO_SHOPS, "seen": now}).status_code == 200
    assert f.act(for_audit, oid, "decline", INTO_AUDIT).status_code == 200
    # Nor does a held edit go in while it waits for another group; that group says yes, then it can.
    assert f.edit(owner, oid, "Third").status_code == 202
    f.owner_act(owner, oid, "share", INTO_AUDIT)
    [(_, _, edit)] = [e for e in f.desk(for_shops) if e[0] == "change"]
    accept = lambda: f.act(for_shops, oid, f"suggestions/{edit}/accept")  # noqa: E731
    assert accept().json()["detail"]["reason"] == "waiting_for_approval"
    assert f.accept_waits(for_shops) == [True]  # and the desk says so first
    assert f.act(for_audit, oid, "approve", INTO_AUDIT).status_code == 200
    assert f.accept_waits(for_shops) == [False]
    assert accept().status_code == 200 and f.text(owner, oid) == "Third"


def test_a_write_never_undoes_one_it_did_not_see(feature, table):
    """A write replaces the whole row, so an edit that lands while somebody shares the item
    must not be put back. The access number is the same before and after it."""
    f = feature
    owner = f.person("u1", *BOTH)
    oid = f.write(owner)
    store = sc.SharedContentStore(table, "e-test")
    repo = f.repository.partition(":")[2]
    read = store.get(repo, f.type, oid)
    assert f.edit(owner, oid, "Second").status_code == 200
    with pytest.raises(sc.Changed):
        store.put(repo, f.type, read, expect=int(read["access_number"]))
    assert f.text(owner, oid) == "Second"


def test_an_item_waits_for_every_group_it_is_proposed_to_in_any_order(feature, table):
    """Richard, 31 December 2026: "Anybody in the group should be able to propose promoting it
    to that group." Each place's approvers have it until they decide, whatever the others do."""
    f = feature
    owner = f.person("u1", "acme:makers", "acme:shops", defaults={f.name: "acme:makers"},
                     group_for={"acme:makers": f.name})
    for_shops = f.person("a1", into=[("acme:shops", "acme:approver:sales")])

    def deciding(tenant, org, step, scope):
        group = f"{tenant}:approver:{step}"
        entry = approves_entry(approver_token(f.repository, f.type, step, scope), group)
        return (None, f.apis(tenant, f"x-{step}", org=org, sharing=True, groups=(group,), approving=(entry,)))

    for_step = {"everyone": deciding("initech", "org-2", "everyone", "*"),
                "organisation": deciding("globex", "org-1", "organisation", "org-1"),
                "tenant": deciding("acme", "org-1", "tenant", "acme")}
    oid = f.write(owner)
    for step in for_step:  # widest first
        proposed = f.owner_act(owner, oid, "share", {"group": step})
        assert proposed.status_code == 200, proposed.text
    f.owner_act(owner, oid, "share", INTO_SHOPS)
    status = f.owner_act(owner, oid, "unshare", {"group": "organisation"}).json()["status"]
    assert status["waiting"] == ["tenant", "everyone"]  # only what was withdrawn
    f.owner_act(owner, oid, "share", {"group": "organisation"})
    for step, who in for_step.items():
        assert f.desk(who) == [("proposal", {"everyone": "*", "organisation": "org-1", "tenant": "acme"}[step], None)]

    # One approves and another sends it back: the rest still have it to decide.
    assert f.act(for_step["organisation"], oid, "approve", {"group": "organisation"}).status_code == 200
    assert f.act(for_step["tenant"], oid, "decline", {"group": "tenant", "reason": "no"}).status_code == 200
    assert f.desk(for_step["organisation"]) == [] == f.desk(for_step["tenant"])
    assert [len(f.desk(w)) for w in (for_step["everyone"], for_shops)] == [1, 1]
    # Shared with the organisation alone, everybody in it reads it, its own tenant included.
    for reader in (f.person("u7", tenant="globex"), f.person("u8")):
        assert f.listed(reader) == [oid] and f.text(reader, oid) == "First"
    assert f.listed(f.person("u9", tenant="initech", org="org-2")) == []
    assert f.act(for_step["everyone"], oid, "approve", {"group": "everyone"}).status_code == 200
    assert len(f.listed(f.person("u9", tenant="initech", org="org-2"))) == 1
    assert not [r for r in table.scan()["Items"] if r["sk"].startswith("WAITING#")]


def test_whoever_reads_an_item_may_propose_it_to_a_group_they_are_in(feature):
    f = feature
    owner = f.person("u1", "acme:makers", defaults={f.name: "acme:makers"}, group_for={"acme:makers": f.name})
    oid = f.write(owner)
    entry = lambda step, scope: approves_entry(  # noqa: E731
        approver_token(f.repository, f.type, step, scope), "globex:approver:all")
    both = (entry("organisation", "org-1"), entry("everyone", "*"))
    approver = f.person("x1", tenant="globex")[1], f.apis(
        "globex", "x1", sharing=True, groups=("globex:approver:all",), approving=both)
    other = None, f.apis("globex", "x2", sharing=True, groups=("globex:approver:all",), approving=both)
    f.owner_act(owner, oid, "share", {"group": "organisation"})
    f.act(approver, oid, "approve", {"group": "organisation"})

    # Somebody in another tenant who reads it: in everyone's group, not in the owner tenant's.
    reader, stranger = f.person("u7", tenant="globex"), f.person("u9", tenant="initech", org="org-2")
    read = reader[1].get(f"{f.shared}/{oid}").json()
    assert read["propose_to"] == ["organisation", "everyone"]
    for place in ({"group": "tenant"}, INTO_SHOPS):
        refused = f.act(reader, oid, "share", place)
        assert (refused.status_code, refused.json()["detail"]["reason"]) == (403, "not_in_group")
    assert f.act(stranger, oid, "share", {"group": "everyone"}).status_code == 404
    proposed = f.act(approver, oid, "share", {"group": "everyone"})
    assert proposed.status_code == 200 and proposed.json()["status"]["waiting"] == ["everyone"]
    assert "returned" not in proposed.json()
    # Proposing is a hand in it, for an approver too.
    own = f.act(approver, oid, "approve", {"group": "everyone"})
    assert own.status_code == 403 and own.json()["detail"]["reason"] == sc.HAD_A_HAND
    assert f.act(other, oid, "approve", {"group": "everyone"}).status_code == 200


def test_what_waited_before_each_step_had_a_row_is_still_decided(people, table):
    """An object proposed by the version before this carries its one desk on its own row."""
    p = people
    oid = _write(p)
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "tenant"})
    (waiting,) = [r for r in table.scan()["Items"] if r["sk"] == "WAITING#tenant"]
    row = table.get_item(Key={"pk": waiting["pk"], "sk": sc.OBJECT})["Item"]
    table.put_item(Item={**row, "ppk": waiting["ppk"], "psk": waiting["psk"]})
    table.delete_item(Key={"pk": waiting["pk"], "sk": waiting["sk"]})
    assert _desk(p["a1"]) == [("proposal", "tenant", "Remittance advice")]
    # Proposed somewhere else as well, both are found, once each.
    p["writer"].post(f"/shared/glossary/{oid}/share", json={"group": "organisation"})
    for who, step in (("a1", "tenant"), ("o1", "organisation")):
        assert _desk(p[who]) == [("proposal", step, "Remittance advice")]
        assert p[who].post(f"/shared/glossary/{oid}/approve", json={"group": step}).status_code == 200
        assert _desk(p[who]) == []


def test_nobody_approves_into_a_group_what_they_had_a_hand_in(feature):
    """An approval settles whose hands were in it only once nothing else of it waits."""
    f = feature
    both = [("acme:shops", "acme:approver:sales"), ("acme:audit", "acme:approver:sales")]
    writer, other, third = f.person("u1", *BOTH, into=both), f.person("a2", into=both), f.person("a3", into=both)
    oid = f.write(f.person("u0"))
    f.owner_act(writer, oid, "share", INTO_SHOPS), f.owner_act(writer, oid, "share", INTO_AUDIT)
    assert f.desk(writer) == []
    own = f.act(writer, oid, "approve", INTO_SHOPS)
    assert own.status_code == 403 and own.json()["detail"]["reason"] == sc.HAD_A_HAND
    assert f.act(other, oid, "approve", INTO_SHOPS).status_code == 200
    assert f.act(writer, oid, "approve", INTO_AUDIT).json()["detail"]["reason"] == sc.HAD_A_HAND
    assert f.act(third, oid, "approve", INTO_AUDIT).status_code == 200


def test_which_groups_an_item_can_be_shared_into(feature):
    f = feature
    elsewhere = "invoice-templates" if f.is_terms else "glossary"
    owner = f.person("u1", "acme:brand", "acme:makers", "acme:shops", defaults={f.name: "acme:makers"},
                     group_for={"acme:brand": elsewhere, "acme:makers": f.name})
    oid = f.write(owner)
    into = lambda g: {"group": "tenant-groups", "to_group": g}  # noqa: E731

    def refused(group, act="share"):
        r = f.owner_act(owner, oid, act, into(group))
        return r.status_code, r.json()["detail"]["reason"]

    assert refused("globex:shops") == (409, "group_outside_tenant")
    assert refused("acme:approver:sales") == (409, "group_outside_tenant")
    assert refused("acme:tenant") == (409, "group_outside_tenant")
    assert refused("platform:app:sample-app:glossary-everyone") == (409, "group_outside_tenant")
    assert refused("acme:makers") == (409, "already_owner")
    assert refused("acme:brand") == (409, "group_of_another_repository")
    assert refused("acme:shops", "unshare") == (409, "not_shared")
    assert f.owner_act(owner, oid, "share", INTO_SHOPS).status_code == 200
    assert refused("acme:shops") == (409, "already_shared")
    # The group is named for this step, and for no other.
    for body in ({"group": "tenant-groups"}, {"group": "tenant", "to_group": "acme:shops"}, {"group": "shops"}):
        assert f.owner_act(owner, oid, "share", body).status_code == 422
    # Only somebody in a group proposes to it, and only what they can read.
    assert refused("acme:audit") == (403, "not_in_group")
    assert f.owner_act(f.person("u2", "acme:audit"), oid, "share", INTO_AUDIT).status_code == 404
    # Handing it to a group that has it ends that share.
    owned = owner[0].put(f"{f.own}/{oid}/owner", json={"group_id": "acme:shops"})
    assert owned.status_code == 200 and owned.json()["status"]["groups"] == []


def test_a_platform_group_gives_people_of_any_tenant_what_the_platform_shares(feature):
    f = feature
    owner = f.person("p1", "platform:partners", tenant="platform", org="")
    into = {"group": "tenant-groups", "to_group": "platform:partners"}
    approver = f.person("p2", tenant="platform", org="", into=[("platform:partners", "platform:approver:ops")])
    partner, stranger = f.person("u2", "platform:partners"), f.person("u3")
    oid = f.write(owner)
    assert f.owner_act(owner, oid, "share", into).status_code == 200
    assert f.act(approver, oid, "approve", into).status_code == 200
    assert f.listed(partner) == [oid] and f.text(partner, oid) == "First"
    assert f.listed(stranger) == [] and f.text(stranger, oid) == 404


def test_a_person_in_the_group_takes_a_copy_of_a_template(apis):
    f = Feature(apis, "invoice-templates")
    owner = f.person("u1", "acme:makers", "acme:shops", defaults={f.name: "acme:makers"}, group_for={"acme:makers": f.name})
    oid = f.write(owner)
    f.owner_act(owner, oid, "share", INTO_SHOPS)
    f.act(f.person("a1", into=[("acme:shops", "acme:approver:sales")]), oid, "approve", INTO_SHOPS)
    owner[0].put(f"/sample/templates/{oid}/take-up", json={"allowed": True})
    assert f.act(f.person("u4"), oid, "take-up").status_code == 404
    copy = f.act(f.person("u2", "acme:shops"), oid, "take-up")
    assert copy.status_code == 201 and copy.json()["owner_group"] == ACME_TEMPLATES


def test_a_term_in_a_group_that_everyone_gets_leaves_the_group(apis, table):
    """Approved for everyone it becomes the shared glossary's (PORTH-770): nobody keeps the
    tenant's old copy, no group is still asked about it, and its held edit moves once."""
    f = Feature(apis, "glossary")
    owner = f.person("u1", *BOTH, org="")
    shopkeeper = f.person("u2", "acme:shops", org="")
    for_shops = f.person("a1", into=[("acme:shops", "acme:approver:sales")], org="")
    for_audit = f.person("a2", into=[("acme:audit", "acme:approver:legal")], org="")
    steps = tuple(approves_entry(approver_token(f.repository, f.type, step, scope), "acme:approver:all")
                  for step, scope in (("tenant", "acme"), ("everyone", "*")))
    for_all = apis("acme", "a9", org="", sharing=True, groups=("acme:approver:all",), approving=steps)
    oid = f.write(owner)
    f.owner_act(owner, oid, "share", INTO_SHOPS), f.act(for_shops, oid, "approve", INTO_SHOPS)
    assert f.edit(owner, oid, "Second").status_code == 202
    f.owner_act(owner, oid, "share", INTO_AUDIT)
    for step in ("tenant", "everyone"):
        assert f.owner_act(owner, oid, "share", {"group": step}).status_code == 200
        approved = for_all.post(f"{f.shared}/{oid}/approve", json={"group": step})
        assert approved.status_code == 200, approved.text
    root = approved.json()["object_id"]
    assert root != oid and approved.json()["status"]["groups"] == []
    assert f.listed(shopkeeper) == [root] and f.text(shopkeeper, oid) == "First"  # an old link resolves
    assert f.desk(for_shops) == f.desk(for_audit) == []
    left = [r for r in table.scan()["Items"] if oid in r["pk"] and "TRACK" not in r["pk"]]
    assert [r["sk"] for r in left] == [sc.MOVED]  # only where it went
    steward = apis("platform", "s1", org="", sharing=True, owns_roots=(f.repository,), groups=("platform:stewards",))
    assert [e["kind"] for e in steward.get(f"{f.shared}/desk").json()] == ["change"]


def test_a_terms_permissions_say_which_groups_have_it(apis):
    f = Feature(apis, "glossary")
    owner = f.person("u1", "acme:makers", *BOTH, defaults={"glossary": "acme:makers"}, group_for={"acme:makers": "glossary"})
    approver = f.person("a1", into=[("acme:shops", "acme:approver:sales")])
    oid = f.write(owner)
    f.owner_act(owner, oid, "share", INTO_SHOPS), f.owner_act(owner, oid, "share", INTO_AUDIT)
    shown = approver[1].get(f"/shared/glossary/{oid}/permissions").json()
    # Only the group they approve for; the owner is told of both.
    assert shown["group_rows"] == [{"group_id": "acme:shops", "pending": True,
                                    "rights": layout.flags("view", "suggest")}]
    decided = {(a["action"], a["step"], a["to_group"]): a["allowed"] for a in shown["you"]["actions"]}
    assert decided[("approve", "tenant-groups", "acme:shops")] is True
    # Who approves for a group is not in it for that; everybody is in everyone's.
    assert decided[("propose", "tenant-groups", "acme:shops")] is False
    assert decided[("propose", "everyone", None)] is True
    assert [s["group"] for s in shown["steps"]] == ["tenant", "organisation", "everyone"]
    whose = owner[1].get(f"/shared/glossary/{oid}/permissions").json()
    assert [r["group_id"] for r in whose["group_rows"]] == ["acme:audit", "acme:shops"]
    assert owner[1].delete(f"/shared/glossary/{oid}").json()["detail"]["reason"] == "still_shared"


# ---- Porth's group and tenant events (PORTH-773, PORTH-774) -------------------------------


def _deliver(table, detail_type, detail, environment="e-test"):
    from sample_app import repository_events as ev

    return ev.handler({"detail-type": detail_type, "detail": {
        "contract_version": 1, "environment": environment,
        "occurred_at": "2026-12-19T00:00:00Z", **detail}},
        store=sc.SharedContentStore(table, "e-test"))


def _replaced(table, group, successor, **more):
    return _deliver(table, "group.replaced", {"tenant_id": "acme", "group_id": group,
                                              "actor": "admin", "action": "replaced",
                                              "data": {"successor_id": successor, **more}})


def test_a_deleted_groups_items_never_go_to_another_features_group(table, apis):
    """An administrator can name the wrong feature for an old group, so one for templates may
    own terms. Its successor is for templates too, and those terms are the whole tenant's."""
    designer = _designer(apis, "d1")
    tid = _template(designer)
    old = apis("acme", "d1", sharing=True, perms={"glossary.write"}, groups=("acme:designers",),
               default="acme:designers")
    term = old.post("/shared/glossary", json={"title": "Accrual"}).json()
    assert term["owner_group"] == "acme:designers"

    assert _replaced(table, "acme:designers", "acme:brand",
                     successor_repository_id="sample-app:invoice-templates")["objects"] == 2
    store = sc.SharedContentStore(table, "e-test")
    assert store.get("invoice-templates", "template", tid)["owner_group"] == "acme:brand"
    assert store.get("glossary", "term", term["object_id"])["owner_group"] == ACME_GLOSSARY


def test_a_deleted_groups_terms_and_rows_move_to_its_successor(people, apis, table):
    p = people
    store = sc.SharedContentStore(table, "e-test")
    owned = _write(p, "Dunning")
    legal = apis("acme", "u6", sharing=True, perms={"glossary.write"}, groups=("acme:legal",),
                 default="acme:legal")
    shared = legal.post("/shared/glossary", json={"title": "Accrual"}).json()["object_id"]
    waiting = legal.post("/shared/glossary", json={"title": "Write-off"}).json()["object_id"]
    both = legal.post("/shared/glossary", json={"title": "Aged debt"}).json()["object_id"]
    share = lambda oid, group, pending=False: _share_with(  # noqa: E731
        store, "glossary", "term", oid, GroupShare(group, layout.flags("view", "suggest"), pending))
    share(shared, "acme:finance"), share(waiting, "acme:finance", True)
    share(both, "acme:finance"), share(both, "acme:ledger")
    share(owned, "acme:ledger")
    p["teammate"].post(f"/shared/glossary/{shared}/suggestions", json={"title": "Accrual", "body": "New"})

    done = _replaced(table, "acme:finance", "acme:ledger")

    assert done == {"applied": True, "objects": 1, "rows_moved": 2, "rows_dropped": 1}
    ledger = apis("acme", "u9", sharing=True, groups=("acme:ledger",))
    assert ledger.put(f"/shared/glossary/{owned}", json={"title": "Dunning", "body": "x"}).status_code == 200
    # A session still carrying the deleted group reaches nothing through it.
    assert p["teammate"].put(f"/shared/glossary/{owned}", json={"title": "y"}).status_code in (403, 404)
    # What was shared with it waits for its successor's own approver group, which hasn't seen
    # it, unless the successor had it already. What the successor owns now is shared with it
    # no more.
    now = {oid: {g: s["pending"] for g, s in sc.shares_of(store.get("glossary", "term", oid)).items()}
           for oid in (shared, waiting, both, owned)}
    assert now == {shared: {"acme:ledger": True}, waiting: {"acme:ledger": True},
                   both: {"acme:ledger": False}, owned: {}}
    assert _titles(ledger) == ["Aged debt"]
    reviewer = apis("acme", "u7", sharing=True, groups=("acme:approver:reviewers",),
                    approving=(approves("tenant-groups", "acme:ledger", "acme:approver:reviewers"),))
    assert _desk(reviewer) == [("proposal", "tenant-groups", "Accrual"),
                               ("proposal", "tenant-groups", "Write-off")]
    # Nobody decides edits to the one shared with nobody now: its held edit went back.
    item, held = store.read("glossary", "term", shared)
    assert held == [] and [r["reason"] for r in item["returned"]] == ["group acme:finance deleted"]
    acts = [(e.act, e.rule, e.to_group) for e in store.where_used(sc.ref("glossary", "term", owned))]
    assert ("change-owner", "group_replaced", "acme:ledger") in acts
    # Delivered again: nothing left to move.
    assert _replaced(table, "acme:finance", "acme:ledger")["objects"] == 0


def test_rows_are_dropped_when_the_successor_is_the_whole_tenant(people, apis, table):
    """A share with the whole tenant goes through the tenant step's approver group, so a
    row never gives it; the deleted group's rows go, and its objects are the tenant's."""
    p = people
    store = sc.SharedContentStore(table, "e-test")
    owned = _write(p, "Dunning")
    legal = apis("acme", "u6", sharing=True, perms={"glossary.write"}, groups=("acme:legal",),
                 default="acme:legal")
    shared = legal.post("/shared/glossary", json={"title": "Accrual"}).json()["object_id"]
    _share_with(store, "glossary", "term", shared, GroupShare("acme:finance", layout.flags("view")))

    done = _replaced(table, "acme:finance", "acme:tenant")

    assert done == {"applied": True, "objects": 1, "rows_moved": 0, "rows_dropped": 1}
    assert store.get("glossary", "term", owned)["owner_group"] == ACME_GLOSSARY
    assert sc.shares_of(store.get("glossary", "term", shared)) == {}
    assert p["colleague"].put(f"/shared/glossary/{owned}", json={"title": "Dunning", "body": "x"}).status_code == 200


def test_a_moved_tenants_terms_leave_the_old_organisation(people, apis, table):
    p = people
    store = sc.SharedContentStore(table, "e-test")
    shared = _write(p, "Dunning", "Old")
    for step, who in (("tenant", "a1"), ("organisation", "o1")):
        p["writer"].post(f"/shared/glossary/{shared}/share", json={"group": step})
        p[who].post(f"/shared/glossary/{shared}/approve", json={"group": step})
    p["colleague"].post(f"/shared/glossary/{shared}/suggestions", json={"title": "Dunning", "body": "New"})
    proposed = _write(p, "Accrual")
    p["writer"].post(f"/shared/glossary/{proposed}/share", json={"group": "tenant"})
    p["a1"].post(f"/shared/glossary/{proposed}/approve", json={"group": "tenant"})
    p["writer"].post(f"/shared/glossary/{proposed}/share", json={"group": "organisation"})
    assert _titles(p["globex"]) == ["Dunning"]
    assert sorted(_desk(p["o1"])) == [("change", "organisation", "Dunning"),
                                      ("proposal", "organisation", "Accrual")]

    done = _deliver(table, "tenant.moved", {"tenant_id": "acme", "action": "moved", "data": {
        "old_organization_id": "org-1", "new_organization_id": "org-3", "actor": "op"}})

    assert done == {"applied": True, "objects": 2, "shares_cleared": 1, "proposals_cleared": 1,
                    "edits_returned": 0}
    # The old organisation's other tenants no longer read it, nor its approver group decide.
    assert _titles(p["globex"]) == [] and _desk(p["o1"]) == []
    # The held edit is now the tenant step's to decide; the tenant still reads the term.
    assert _desk(p["a1"]) == [("change", "tenant", "Dunning")]
    assert sorted(_titles(p["colleague"])) == ["Accrual", "Dunning"]
    item = store.get("glossary", "term", shared)
    assert item["owner_organization_id"] == "org-3"
    assert sc.describe("glossary", "term", item)["shared"] == ["tenant"]
    acts = [(e.act, e.rule, e.scope) for e in store.where_used(sc.ref("glossary", "term", shared))]
    assert ("unshare", "tenant_moved", "org-1") in acts
    # The tenant shares with its new organisation, on that organisation's desk.
    writer = apis("acme", "u1", org="org-3", sharing=True, perms={"glossary.write"},
                  groups=("acme:finance",), default="acme:finance")
    again = writer.post(f"/shared/glossary/{shared}/share", json={"group": "organisation"})
    assert again.status_code == 200 and again.json()["status"]["waiting"] == ["organisation"]
    org3 = apis("hooli", "o3", org="org-3", sharing=True, groups=("hooli:editors",),
                approving=(approves("organisation", "org-3", "hooli:editors"),))
    assert _desk(org3) == [("proposal", "organisation", "Dunning")]
    # Delivered again: nothing left to rewrite.
    redo = _deliver(table, "tenant.moved", {"tenant_id": "acme", "action": "moved", "data": {
        "old_organization_id": "org-1", "new_organization_id": "org-3", "actor": "op"}})
    assert redo["objects"] == 0


def test_an_event_for_another_environment_changes_nothing(people, table):
    oid = _write(people)
    done = _deliver(table, "group.replaced", {
        "tenant_id": "acme", "group_id": "acme:finance", "actor": "admin", "action": "replaced",
        "data": {"successor_id": "acme:ledger"}}, environment="porth-sample")
    assert done == {"applied": False, "reason": "other_environment"}
    assert sc.SharedContentStore(table, "e-test").get("glossary", "term", oid)["owner_group"] == "acme:finance"
