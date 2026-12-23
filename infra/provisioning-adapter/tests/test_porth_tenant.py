"""`seed` and `teardown` on porth-tenant (PRF-12, PRF-15), through the real handler and the real
porth-common of the pinned release - the Porth EMS runs - against an in-memory AWS (moto).

Not fakes: the point of this slice is that the rows are exactly Porth's, and only Porth's own code
can say that. So the tests read every seeded row back through porth-common's repositories, and run
Porth's tenant directory scan, the one a bad row would empty. What moto cannot show is IAM - the
one-slot session policy is pinned in test_adapter.py, and the boundary in test_bootstrap.py.
"""
import copy
import hashlib
import json
import os

import boto3
import pytest
from moto import mock_aws
from prawf_schemas import validate_contract_response

from test_adapter import aws, handler  # noqa: F401 - the adapter's modules, on the path

SLOT = "porth-dau"
TABLES = {"tenants": "porth-tenants-dev", "roles": "porth-roles-dev", "permissions": "porth-permissions-dev",
          "claims": "porth-claim-mapping-configs-dev", "users": "porth-users-dev", "org_units": "porth-org-units-dev",
          "sessions": "porth-sessions-dev", "tenant_settings": "porth-tenant-settings-dev",
          "tenant_idps": "porth-tenant-idps-dev"}
#: Porth's audit trail: porth-common appends to it and nothing reads it back, so it is not one of the
#: tables a slot is made of (teardown and reset leave it, as Porth's own deletes do).
PORTH_AUDIT_LOG = "porth-audit-log-dev"
AUDIT = "prawf-adapter-audit"  # prawf's own table - never one of Porth's
SNAPSHOTS = "prawf-adapter-snapshots-123456789012"  # where a baseline too big for its item goes
ORG_ID = "0b7d3e52-9a51-4bd4-8a1e-3f0c2d1e9a77"
#: The install's /porth/auth blob, as build_auth_blob.py writes it - synthetic values.
AUTH = {"issuer": "https://idp.synthetic.test/", "jwks_uri": "https://idp.synthetic.test/.well-known/jwks.json",
        "interactive_client_id": "synthetic-client", "audience": "https://api.synthetic.test", "protocol": "oidc"}


