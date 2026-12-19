"""EMS's shared content (Porth repositories): invoice templates and the glossary.

The store passes Porth's conformance pack, and the two APIs behave end to end on a
stand-in table: an owner shares a template, another tenant in the organisation finds
and copies it, removing access takes effect at once; a glossary term travels from its
writer's tenant through the tenant, organisation and every-tenant approval points, one
row throughout, with send back, suggested changes and appointments by permission
(PORTH-722, Richard 2026-12-18).
"""
from __future__ import annotations

import boto3
import pytest
from moto import mock_aws
from starlette.testclient import TestClient

from porth_common.auth.sharing_marker import SHARING_CONTEXT_KEY
from porth_common.shared_content import conformance

from sample_app import shared_content as sc

TABLE = "shared-test"


def _table():
    ddb = boto3.resource("dynamodb", region_name="us-east-1")
    return ddb.create_table(
        TableName=TABLE, BillingMode="PAY_PER_REQUEST",
        AttributeDefinitions=[{"AttributeName": n, "AttributeType": "S"} for n in ("pk", "sk", "apk", "ask")],
        KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
        GlobalSecondaryIndexes=[{
            "IndexName": sc.AUDIENCE_INDEX,
            "KeySchema": [{"AttributeName": "apk", "KeyType": "HASH"}, {"AttributeName": "ask", "KeyType": "RANGE"}],
            "Projection": {"ProjectionType": "ALL"},
        }],
    )


@pytest.fixture
def table(monkeypatch):
    with mock_aws():
        yield _table()


# ---- the conformance pack ---------------------------------------------------------------


class Target:
    """The pack's repositories on EMS's store. Object ids are EMS's (owner-prefixed), so
    the pack's plain ids are mapped onto them."""

    def __init__(self, table, monkeypatch):
        self.store = _Mapped(sc.SharedContentStore(table, "e-test"))
        self.table = table
        monkeypatch.setattr(sc, "repositories", lambda: {r.key: r for r in conformance.REPOSITORIES})

    def reset(self):
        for item in self.table.scan()["Items"]:
            self.table.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
        self.store.ids.clear()

    def put(self, repository, object_type, object_id, *, owner_tenant_id, owner_organization_id,
            access_number, writer_user_id=None):
        real = f"{owner_tenant_id or sc.ROOT}:{object_id}"
        self.store.ids[object_id] = real
        self.store.inner.put(repository, object_type, {
            "object_id": real, "owner_tenant_id": owner_tenant_id,
            "owner_organization_id": owner_organization_id, "access_number": access_number,
            "writer_user_id": writer_user_id})

    def assign(self, repository, tenant_id, user_id, role):
        from porth_common.shared_content.assignments import Assignment

        self.store.inner.put_assignment(Assignment(repository, sc.ROOT, role, tenant_id, user_id))


class _Mapped:
    def __init__(self, inner):
        self.inner, self.ids = inner, {}

    def facts(self, repository, object_type, object_id, caller):
        real = self.ids.get(object_id)
        return self.inner.facts(repository, object_type, real, caller) if real else None


@pytest.mark.parametrize("case", conformance.CASES, ids=lambda c: c.name)
def test_ems_store_passes_porths_conformance_pack(case, table, monkeypatch):
    case.run(Target(table, monkeypatch))


# ---- the two APIs, end to end ----------------------------------------------------------

APPROVE = {"glossary.approve.tenant", "glossary.approve.organisation", "glossary.approve.everyone"}
WRITE = {"glossary.read", "glossary.write"}
ALL = {"templates.read", "templates.write", "templates.share", "templates.adopt", *WRITE, *APPROVE}
#: What Porth grants a tenant admin, and a platform admin, from the declaration.
TENANT_ADMIN = ALL | {"glossary.appoint.tenant", "glossary.appoint.organisation"}
PLATFORM_ADMIN = {"glossary.read", "glossary.appoint.everyone"}


