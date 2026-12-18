"""EMS's shared content (Porth repositories): invoice templates and the glossary.

The store passes Porth's conformance pack, and the two APIs behave end to end on a
stand-in table: an owner shares a template, another tenant in the organisation finds
and copies it, removing access takes effect at once; a tenant proposes a glossary term
and a guardian promotes it into the root every tenant reads.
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

    def put(self, repository, object_type, object_id, *, owner_tenant_id, owner_organization_id, access_number):
        real = f"{owner_tenant_id or sc.ROOT}:{object_id}"
        self.store.ids[object_id] = real
        self.store.inner.put(repository, object_type, {
            "object_id": real, "owner_tenant_id": owner_tenant_id,
            "owner_organization_id": owner_organization_id, "access_number": access_number})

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

ALL = {"templates.read", "templates.write", "templates.share", "templates.adopt",
       "glossary.read", "glossary.write", "glossary.guard"}


def _event(tenant, user, org="org-1", sharing=False, perms=ALL):
    ctx = {"tenant_id": tenant, "environment": "e-test", "user_id": user, "porth_user_id": user,
           "organization_id": org, "permissions": ",".join(sorted(perms)), "route_kind": "session",
           "surface": "sample-app:admin", "hatch": "identity-provider:auth0"}
    if sharing:
        ctx[SHARING_CONTEXT_KEY] = "1"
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

    def as_(tenant, user, org="org-1", sharing=False, perms=ALL):
        return client(sharing_app if sharing else owner_app, _event(tenant, user, org, sharing, perms))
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


def test_a_tenant_admin_appoints_and_removes_their_own_tenants_guardians(apis):
    """PORTH-722 (Richard 2026-12-18): a tenant admin, not a deploy-time steward."""
    hq_admin = apis("hq", "admin", sharing=True)
    acme_admin = apis("acme", "admin", sharing=True)
    # someone without glossary.guard appoints nobody
    clerk = apis("hq", "clerk", sharing=True, perms=ALL - {"glossary.guard"})
    assert clerk.post("/shared/glossary/guardians", json={"tenant_id": "hq", "user_id": "clerk"}).status_code == 403
    # an admin appoints the first guardian, from their own tenant
    assert hq_admin.post("/shared/glossary/guardians", json={"tenant_id": "hq", "user_id": "g1"}).status_code == 201
    # another tenant's admin appoints their own people too, without being a guardian...
    assert acme_admin.post("/shared/glossary/guardians", json={"tenant_id": "acme", "user_id": "g2"}).status_code == 201
    # ...but not someone from another tenant
    refused = acme_admin.post("/shared/glossary/guardians", json={"tenant_id": "globex", "user_id": "u9"})
    assert refused.status_code == 409 and "appointer_not_a_holder" in refused.text
    # a guardian appoints anyone
    g1 = apis("hq", "g1", sharing=True)
    assert g1.post("/shared/glossary/guardians", json={"tenant_id": "globex", "user_id": "u9"}).status_code == 201
    # an admin removes their own tenant's guardian, not another tenant's
    assert acme_admin.delete("/shared/glossary/guardians/hq/g1").status_code == 409
    assert acme_admin.delete("/shared/glossary/guardians/acme/g2").status_code == 204
    assert g1.delete("/shared/glossary/guardians/globex/u9").status_code == 204
    # the glossary keeps its last guardian, whoever asks
    last = hq_admin.delete("/shared/glossary/guardians/hq/g1")
    assert last.status_code == 409 and "last_holder" in last.text
    assert [(g["tenant_id"], g["user_id"]) for g in hq_admin.get("/shared/glossary/guardians/all").json()] == [("hq", "g1")]


def test_a_proposed_term_promoted_by_a_guardian(apis):
    hq = apis("hq", "g1", sharing=True)
    assert hq.post("/shared/glossary/guardians", json={"tenant_id": "hq", "user_id": "g1"}).status_code == 201

    acme = apis("acme", "u1")
    term = acme.post("/sample/glossary/mine", json={"title": "Remittance advice", "body": "A note..."}).json()
    assert apis("globex", "u2", sharing=True).get("/shared/glossary").json() == []
    assert apis("globex", "u2").get(f"/sample/glossary/mine/{term['object_id']}").status_code == 404

    acme.post(f"/sample/glossary/mine/{term['object_id']}/propose")
    assert [t["object_id"] for t in hq.get("/shared/glossary/pending").json()] == [term["object_id"]]
    assert apis("globex", "u2", sharing=True).get("/shared/glossary/pending").json() == []
    assert apis("globex", "u2", sharing=True).post(
        f"/shared/glossary/{term['object_id']}/promote").status_code == 404

    root = hq.post(f"/shared/glossary/{term['object_id']}/promote").json()
    assert root["source"] == term["object_id"] and root["owner_tenant_id"] is None
    reader = apis("globex", "u2", sharing=True)
    assert [t["title"] for t in reader.get("/shared/glossary").json()] == ["Remittance advice"]
    # a reader cannot edit the root; a guardian can, and the old text is kept
    assert reader.put(f"/shared/glossary/{root['object_id']}", json={"title": "x"}).status_code == 403
    edited = hq.put(f"/shared/glossary/{root['object_id']}",
                    json={"title": "Remittance advice", "body": "Better"}).json()
    assert edited["body"] == "Better" and edited["history"][0]["body"] == "A note..."


def test_a_guardian_cannot_reach_a_private_term(apis):
    """Security review 2026-12-16: the guardian role reached every object by id."""
    hq = apis("hq", "g1", sharing=True)
    hq.post("/shared/glossary/guardians", json={"tenant_id": "hq", "user_id": "g1"})
    term = apis("acme", "u1").post("/sample/glossary/mine", json={"title": "Private", "body": "x"}).json()
    oid = term["object_id"]
    assert hq.get(f"/shared/glossary/{oid}").status_code == 404
    assert hq.put(f"/shared/glossary/{oid}", json={"title": "y"}).status_code == 404
    assert hq.delete(f"/shared/glossary/{oid}").status_code == 404
    assert hq.post(f"/shared/glossary/{oid}/promote").status_code == 404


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