def signed(dataset: dict) -> dict:
    body = {k: v for k, v in dataset.items() if k != "digest"}
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return {**body, "digest": "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()}


def ems_test(version="1.0.0", **attributes) -> dict:
    attrs = {"tenant_tier": "development", "org": "ems", "admin_role_source_key": "tenant-admin", **attributes}
    return signed({
        "id": "ems.ems-test-tenant", "version": version, "form": "enumerated",
        "resources": [{"type": "tenant", "alias": "ems-test",
                       "spec": {"display_name": "EMS Test Tenant", "attributes": attrs}}],
    })


def _table(client, name, pk, sk, gsis):
    attrs = {pk, sk} | {a for _, h, r in gsis for a in (h, r)}
    indexes = [{
        "IndexName": n, "Projection": {"ProjectionType": "ALL"},
        "KeySchema": [{"AttributeName": h, "KeyType": "HASH"}, {"AttributeName": r, "KeyType": "RANGE"}],
    } for n, h, r in gsis]
    client.create_table(
        TableName=name, BillingMode="PAY_PER_REQUEST",
        KeySchema=[{"AttributeName": pk, "KeyType": "HASH"}, {"AttributeName": sk, "KeyType": "RANGE"}],
        AttributeDefinitions=[{"AttributeName": a, "AttributeType": "S"} for a in sorted(attrs)],
        **({"GlobalSecondaryIndexes": indexes} if indexes else {}),
    )


@pytest.fixture
def porth(monkeypatch):
    """A Porth 0.3.1 slot: the tables, the event bus, the platform tenant and the `ems` org."""
    for k, v in {"AWS_DEFAULT_REGION": "us-east-1", "AWS_ACCESS_KEY_ID": "testing",
                 "AWS_SECRET_ACCESS_KEY": "testing", "AWS_SESSION_TOKEN": "testing"}.items():
        monkeypatch.setenv(k, v)
    with mock_aws():
        ddb = boto3.client("dynamodb")
        _table(ddb, TABLES["tenants"], "PK", "SK", [("gsi1", "gsi1pk", "gsi1sk"), ("gsi2", "gsi2pk", "gsi2sk")])
        _table(ddb, TABLES["roles"], "pk", "sk", [("gsi1", "gsi1pk", "gsi1sk")])
        _table(ddb, TABLES["permissions"], "pk", "sk", [("gsi1", "gsi1pk", "gsi1sk")])
        _table(ddb, TABLES["claims"], "PK", "SK", [("gsi1", "gsi1pk", "gsi1sk")])
        _table(ddb, TABLES["users"], "PK", "SK", [("gsi3", "gsi3pk", "gsi3sk")])
        _table(ddb, TABLES["org_units"], "PK", "SK", [])
        _table(ddb, TABLES["tenant_settings"], "pk", "sk", [])
        _table(ddb, TABLES["tenant_idps"], "PK", "SK", [("gsi1", "gsi1pk", "gsi1sk")])
        ddb.create_table(TableName=TABLES["sessions"], BillingMode="PAY_PER_REQUEST",
                         KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}],
                         AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}])
        _table(ddb, AUDIT, "PK", "SK", [])
        _table(ddb, PORTH_AUDIT_LOG, "pk", "sk", [("gsi1", "gsi1pk", "gsi1sk"), ("gsi2", "gsi2pk", "gsi2sk")])
        boto3.client("s3").create_bucket(Bucket=SNAPSHOTS)
        events = boto3.client("events")
        events.create_event_bus(Name="porth-events")
        sqs = boto3.client("sqs")
        queue = sqs.create_queue(QueueName="porth-events-tap")["QueueUrl"]
        queue_arn = sqs.get_queue_attributes(QueueUrl=queue, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
        events.put_rule(Name="tap", EventBusName="porth-events", EventPattern=json.dumps({"source": [{"prefix": ""}]}))
        events.put_targets(Rule="tap", EventBusName="porth-events", Targets=[{"Id": "q", "Arn": queue_arn}])
        boto3.client("ssm").put_parameter(Name="/prawf/adapter/slot-map", Type="String", Value=json.dumps(
            {"slots": {SLOT: {"environment_id": "ems-porth-dau", "environment_class": "disposable"}}}))
        boto3.client("ssm").put_parameter(Name="/porth/auth", Type="String", Value=json.dumps(AUTH))

        tenants = boto3.resource("dynamodb").Table(TABLES["tenants"])
        now = "2026-09-15T19:40:00+00:00"
        tenants.put_item(Item={"PK": f"ENV#{SLOT}#TENANT#platform", "SK": "METADATA", "tenant_id": "platform",
                               "org_id": ORG_ID, "display_name": "Platform", "tenant_tier": "production",
                               "status": "active", "role_type": "platform-admin", "created_at": now, "updated_at": now,
                               "gsi2pk": f"ENV#{SLOT}#TENANTS", "gsi2sk": "TENANT#platform"})
        tenants.put_item(Item={"PK": f"ENV#{SLOT}#ORG#{ORG_ID}", "SK": "METADATA", "gsi1pk": f"ENV#{SLOT}#ORG_SLUG#ems",
                               "gsi1sk": "METADATA", "id": ORG_ID, "name": "EMS", "slug": "ems", "status": "active",
                               "created_at": now, "updated_at": now})

        monkeypatch.setattr(aws, "client", lambda service, **kw: boto3.client(service, **kw))
        monkeypatch.setattr(aws, "resource", lambda service, **kw: boto3.resource(service, **kw))
        monkeypatch.setenv("SLOT_MAP_PARAMETER", "/prawf/adapter/slot-map")
        monkeypatch.setenv("DATA_ROLE_ARN", "arn:aws:iam::123456789012:role/porth-provisioning-adapter-DataRole-X")
        monkeypatch.setenv("PORTH_TENANTS_TABLE", TABLES["tenants"])
        monkeypatch.setenv("PORTH_ROLES_TABLE", TABLES["roles"])
        monkeypatch.setenv("PORTH_PERMISSIONS_TABLE", TABLES["permissions"])
        monkeypatch.setenv("PORTH_CLAIM_MAPPING_CONFIGS_TABLE", TABLES["claims"])
        monkeypatch.setenv("PORTH_USERS_TABLE", TABLES["users"])
        monkeypatch.setenv("PORTH_ORG_UNITS_TABLE", TABLES["org_units"])
        monkeypatch.setenv("PORTH_SESSIONS_TABLE", TABLES["sessions"])
        monkeypatch.setenv("PORTH_TENANT_SETTINGS_TABLE", TABLES["tenant_settings"])
        monkeypatch.setenv("PORTH_TENANT_IDPS_TABLE", TABLES["tenant_idps"])
        monkeypatch.setenv("PORTH_AUDIT_LOG_TABLE", PORTH_AUDIT_LOG)
        monkeypatch.setenv("PRAWF_AUDIT_TABLE", AUDIT)
        monkeypatch.setenv("PRAWF_SNAPSHOT_BUCKET", SNAPSHOTS)
        monkeypatch.setenv("PORTH_STACK_NAME", "serverlessrepo-porth-components")
        monkeypatch.setenv("ADAPTER_VERSION", "test-build")

        def published():
            out = []
            while True:
                msgs = sqs.receive_message(QueueUrl=queue, MaxNumberOfMessages=10).get("Messages", [])
                if not msgs:
                    return out
                for m in msgs:
                    out.append(json.loads(m["Body"])["detail-type"])
                    sqs.delete_message(QueueUrl=queue, ReceiptHandle=m["ReceiptHandle"])

        yield {"published": published}


def call(verb, payload=None, run_id="run-seed-1", dry_run=False, entity="porth-tenant", contract="1.0.0", slot=None):
    request = {"contract_version": contract, "verb": verb, "run": {"run_id": run_id, "dry_run": dry_run}}
    if entity:
        request["entity"] = entity
    if payload is not None:
        request["payload"] = payload
    if slot is not None:
        request["slot"] = slot
    response = handler.handler(copy.deepcopy(request), None)
    result = validate_contract_response(response)
    assert result.valid, [str(e) for e in result.errors]
    if contract.count(".") == 1:
        assert response["contract_version"] == contract
        assert response["outcome"] == "ok" or response["reason_code"]
        if response["outcome"] == "ok" or response.get("reason_code") not in ("slot_required", "unknown_slot", "version_incompatible"):
            where = slot or SLOT
            assert response["environment"] == {"id": f"ems-{where}", "slot": where}, response
    return response


def rows():
    """Every row in the slot's tables, as (table, partition key, sort key)."""
    out = set()
    for kind, name in TABLES.items():
        for item in boto3.resource("dynamodb").Table(name).scan()["Items"]:
            out.add((kind, item.get("PK") or item.get("pk"), item.get("SK") or item.get("sk")))
    return out


def repos():
    from porth_common.providers.aws.repositories.tenant_repo import TenantRepository
    from porth_common.providers.aws.repositories.role_repo import RoleRepository
    from porth_common.providers.aws.repositories.permission_repo import PermissionRepository
    res = boto3.resource("dynamodb")
    return (TenantRepository(TABLES["tenants"], lambda: res, environment=SLOT),
            RoleRepository(TABLES["roles"], lambda: res, environment=SLOT),
            PermissionRepository(TABLES["permissions"], lambda: res, environment=SLOT))


# ---------------------------------------------------------------- seed

def test_seed_writes_the_tenant_porth_0_3_1_writes_and_porth_reads_it_back(porth):
    response = call("seed", {"dataset": ems_test()})
    assert response["outcome"] == "ok", response
    (handle,) = response["results"]
    assert handle == {"alias": "ems-test", "type": "tenant", "entity": "porth-tenant", "id": "ems-test",
                      "outcome": "created", "labels": {"run_id": "run-seed-1"}}
    assert any("sha256:" in m for m in response["diagnostics"]["messages"]), "the digest is echoed"

    tenants, _, _ = repos()
    tenant = tenants.get_by_id("ems-test")
    assert (tenant.display_name, tenant.tenant_tier, tenant.status, tenant.org_id, tenant.org_name) == \
        ("EMS Test Tenant", "development", "active", ORG_ID, "EMS")
    assert tenant.created_by == "prawf:run-seed-1"
    listed, _ = tenants.list_all()
    assert "ems-test" in {t.tenant_id for t in listed}, "gsi2 lists it - GET /tenants/ will show it"


def test_porths_directory_scan_still_loads_and_sees_only_tenants(porth):
    """A row that matched the directory's filter and failed validation would empty it - every login
    in the slot would fail. The ledger lives in the same table; it must never match."""
    call("seed", {"dataset": ems_test()})
    tenants, _, _ = repos()
    loaded = tenants.list_all_with_environment()
    assert sorted(t.tenant_id for _, t in loaded) == ["ems-test", "platform"]
    assert {env for env, _ in loaded} == {SLOT}


def test_seed_provisions_the_tenant_admin_role_as_porth_does(porth):
    call("seed", {"dataset": ems_test()})
    _, roles, _ = repos()
    (role,) = roles.list_roles("ems-test")
    assert (role.name, role.source_key, role.is_system) == ("tenant-admin", "tenant-admin", True)
    granted = set(roles.get_role_permissions("ems-test", role.id))
    # Porth's tenant namespace, from its static catalogue - never a platform permission.
    assert granted == {"tenant.roles.create", "tenant.roles.update", "tenant.roles.delete",
                       "tenant.claim_mappings.manage", "tenant.groups.manage"}


def test_porths_audit_trail_records_the_seed_in_the_slot(porth):
    """porth-common 0.0.21 appends an audit entry per write; the adapter's go through its one-slot session."""
    call("seed", {"dataset": ems_test()})
    rows = boto3.resource("dynamodb").Table(PORTH_AUDIT_LOG).scan()["Items"]
    assert {(r["entity_type"], r["action"]) for r in rows} >= {("Tenant", "created"), ("Role", "created")}
    assert all(r["pk"].startswith(f"ENV#{SLOT}#") for r in rows), "every entry under the slot"
    assert all(r.get("actor_id", "").startswith("prawf:") for r in rows if "actor_id" in r)


def test_the_tenant_admin_can_manage_its_claim_mapping(porth):
    """Porth 0.4.10 refuses a tenant's claim mapping to a caller without it (PORTH-637/638)."""
    from porth_common.permissions.catalogue import CanManageClaimMapping
    call("seed", {"dataset": ems_test()})
    _, roles, _ = repos()
    (role,) = roles.list_roles("ems-test")
    assert CanManageClaimMapping in roles.get_role_permissions("ems-test", role.id)


#: The manifest's IdP block, as Porth's TenantIdpConfig carries it - synthetic values.
IDP = {"issuer": "https://idp.synthetic.test/", "jwks_uri": "https://idp.synthetic.test/.well-known/jwks.json",
       "client_id": "synthetic-tenant-client", "audience": "https://api.synthetic.test", "protocol": "oidc",
       "provider_org_id": "org_synthetic"}


def test_the_tenants_idp_config_is_seeded_with_it_and_porth_reads_it(porth):
    """Richard, 2026-10-25: the IdP config is part of the tenant. From Porth 0.5.10 it is a row of Porth's
    table for identity providers, the tenant's main one, and nothing about it is on the tenant's row."""
    response = call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    assert response["outcome"] == "ok", response
    (idp,) = _idp_repo().list("ems-test")
    assert (idp.idp_id, idp.display_name, idp.primary) == ("oidc", "Single sign-on", True)
    assert idp.config.model_dump(exclude_none=True) == IDP
    row = boto3.resource("dynamodb").Table(TABLES["tenants"]).get_item(
        Key={"PK": f"ENV#{SLOT}#TENANT#ems-test", "SK": "METADATA"})["Item"]
    assert "idp_config_override" not in row
    assert not any("IDP" in str(sk) for kind, _, sk in rows() if kind == "tenants")


def test_porths_tenant_directory_resolves_a_token_to_the_seeded_tenant(porth, monkeypatch):
    """What the IdP config is for: Porth's tenant directory - the lookup every sign-in makes - maps a
    token's (issuer, client_id, org) to its tenant. Loaded from the seeded table by Porth's own code."""
    import porth_common.config as config
    from porth_common.tenants import directory

    call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    monkeypatch.setattr(config, "TABLE_PORTH_TENANTS", TABLES["tenants"], raising=False)
    directory.reset()
    try:
        found = directory.get(IDP["issuer"], IDP["client_id"], IDP["provider_org_id"])
    finally:
        directory.reset()
    assert found is not None and found.get("tenant_id") == "ems-test", found


def test_the_idp_config_publishes_the_events_porth_would(porth):
    call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    published = porth["published"]()
    assert {"Tenant.created", "tenant.created"} <= set(published), published
    assert [e for e in published if "idp" in e.lower()], f"the provider's own event: {published}"


def test_an_idp_config_porth_would_reject_is_refused_before_anything_is_written(porth):
    before = rows()
    response = call("seed", {"dataset": ems_test(idp_config_override={"issuer": "https://x/"})})
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert "idp_config_override" in response["diagnostics"]["messages"][0]
    assert rows() == before


def test_an_idp_field_porth_would_drop_is_refused_by_name(porth):
    """Porth's TenantIdpConfig ignores a field it does not define - so the seeded tenant would quietly
    differ from its dataset. end_session_endpoint was the case until porth-common kept it; userinfo_endpoint
    still is."""
    before = rows()
    response = call("seed", {"dataset": ems_test(idp_config_override={**IDP, "userinfo_endpoint": "https://x/userinfo"})})
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert "['userinfo_endpoint']" in response["diagnostics"]["messages"][0]
    assert rows() == before


def test_seed_publishes_the_events_porth_would(porth):
    call("seed", {"dataset": ems_test()})
    published = porth["published"]()
    assert {"Tenant.created", "tenant.created"} <= set(published), published


def test_the_same_dataset_again_is_unchanged_and_writes_nothing(porth):
    call("seed", {"dataset": ems_test()})
    before = rows()
    response = call("seed", {"dataset": ems_test()}, run_id="run-seed-2")
    assert response["outcome"] == "ok"
    (handle,) = response["results"]
    assert handle["outcome"] == "unchanged"
    assert handle["labels"] == {"run_id": "run-seed-1"}, "labelled with the run that wrote it"
    assert rows() == before


def test_a_different_dataset_on_a_seeded_entity_is_refused(porth):
    call("seed", {"dataset": ems_test()})
    before = rows()
    other = signed({**ems_test(), "id": "ems.someone-else"})
    response = call("seed", {"dataset": other}, run_id="run-seed-2")
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert rows() == before


def test_the_same_version_with_other_content_is_refused(porth):
    call("seed", {"dataset": ems_test()})
    before = rows()
    response = call("seed", {"dataset": ems_test(tenant_tier="sandbox")}, run_id="run-seed-2")
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert rows() == before


# ---------------------------------------------------------------- another version (PRF-22)

OTHER_ORG_ID = "5c1f0a9e-2b7d-4e3a-9c61-7d2e8f4b1a30"


def other_org(slug="ems-test", name="EMS Test"):
    """A second org in the slot, as Porth writes one."""
    boto3.resource("dynamodb").Table(TABLES["tenants"]).put_item(Item={
        "PK": f"ENV#{SLOT}#ORG#{OTHER_ORG_ID}", "SK": "METADATA", "gsi1pk": f"ENV#{SLOT}#ORG_SLUG#{slug}",
        "gsi1sk": "METADATA", "id": OTHER_ORG_ID, "name": name, "slug": slug, "status": "active",
        "created_at": "x", "updated_at": "x"})


def two(version="1.0.0", ids=("ems-dau", "ems-tri"), **attributes) -> dict:
    attrs = {"tenant_tier": "development", "org": "ems", "admin_role_source_key": "tenant-admin", **attributes}
    return signed({
        "id": "ems.ems-dau-tri", "version": version, "form": "enumerated",
        "resources": [{"type": "tenant", "alias": tid, "spec": {"display_name": tid.upper(), "attributes": attrs}}
                      for tid in ids],
    })


def test_another_version_changes_the_tenant_in_place_and_stays_the_seeding_runs(porth):
    call("seed", {"dataset": ems_test()})
    keys = rows()
    porth["published"]()
    response = call("seed", {"dataset": ems_test(version="1.1.0", tenant_tier="sandbox")}, run_id="run-seed-2")
    assert response["outcome"] == "ok", response
    (handle,) = response["results"]
    assert (handle["outcome"], handle["labels"]) == ("updated", {"run_id": "run-seed-1"})
    assert rows() == keys, "the same rows, changed in place"
    tenants, _, _ = repos()
    assert tenants.get_by_id("ems-test").tenant_tier == "sandbox"
    assert {"Tenant.updated", "tenant.updated"} <= set(porth["published"]())
    again = call("seed", {"dataset": ems_test(version="1.1.0", tenant_tier="sandbox")}, run_id="run-seed-3")
    assert again["results"][0]["outcome"] == "unchanged"


def test_another_version_moves_a_tenant_to_another_org_and_keeps_what_is_under_it(porth):
    other_org()
    call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    keys = rows()
    tenants, roles, _ = repos()
    role_ids = {r.id for r in roles.list_roles("ems-test")}
    response = call("seed", {"dataset": ems_test(version="1.1.0", org="ems-test", idp_config_override=IDP)},
                    run_id="run-seed-2")
    assert response["outcome"] == "ok", response
    assert response["results"][0]["outcome"] == "updated"
    assert any("org EMS -> EMS Test" in m for m in response["diagnostics"]["messages"]), response
    moved = tenants.get_by_id("ems-test")
    assert (moved.org_id, moved.org_name) == (OTHER_ORG_ID, "EMS Test")
    assert [t.tenant_id for t in tenants.list_by_org(OTHER_ORG_ID)] == ["ems-test"]
    assert "ems-test" not in [t.tenant_id for t in tenants.list_by_org(ORG_ID)]
    assert rows() == keys, "the same rows: the tenant row recreated, its IdP and roles where they were"
    assert {r.id for r in roles.list_roles("ems-test")} == role_ids
    assert _idp_repo().list("ems-test")[0].config.model_dump(exclude_none=True) == IDP

    # Still the seeding run's: its teardown takes the moved tenant with it.
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    assert tenants.get_by_id("ems-test") is None


def test_a_tenant_whose_row_holds_more_than_create_writes_is_not_moved(porth):
    other_org()
    call("seed", {"dataset": ems_test()})
    boto3.resource("dynamodb").Table(TABLES["tenants"]).update_item(
        Key={"PK": f"ENV#{SLOT}#TENANT#ems-test", "SK": "METADATA"},
        UpdateExpression="SET #s = :s", ExpressionAttributeNames={"#s": "status"},
        ExpressionAttributeValues={":s": "suspended"})
    before = rows()
    response = call("seed", {"dataset": ems_test(version="1.1.0", org="ems-test")}, run_id="run-seed-2")
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert "suspended" in response["diagnostics"]["messages"][0]
    assert rows() == before


def test_a_move_drops_what_an_older_porth_kept_about_idps_on_the_row(porth):
    """Porth before 0.5.10 kept the main IdP and a revision on the tenant's row. Its upgrade copies them to
    their own table and nothing reads them since; a move recreates the row without them."""
    other_org()
    call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    boto3.resource("dynamodb").Table(TABLES["tenants"]).update_item(
        Key={"PK": f"ENV#{SLOT}#TENANT#ems-test", "SK": "METADATA"},
        UpdateExpression="SET idps_revision = :r, idp_config_override = :i",
        ExpressionAttributeValues={":r": "rev-1", ":i": IDP})
    response = call("seed", {"dataset": ems_test(version="1.1.0", org="ems-test", idp_config_override=IDP)},
                    run_id="run-seed-2")
    assert response["outcome"] == "ok", response
    tenants, _, _ = repos()
    assert tenants.get_by_id("ems-test").org_id == OTHER_ORG_ID
    assert len(_idp_repo().list("ems-test")) == 1


def test_another_version_changes_the_main_idp_where_it_is(porth):
    """The main IdP keeps its id, which its claim mapping hangs from, whatever the new version calls it."""
    call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    changed = {**IDP, "client_id": "another-client", "protocol": "keycloak"}
    response = call("seed", {"dataset": ems_test(version="1.1.0", idp_config_override=changed)}, run_id="run-seed-2")
    assert response["outcome"] == "ok", response
    assert any("ems-test: idp_config_override" in m for m in response["diagnostics"]["messages"]), response
    (idp,) = _idp_repo().list("ems-test")
    assert (idp.idp_id, idp.primary, idp.config.client_id) == ("oidc", True, "another-client")


def test_a_version_that_drops_the_main_idp_is_refused(porth):
    call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    before = rows()
    response = call("seed", {"dataset": ems_test(version="1.1.0")}, run_id="run-seed-2")
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert "main IdP" in response["diagnostics"]["messages"][0]
    assert rows() == before


def test_another_version_adds_and_removes_tenants_and_teardown_still_takes_all(porth):
    before = rows()
    call("seed", {"dataset": two()})
    response = call("seed", {"dataset": two(version="1.1.0", ids=("ems-dau", "ems-pen"))}, run_id="run-seed-2")
    assert response["outcome"] == "ok", response
    assert {h["alias"]: h["outcome"] for h in response["results"]} == {"ems-dau": "unchanged", "ems-pen": "created"}
    assert all(h["labels"] == {"run_id": "run-seed-1"} for h in response["results"])
    tenants, _, _ = repos()
    assert tenants.get_by_id("ems-tri") is None
    assert not any("TENANT#ems-tri" in str(pk) for _, pk, _ in rows())
    assert tenants.get_by_id("ems-pen") is not None
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    assert rows() == before


def test_another_version_never_touches_a_tenant_the_dataset_did_not_write(porth):
    boto3.resource("dynamodb").Table(TABLES["tenants"]).put_item(Item={
        "PK": f"ENV#{SLOT}#TENANT#ems-tri", "SK": "METADATA", "tenant_id": "ems-tri", "org_id": ORG_ID,
        "display_name": "Someone else's", "tenant_tier": "sandbox", "status": "active",
        "created_at": "x", "updated_at": "x"})
    call("seed", {"dataset": two(ids=("ems-dau",))})
    before = rows()
    response = call("seed", {"dataset": two(version="1.1.0")}, run_id="run-seed-2")
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert rows() == before
    tenants, _, _ = repos()
    assert tenants.get_by_id("ems-tri").display_name == "Someone else's"


def test_another_version_as_a_dry_run_writes_nothing_and_says_what_it_would_do(porth):
    other_org()
    call("seed", {"dataset": two()})
    before = rows()
    porth["published"]()
    response = call("seed", {"dataset": two(version="1.1.0", org="ems-test")}, run_id="run-seed-2", dry_run=True)
    assert response["outcome"] == "ok", response
    assert {h["outcome"] for h in response["results"]} == {"updated"}
    assert rows() == before
    assert porth["published"]() == []
    applied = call("seed", {"dataset": two(version="1.1.0", org="ems-test")}, run_id="run-seed-2")
    assert {h["outcome"] for h in applied["results"]} == {"updated"}


def test_an_existing_tenant_is_never_overwritten(porth):
    boto3.resource("dynamodb").Table(TABLES["tenants"]).put_item(Item={
        "PK": f"ENV#{SLOT}#TENANT#ems-test", "SK": "METADATA", "tenant_id": "ems-test", "org_id": ORG_ID,
        "display_name": "Someone else's", "tenant_tier": "sandbox", "status": "active",
        "created_at": "x", "updated_at": "x"})
    before = rows()
    response = call("seed", {"dataset": ems_test()})
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert rows() == before
    tenants, _, _ = repos()
    assert tenants.get_by_id("ems-test").display_name == "Someone else's"


def test_a_missing_org_is_refused_not_created(porth):
    before = rows()
    response = call("seed", {"dataset": ems_test(org="nowhere")})
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert rows() == before


def test_c14_a_dry_run_writes_nothing_and_says_what_it_would_do(porth):
    before = rows()
    response = call("seed", {"dataset": ems_test()}, dry_run=True)
    assert response["outcome"] == "ok"
    assert response["results"][0]["outcome"] == "created"
    assert rows() == before
    assert porth["published"]() == []


@pytest.mark.parametrize("dataset, outcome", [
    ({"id": "ems.ems-test-tenant", "version": "1.0.0", "digest": "sha256:" + "a" * 64}, ("unsupported", "not_implemented")),
    ({**ems_test(), "digest": "sha256:" + "0" * 64}, ("refused", "dataset_conflict")),
    (ems_test(tenant_tier="standard"), ("refused", "dataset_conflict")),
    (ems_test(provider_org_id="org_x"), ("refused", "dataset_conflict")),
])
def test_a_dataset_that_cannot_be_applied_writes_nothing(porth, dataset, outcome):
    before = rows()
    response = call("seed", {"dataset": dataset})
    assert (response["outcome"], response["reason_code"]) == outcome
    assert rows() == before


# ---------------------------------------------------------------- teardown

def test_c7_teardown_leaves_nothing_labelled_with_the_run(porth):
    before = rows()
    call("seed", {"dataset": ems_test()})
    porth["published"]()
    response = call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    assert response["outcome"] == "ok"
    assert rows() == before, "back to exactly the slot as it was: platform tenant and org untouched"
    assert {"Tenant.deleted", "tenant.deleted"} <= set(porth["published"]())


def test_teardown_removes_the_tenants_idps_and_their_claims(porth):
    """The main IdP is a provider row, its hatch and a claim on its (issuer, client_id, provider_org_id).
    Teardown takes them all, through porth-common."""
    before = rows()
    call("seed", {"dataset": ems_test(idp_config_override=IDP)})
    assert any(str(sk).startswith("IDP#") for _, _, sk in rows()), "the primary IdP row is written"
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    assert rows() == before
    assert call("seed", {"dataset": ems_test(idp_config_override=IDP)}, run_id="run-seed-2")["outcome"] == "ok"


def test_teardown_is_idempotent(porth):
    call("seed", {"dataset": ems_test()})
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    again = call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-2")
    assert again["outcome"] == "ok"
    assert any("nothing" in m for m in again["diagnostics"]["messages"])


def test_teardown_with_the_entity_omitted_reaches_porth_tenant(porth):
    before = rows()
    call("seed", {"dataset": ems_test()})
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1", entity=None)
    assert rows() == before


def test_after_teardown_the_same_dataset_seeds_again(porth):
    call("seed", {"dataset": ems_test()})
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    response = call("seed", {"dataset": ems_test()}, run_id="run-seed-2")
    assert response["results"][0]["outcome"] == "created"


def test_a_seed_that_fails_part_way_is_failed_and_still_tears_down(porth, monkeypatch):
    """Porth's code raises after the tenant row is written (here: the role). The answer is `failed`,
    not a crash, and the ledger - written ahead of every write - still covers what landed."""
    before = rows()
    from porth_common.providers.aws.repositories import role_repo

    def boom(*args, **kwargs):
        raise RuntimeError("simulated failure after the tenant row")

    with monkeypatch.context() as m:
        m.setattr(role_repo.RoleRepository, "create_role", boom)
        response = call("seed", {"dataset": ems_test()})
    assert (response["outcome"], response["reason_code"]) == ("failed", "upstream_error")
    assert any(("TENANT#ems-test" in pk) for _, pk, _ in rows() - before), "the tenant row did land"
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    assert rows() == before


def test_no_response_carries_a_credential(porth):
    responses = [call("seed", {"dataset": ems_test()}), call("teardown", {"run_id": "run-seed-1"}, run_id="t")]
    blob = json.dumps(responses)
    for secret in ("testing", os.environ["AWS_SECRET_ACCESS_KEY"]):
        assert f'"{secret}"' not in blob


# ---------------------------------------------------------------- the tenant's other IdPs (multi-IdP)

KEY_ARN = "arn:aws:kms:us-east-1:123456789012:key/install-tenant-settings"
SETTINGS = TABLES["tenant_settings"]
CLIENT_SECRET = "synthetic-keycloak-client-secret"
KC = "https://keycloak.synthetic.test/realms/ems"
KEYCLOAK = {
    "idp_id": "keycloak", "display_name": "EMS Keycloak", "description": "Sign in with your Keycloak account",
    "config": {"protocol": "keycloak", "issuer": KC, "client_id": "porth-bff",
               "jwks_uri": f"{KC}/protocol/openid-connect/certs",
               "authorization_endpoint": f"{KC}/protocol/openid-connect/auth",
               "token_endpoint": f"{KC}/protocol/openid-connect/token",
               "end_session_endpoint": f"{KC}/protocol/openid-connect/logout",
               "revocation_endpoint": f"{KC}/protocol/openid-connect/revoke",
               "provider_org_id": "ems-test"},
    "client_secret": CLIENT_SECRET,
}


class FakeKms:
    """moto does not decrypt RSA-OAEP, so a real RSA key - Porth's own tests do the same."""

    def __init__(self):
        from cryptography.hazmat.primitives.asymmetric import rsa
        self._private = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def get_public_key(self, KeyId):
        from cryptography.hazmat.primitives import serialization
        assert KeyId == KEY_ARN
        return {"PublicKey": self._private.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)}

    def decrypt(self, KeyId, CiphertextBlob, EncryptionAlgorithm):
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding
        assert KeyId == KEY_ARN
        return {"Plaintext": self._private.decrypt(CiphertextBlob, padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None))}