def _event(tenant, user, org="org-1", sharing=False, perms=ALL, operator=False):
    ctx = {"tenant_id": tenant, "environment": "e-test", "user_id": user, "porth_user_id": user,
           "organization_id": org, "permissions": ",".join(sorted(perms)), "route_kind": "session",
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

    def as_(tenant, user, org="org-1", sharing=False, perms=ALL, operator=False):
        return client(sharing_app if sharing else owner_app,
                      _event(tenant, user, org, sharing, perms, operator))
    return as_


def test_a_template_shared_with_the_organisation(apis):
    acme = apis("acme", "u1")
    tid = acme.post("/sample/templates", json={"name": "Standard", "payment_terms": "30 days"}).json()["object_id"]
    # no licence, no sharing
    assert acme.post(f"/sample/templates/{tid}/share", json={"tributary": "organisation"}).status_code == 409
    acme.put(f"/sample/templates/{tid}/licence", json={"audience": "organisation", "conditions": ["BY"]})
    assert acme.post(f"/sample/templates/{tid}/share", json={"tributary": "organisation"}).status_code == 200
    # public needs a public licence
    refused = acme.post(f"/sample/templates/{tid}/share", json={"tributary": "public"})
    assert refused.status_code == 409 and refused.json()["detail"]["reason"] == "licence_too_narrow"

    globex = apis("globex", "u2", sharing=True)
    assert [t["object_id"] for t in globex.get("/shared/templates").json()] == [tid]
    assert globex.get(f"/shared/templates/{tid}").json()["name"] == "Standard"
    assert apis("initech", "u3", org="org-2", sharing=True).get(f"/shared/templates/{tid}").status_code == 404

    # copying needs the owner's say-so
    assert globex.post(f"/shared/templates/{tid}/take-up").status_code == 409
    acme.put(f"/sample/templates/{tid}/copying", json={"allowed": True})
    copy = globex.post(f"/shared/templates/{tid}/take-up").json()
    assert copy["owner_tenant_id"] == "globex" and copy["source"] == tid
    mine = apis("globex", "u2").get("/sample/templates").json()
    assert [t["object_id"] for t in mine] == [copy["object_id"]]

    track = acme.get(f"/sample/templates/{tid}/track").json()
    assert {r["act"] for r in track} >= {"share", "read-shared", "take-up"}

    acme.post(f"/sample/templates/{tid}/unshare", json={"tributary": "organisation"})
    assert globex.get(f"/shared/templates/{tid}").status_code == 404
    assert globex.get("/shared/templates").json() == []


def test_the_two_sides_refuse_each_others_requests():
    from porth_common.auth.sharing_marker import SharingContextRefused

    from sample_app.director import SampleAppDirector
    from sample_app.sharing.app import SharingDirector

    def event(ctx):
        return {"requestContext": {"authorizer": {"lambda": ctx}}}

    with pytest.raises(SharingContextRefused):
        SampleAppDirector(event(_event("acme", "u1", sharing=True)))
    with pytest.raises(SharingContextRefused):
        SharingDirector(event(_event("acme", "u1")))


# ---- the glossary's approval path -------------------------------------------------------


def _appoint(client, point, tenant, user, org=None):
    return client.post("/shared/glossary/appointments",
                       json={"point": point, "tenant_id": tenant, "user_id": user, "organization_id": org})


@pytest.fixture
def path(apis):
    """acme and globex share org-1; initech is in org-2. Approvers: a1 for acme's tenant
    point (by acme's admin), o1 in globex for org-1 (by globex's admin), e1 in initech for
    every tenant (by a platform admin)."""
    acme_admin = apis("acme", "admin", sharing=True, perms=TENANT_ADMIN)
    assert _appoint(acme_admin, "tenant", "acme", "a1").status_code == 201
    globex_admin = apis("globex", "admin", sharing=True, perms=TENANT_ADMIN)
    assert _appoint(globex_admin, "organisation", "globex", "o1").status_code == 201
    platform = apis("platform", "root", org=None, sharing=True, perms=PLATFORM_ADMIN, operator=True)
    assert _appoint(platform, "everyone", "initech", "e1", "org-2").status_code == 201
    return {
        "writer": apis("acme", "u1"), "writer_shared": apis("acme", "u1", sharing=True),
        "colleague": apis("acme", "u2", sharing=True),
        "a1": apis("acme", "a1", sharing=True),
        "o1": apis("globex", "o1", sharing=True), "globex": apis("globex", "u3", sharing=True),
        "e1": apis("initech", "e1", org="org-2", sharing=True),
        "initech": apis("initech", "u4", org="org-2", sharing=True),
        "acme_admin": acme_admin, "globex_admin": globex_admin, "platform": platform,
        "initech_admin": apis("initech", "admin", org="org-2", sharing=True, perms=TENANT_ADMIN),
    }


def _titles(client):
    return [t["title"] for t in client.get("/shared/glossary").json()]


def _desk(client):
    return [(e["kind"], e["point"], e["term"]["title"]) for e in client.get("/shared/glossary/desk").json()]


def test_a_term_travels_from_its_tenant_to_every_tenant(path):
    w = path["writer"]
    term = w.post("/sample/glossary/mine", json={"title": "Remittance advice", "body": "A note"}).json()
    oid = term["object_id"]
    assert term["status"]["waiting_at"] == ["tenant"] and term["owner_tenant_id"] == "acme"
    # Waiting: its writer and acme's approver see it; acme's other users do not.
    assert [t["title"] for t in w.get("/sample/glossary/mine").json()] == ["Remittance advice"]
    assert _titles(path["colleague"]) == []
    assert path["colleague"].get(f"/shared/glossary/{oid}").status_code in (403, 404)
    assert _desk(path["a1"]) == [("proposal", "tenant", "Remittance advice")]
    assert _desk(path["o1"]) == [] and _desk(path["e1"]) == []
    # Approved for the tenant: acme reads it, nobody else.
    assert path["a1"].post(f"/shared/glossary/{oid}/approve", json={"point": "tenant"}).status_code == 200
    assert _titles(path["colleague"]) == ["Remittance advice"]
    assert _titles(path["globex"]) == [] and _titles(path["initech"]) == []
    # Out of order is refused: every tenant before the organisation.
    refused = w.post(f"/sample/glossary/mine/{oid}/propose", json={"point": "everyone"})
    assert refused.status_code == 409 and refused.json()["detail"]["reason"] == "out_of_order"
    # The organisation: globex's organisation approver decides; initech's every-tenant
    # approver is not the organisation's.
    assert w.post(f"/sample/glossary/mine/{oid}/propose", json={"point": "organisation"}).status_code == 200
    assert _desk(path["o1"]) == [("proposal", "organisation", "Remittance advice")]
    assert path["e1"].post(f"/shared/glossary/{oid}/approve", json={"point": "organisation"}).status_code in (403, 404)
    assert path["o1"].post(f"/shared/glossary/{oid}/approve", json={"point": "organisation"}).status_code == 200
    assert _titles(path["globex"]) == ["Remittance advice"] and _titles(path["initech"]) == []
    # Every tenant: the organisation's approver proposes it on, initech's approver decides.
    assert path["o1"].post(f"/shared/glossary/{oid}/propose", json={"point": "everyone"}).status_code == 200
    assert _desk(path["e1"]) == [("proposal", "everyone", "Remittance advice")]
    assert path["e1"].post(f"/shared/glossary/{oid}/approve", json={"point": "everyone"}).status_code == 200
    assert _titles(path["initech"]) == ["Remittance advice"]
    # One row throughout, still acme's.
    final = w.get(f"/sample/glossary/mine/{oid}").json()
    assert final["owner_tenant_id"] == "acme"
    assert final["status"]["approved"] == ["tenant", "organisation", "everyone"]


def test_a_new_terms_permissions_by_object(path, apis):
    term = path["writer"].post("/sample/glossary/mine", json={"title": "Credit note"}).json()
    oid = term["object_id"]
    shown = path["writer_shared"].get(f"/shared/glossary/{oid}/permissions").json()
    assert shown["owner_tenant_id"] == "acme" and shown["writer_user_id"] == "u1"
    assert shown["approved_at"] == [] and shown["waiting_at"] == ["tenant"]
    assert shown["fields"]["pending"] == 2 and shown["fields"]["sharing"] == 0
    # Every declared action is switched on for a new term.
    assert len(shown["switches"]) == 14 and all(s["on"] for s in shown["switches"])
    roles = {r["role"]: r for r in shown["roles"]}
    assert roles["tenant-guardian"]["point"] == "tenant"
    assert roles["tenant-guardian"]["actions"] == [
        "view", "propose-organisation", "approve-tenant", "decline-tenant", "suggest"]
    assert roles["owner"]["actions"] == []
    allowed = lambda s: [a["action"] for a in s["you"]["actions"] if a["allowed"]]
    assert shown["you"]["roles"] == ["owner", "writer"]
    assert allowed(shown) == ["view", "edit", "propose-everyone", "withdraw", "propose-tenant",
                              "delete", "propose-organisation", "suggest"]
    reasons = {a["action"]: a["reason"] for a in shown["you"]["actions"]}
    assert reasons["approve-tenant"] == "object_role_missing"
    # The tenant's approver holds their appointment on it.
    approver = path["a1"].get(f"/shared/glossary/{oid}/permissions").json()
    assert approver["you"]["roles"] == ["owner", "tenant-guardian"]
    assert "approve-tenant" in allowed(approver)
    # Without glossary.write in the session, Porth's check refuses the writer's own acts
    # before it looks at the term.
    reader_only = apis("acme", "u1", sharing=True, perms={"glossary.read"})
    shown = reader_only.get(f"/shared/glossary/{oid}/permissions").json()
    assert {a["action"]: a["reason"] for a in shown["you"]["actions"]}["edit"] == "permission_denied"
    # Whoever cannot view the term cannot see its permissions.
    assert path["colleague"].get(f"/shared/glossary/{oid}/permissions").status_code in (403, 404)


def test_a_term_sent_back_carries_its_reason_to_the_writer(path):
    w = path["writer"]
    oid = w.post("/sample/glossary/mine", json={"title": "Accrual", "body": "?"}).json()["object_id"]
    # Only the tenant point's approver may send it back.
    assert path["o1"].post(f"/shared/glossary/{oid}/decline",
                           json={"point": "tenant", "reason": "no"}).status_code in (403, 404)
    sent = path["a1"].post(f"/shared/glossary/{oid}/decline",
                           json={"point": "tenant", "reason": "Say what it is accrued against"})
    assert sent.status_code == 200
    mine = w.get("/sample/glossary/mine").json()[0]
    assert mine["status"]["waiting_at"] == []
    assert mine["status"]["sent_back"]["reason"] == "Say what it is accrued against"
    assert _desk(path["a1"]) == []
    # The writer edits it and proposes it again.
    assert w.put(f"/sample/glossary/mine/{oid}",
                 json={"title": "Accrual", "body": "Accrued against a period"}).status_code == 200
    again = w.post(f"/sample/glossary/mine/{oid}/propose", json={"point": "tenant"}).json()
    assert again["status"]["waiting_at"] == ["tenant"] and again["status"]["sent_back"] is None


def test_a_change_to_a_term_others_read_waits_for_its_widest_point(path):
    w = path["writer"]
    oid = w.post("/sample/glossary/mine", json={"title": "Dunning", "body": "Old"}).json()["object_id"]
    path["a1"].post(f"/shared/glossary/{oid}/approve", json={"point": "tenant"})
    # The writer no longer edits it in place: others read it.
    refused = w.put(f"/sample/glossary/mine/{oid}", json={"title": "Dunning", "body": "New"})
    assert refused.status_code == 409 and refused.json()["detail"]["reason"] == "already_approved"
    assert w.delete(f"/sample/glossary/mine/{oid}").status_code == 409
    # Anyone who reads it suggests a change; readers see the current text meanwhile.
    s = path["colleague"].post(f"/shared/glossary/{oid}/suggestions",
                               json={"title": "Dunning", "body": "New"}).json()
    assert [t["body"] for t in path["colleague"].get("/shared/glossary").json()] == ["Old"]
    assert [x["id"] for x in path["colleague"].get(f"/shared/glossary/{oid}").json()["my_suggestions"]] == [s["id"]]
    assert _desk(path["a1"]) == [("change", "tenant", "Dunning")]
    # The term's widest point is the tenant, so organisation approvers do not decide it.
    assert path["o1"].post(f"/shared/glossary/{oid}/suggestions/{s['id']}/accept").status_code in (403, 404)
    accepted = path["a1"].post(f"/shared/glossary/{oid}/suggestions/{s['id']}/accept").json()
    assert accepted["body"] == "New" and accepted["history"][-1]["body"] == "Old"
    # A second suggestion, sent back: the person who made it reads why.
    s2 = path["colleague"].post(f"/shared/glossary/{oid}/suggestions",
                                json={"title": "Dunning", "body": "Worse"}).json()
    path["a1"].post(f"/shared/glossary/{oid}/suggestions/{s2['id']}/decline", json={"reason": "Too vague"})
    seen = path["colleague"].get(f"/shared/glossary/{oid}").json()
    assert seen["my_suggestions"] == [] and seen["my_returned"][0]["reason"] == "Too vague"
    assert path["writer_shared"].get(f"/shared/glossary/{oid}").json()["my_returned"] == []


def test_a_withdrawn_term_is_its_writers_alone(path):
    w = path["writer"]
    oid = w.post("/sample/glossary/mine", json={"title": "Private", "body": "x"}).json()["object_id"]
    assert w.post(f"/sample/glossary/mine/{oid}/withdraw", json={"point": "tenant"}).status_code == 200
    assert path["a1"].get(f"/shared/glossary/{oid}").status_code in (403, 404)
    assert path["a1"].post(f"/shared/glossary/{oid}/approve", json={"point": "tenant"}).status_code in (403, 404)
    assert _desk(path["a1"]) == []
    # Nothing waits there any more, so it cannot be withdrawn twice.
    assert w.post(f"/sample/glossary/mine/{oid}/withdraw", json={"point": "tenant"}).status_code == 409
    assert w.delete(f"/sample/glossary/mine/{oid}").status_code == 204


def test_appointments_follow_the_points_permission_and_reach(path):
    acme_admin, platform = path["acme_admin"], path["platform"]
    # A tenant admin appoints at the tenant point in their own tenant only.
    out = _appoint(acme_admin, "tenant", "globex", "u9")
    assert out.status_code == 409 and out.json()["detail"]["reason"] == "appointee_out_of_reach"
    # And at the organisation point, from their own tenant (PORTH-758: a tenant admin's
    # permission). Another tenant's people are out of reach, in the organisation or not:
    # EMS cannot look a tenant's organisation up, so it does not trust the screen's word.
    assert _appoint(acme_admin, "organisation", "acme", "a2").status_code == 201
    for tenant, org in (("globex", "org-1"), ("initech", "org-2")):
        out = _appoint(acme_admin, "organisation", tenant, "u9", org)
        assert out.status_code == 409 and out.json()["detail"]["reason"] == "appointee_out_of_reach"
    # A platform admin no longer appoints at the organisation point.
    out = _appoint(platform, "organisation", "globex", "u9", "org-1")
    assert out.status_code == 409 and out.json()["detail"]["reason"] == "appointer_lacks_permission"
    # Someone holding no appointment permission appoints nobody.
    out = _appoint(path["colleague"], "tenant", "acme", "u2")
    assert out.status_code == 409 and out.json()["detail"]["reason"] == "appointer_lacks_permission"
    # A tenant admin sees their own tenant's appointees and their organisation's, from
    # any of its tenants; a platform admin sees every point's.
    mine = acme_admin.get("/shared/glossary/appointments").json()
    assert [(r["point"], r["tenant_id"], r["user_id"]) for r in mine] == \
        [("tenant", "acme", "a1"), ("organisation", "acme", "a2"), ("organisation", "globex", "o1")]
    assert path["initech_admin"].get("/shared/glossary/appointments").json() == []
    listed = platform.get("/shared/glossary/appointments").json()
    assert [(r["point"], r["tenant_id"], r.get("organization_id")) for r in listed] == \
        [("tenant", "acme", "org-1"), ("organisation", "acme", "org-1"),
         ("organisation", "globex", "org-1"), ("everyone", "initech", "org-2")]
    me = path["a1"].get("/shared/glossary/me").json()
    assert me["approves"] == ["tenant"] and me["appoints"] == []
    assert acme_admin.get("/shared/glossary/me").json()["appoints"] == ["tenant", "organisation"]
    assert platform.get("/shared/glossary/me").json()["appoints"] == ["everyone"]
    # A tenant admin removes an organisation approver from another tenant of their
    # organisation, since reach is the organisation's.
    assert acme_admin.delete("/shared/glossary/appointments/organisation/globex/o1").status_code == 204
    # A point keeps its last approver; with a second one, either may go.
    last = acme_admin.delete("/shared/glossary/appointments/tenant/acme/a1")
    assert last.status_code == 409 and "last_holder" in last.text
    assert _appoint(acme_admin, "tenant", "acme", "a2").status_code == 201
    assert acme_admin.delete("/shared/glossary/appointments/tenant/acme/a1").status_code == 204
    assert platform.delete("/shared/glossary/appointments/everyone/initech/e1").status_code == 409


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
    assert len(no_content) >= 4, "the deletes no longer answer 204; update this test"
    wrong = [r.path for r in no_content if r.response_model or r.response_class is not Response]
    assert not wrong, f"204 routes without response_model=None, response_class=Response: {wrong}"