@pytest.fixture
def settings(porth, monkeypatch):
    """The install's tenant settings: the table, its key, and the environment the adapter reads them from."""
    from porth_common import tenant_settings
    # The table is the porth fixture's: it is one of the slot's tables.
    kms = FakeKms()
    real = aws.client
    monkeypatch.setattr(aws, "client", lambda service, **kw: kms if service == "kms" else real(service, **kw))
    monkeypatch.setenv("PORTH_TENANT_SETTINGS_TABLE", SETTINGS)
    monkeypatch.setenv("PORTH_TENANT_SETTINGS_KEY_ARN", KEY_ARN)
    tenant_settings.reset()
    yield porth
    tenant_settings.reset()


def _settings_rows():
    """The sealed settings. A tenant's data key is a row beside them (Porth 0.4.50), and outlives them."""
    return [r for r in boto3.resource("dynamodb").Table(SETTINGS).scan()["Items"] if r["sk"] != "DATAKEY"]


def _idp_repo():
    from porth_common.providers.aws.repositories.tenant_idp_repo import TenantIdpRepository
    res = boto3.resource("dynamodb")
    return TenantIdpRepository(TABLES["tenants"], lambda: res, environment=SLOT)


def test_the_tenants_other_idps_are_seeded_and_the_override_stays_primary(settings):
    response = call("seed", {"dataset": ems_test(idp_config_override=IDP, idps=[KEYCLOAK])})
    assert response["outcome"] == "ok", response
    idps = {i.idp_id: i for i in _idp_repo().list("ems-test")}
    assert len(idps) == 2 and "keycloak" in idps, idps
    keycloak = idps["keycloak"]
    assert not keycloak.primary and [i for i in idps.values() if i.primary][0].config.issuer == IDP["issuer"]
    assert keycloak.display_name == "EMS Keycloak" and keycloak.config.protocol == "keycloak"
    assert keycloak.client_secret_ref == "porth.idp.keycloak.client_secret"


def test_the_client_secret_is_sealed_where_porths_sign_in_reads_it(settings):
    """The auth proxy reads it with porth-common's idp_secrets - the same call here, the same answer."""
    from porth_common.tenants import idp_secrets
    call("seed", {"dataset": ems_test(idp_config_override=IDP, idps=[KEYCLOAK])})
    idp_secrets.reset()
    assert idp_secrets.client_secret("ems-test", SLOT, "porth.idp.keycloak.client_secret") == CLIENT_SECRET
    (row,) = _settings_rows()
    assert row["pk"] == f"ENV#{SLOT}#TENANT#ems-test" and row["sensitive"] is True
    assert CLIENT_SECRET not in json.dumps(row, default=str), "sealed, never stored as it is"
    for table in ("tenants", "tenant_idps"):
        stored = boto3.resource("dynamodb").Table(TABLES[table]).scan()["Items"]
        assert CLIENT_SECRET not in json.dumps(stored, default=str), table


def test_teardown_removes_the_other_idps_and_their_sealed_secrets(settings):
    before = rows()
    call("seed", {"dataset": ems_test(idp_config_override=IDP, idps=[KEYCLOAK])})
    call("teardown", {"run_id": "run-seed-1"}, run_id="run-teardown-1")
    assert {r for r in rows() if r[2] != "DATAKEY"} == before
    assert _settings_rows() == []
    response = call("seed", {"dataset": ems_test(idp_config_override=IDP, idps=[KEYCLOAK])}, run_id="run-seed-2")
    assert response["outcome"] == "ok", "the tenant's data key is still there, and used again"


def test_no_response_carries_the_client_secret(settings):
    responses = [call("seed", {"dataset": ems_test(idp_config_override=IDP, idps=[KEYCLOAK])}),
                 call("teardown", {"run_id": "run-seed-1"}, run_id="t")]
    assert CLIENT_SECRET not in json.dumps(responses)


@pytest.mark.parametrize("idps, message", [
    ([{**KEYCLOAK, "primary": True}], "['primary']"),
    ([{**KEYCLOAK, "copy_from": {"tenant_id": "x", "idp_id": "y"}}], "['copy_from']"),
    ([{**KEYCLOAK, "idp_id": "Not An Id"}], "not an IdP id"),
    ([KEYCLOAK, KEYCLOAK], "named twice"),
    ([{**KEYCLOAK, "idp_id": "oidc"}], "the main IdP's"),
    ([{**KEYCLOAK, "config": {**KEYCLOAK["config"], "userinfo_endpoint": "https://x/"}}], "['userinfo_endpoint']"),
    ([{**KEYCLOAK, "config": {"issuer": KC}}], "not valid for Porth"),
    ([{**KEYCLOAK, "client_secret": ""}], "client_secret"),
])
def test_an_idp_porth_would_not_take_is_refused_before_anything_is_written(settings, idps, message):
    before = rows()
    response = call("seed", {"dataset": ems_test(idp_config_override=IDP, idps=idps)})
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict"), response
    assert message in response["diagnostics"]["messages"][0], response["diagnostics"]["messages"]
    assert rows() == before and _settings_rows() == []


def test_other_idps_need_the_primary(settings):
    response = call("seed", {"dataset": ems_test(idps=[KEYCLOAK])})
    assert (response["outcome"], response["reason_code"]) == ("refused", "dataset_conflict")
    assert "idp_config_override" in response["diagnostics"]["messages"][0]
