"""Static checks on template.yml — the IAM traps, pinned so they cannot come back quietly.

Each of these has cost a deploy somewhere in this system, or would have:

* **aws:SourceAccount** in a resource policy for a role principal denies every call (the key only
  exists for service-to-service requests). PROVISIONING-CONTRACT §1.1's own example carries it.
* **Scan through a LeadingKeys condition** reads every slot: ForAllValues over an absent key is true.
  So Scan is granted on Porth's data tables alone, for bootstrap and reset of `porth` (PRF-20),
  and on the sessions table to clear it - and denied on everything else.
* **porth-* as a table wildcard** also matches the sample app's own table on main.
* **Non-ASCII** in an IAM description once rolled back the whole ffug stack.
"""
from pathlib import Path

import pytest
import yaml

TEMPLATE = Path(__file__).resolve().parents[1] / "template.yml"


class _CfnLoader(yaml.SafeLoader):
    pass


def _any_tag(loader, tag_suffix, node):
    if isinstance(node, yaml.ScalarNode):
        return {tag_suffix: loader.construct_scalar(node)}
    if isinstance(node, yaml.SequenceNode):
        return {tag_suffix: loader.construct_sequence(node, deep=True)}
    return {tag_suffix: loader.construct_mapping(node, deep=True)}


_CfnLoader.add_multi_constructor("!", _any_tag)


@pytest.fixture(scope="module")
def raw():
    return TEMPLATE.read_text("utf-8")


@pytest.fixture(scope="module")
def tpl(raw):
    return yaml.load(raw, Loader=_CfnLoader)  # noqa: S506 - SafeLoader subclass


def _statements(tpl):
    for name, res in tpl["Resources"].items():
        props = res.get("Properties", {})
        docs = [p["PolicyDocument"] for p in props.get("Policies", [])]
        if "PolicyDocument" in props:
            docs.append(props["PolicyDocument"])
        for doc in docs:
            for st in doc["Statement"]:
                yield name, st


def _actions(st):
    a = st["Action"]
    return a if isinstance(a, list) else [a]


def test_template_is_ascii(raw):
    assert raw.isascii()


def test_no_source_account_condition_anywhere(raw):
    assert "aws:SourceAccount" not in raw.replace("No aws:SourceAccount condition", "")


def test_the_function_is_named_for_its_role_not_its_slot(tpl):
    fn = tpl["Resources"]["AdapterFunction"]["Properties"]
    assert fn["FunctionName"] == "porth-provisioning-adapter"
    assert fn["Runtime"] == "python3.13"
    assert fn["Role"] == {"GetAtt": "ExecutionRole.Arn"}


def test_the_execution_role_has_no_data_access(tpl):
    """Porth's data and prawf's go through DataRole. The one table the execution role reads is the
    application's settings, which porth-common reads its rules from with the process's credentials."""
    for name, st in _statements(tpl):
        if name in ("ExecutionRole", "ExecutionRoleMayAssumeDataRole") and st["Effect"] == "Allow":
            if st.get("Sid") == "ReadApplicationSettings":
                assert sorted(_actions(st)) == ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:Query"]
                assert all("table/${SettingsTableName}" in str(r) for r in st["Resource"]), st
                continue
            assert not any(a.startswith("dynamodb:") for a in _actions(st)), st


def test_porth_common_reads_the_applications_settings_table(tpl):
    env = tpl["Resources"]["AdapterFunction"]["Properties"]["Environment"]["Variables"]
    assert env["ESTYN_SETTINGS_PROVIDER"] == "aws"
    assert env["ESTYN_SETTINGS_TABLE"] == {"Ref": "SettingsTableName"}
    assert tpl["Parameters"]["SettingsTableName"]["Default"] == "ems-settings"


DATA_TABLES = ["PorthTenantsTable", "PorthRolesTable", "PorthPermissionsTable", "PorthClaimMappingConfigsTable",
               "PorthUsersTable", "PorthOrgUnitsTable"]


def test_only_porths_tables_may_ever_be_scanned(tpl):
    for name, st in _statements(tpl):
        if st["Effect"] != "Allow":
            continue
        assert not {"dynamodb:*", "*"} & set(_actions(st)), st
        if "dynamodb:Scan" in _actions(st):
            assert name == "DataRole" and st.get("Sid") in ("ScanPorthTables", "ClearTheSessionsTable"), st
            if st["Sid"] == "ScanPorthTables":
                assert _actions(st) == ["dynamodb:Scan"], "the scan grant carries nothing else"
                assert all(f"table/${{{t}}}" in str(st["Resource"]) for t in DATA_TABLES)
                assert "table/porth-tenant-settings-${PorthEnvironment}" in str(st["Resource"]), "bootstrap captures tenant settings"
                assert "table/porth-tenant-idps-${PorthEnvironment}" in str(st["Resource"]), "and its identity providers"
                assert len(st["Resource"]) == 8 and "Sessions" not in str(st["Resource"]) and "Audit" not in str(st["Resource"])
            else:
                assert sorted(_actions(st)) == ["dynamodb:DeleteItem", "dynamodb:DescribeTable", "dynamodb:Scan"], "find and delete, nothing else"
                assert "table/${PorthSessionsTable}" in str(st["Resource"])
            assert "index" not in str(st["Resource"])
    (deny,) = [st for n, st in _statements(tpl) if n == "DataRole" and st.get("Sid") == "ScanNothingElse"]
    assert deny["Effect"] == "Deny" and _actions(deny) == ["dynamodb:Scan"]
    assert all(f"table/${{{t}}}" in str(deny["NotResource"]) for t in DATA_TABLES + ["PorthSessionsTable"])
    assert "table/porth-tenant-settings-${PorthEnvironment}" in str(deny["NotResource"])
    assert "table/porth-tenant-idps-${PorthEnvironment}" in str(deny["NotResource"])
    assert len(deny["NotResource"]) == 9


def test_the_identity_provider_table_is_granted_as_the_other_tables_are(tpl):
    """Porth 0.5.10 (PORTH-669). porth-common writes a tenant's IdPs in one transaction, which also checks
    that the tenant's row is still there - a ConditionCheckItem, on the tenants table and no other."""
    table = "table/porth-tenant-idps-${PorthEnvironment}"
    by_sid = {st.get("Sid"): st for n, st in _statements(tpl) if n == "DataRole"}
    for sid in ("ReadPorthTables", "WritePorthTables", "ScanPorthTables"):
        assert any(table in str(r) for r in by_sid[sid]["Resource"]), sid
    assert any(f"{table}/index/*" in str(r) for r in by_sid["ReadPorthTables"]["Resource"]), "who uses a provider"
    checks = [st for n, st in _statements(tpl) if "dynamodb:ConditionCheckItem" in _actions(st)]
    assert [st["Sid"] for st in checks] == ["TheTenantIsStillThere"]
    assert _actions(checks[0]) == ["dynamodb:ConditionCheckItem"]
    assert str(checks[0]["Resource"]).count("table/") == 1 and "${PorthTenantsTable}" in str(checks[0]["Resource"])
    env = tpl["Resources"]["AdapterFunction"]["Properties"]["Environment"]["Variables"]
    assert table.split("/")[1] in str(env["PORTH_TENANT_IDPS_TABLE"])
    assert "secretsmanager" not in TEMPLATE.read_text(), "a tenant's data key is a row (Porth 0.4.50)"


def test_porths_audit_log_is_append_only(tpl):
    """porth-common appends an entry for every write. The adapter may add one and do nothing else."""
    grants = [(n, st) for n, st in _statements(tpl) if "${PorthAuditLogTable}" in str(st.get("Resource"))]
    assert [(n, st["Sid"]) for n, st in grants] == [("DataRole", "AppendPorthAuditLog")]
    assert _actions(grants[0][1]) == ["dynamodb:PutItem"] and grants[0][1]["Effect"] == "Allow"
    env = tpl["Resources"]["AdapterFunction"]["Properties"]["Environment"]["Variables"]
    assert env["PORTH_AUDIT_LOG_TABLE"] == {"Ref": "PorthAuditLogTable"}


def test_snapshots_go_to_prawfs_own_private_encrypted_bucket(tpl):
    bucket = tpl["Resources"]["SnapshotBucket"]
    assert bucket["DeletionPolicy"] == "RetainExceptOnCreate" and bucket["UpdateReplacePolicy"] == "Retain"
    props = bucket["Properties"]
    assert str(props["BucketName"]).startswith("{'Sub': 'prawf-adapter-"), "inside the boundary's family"
    assert all(props["PublicAccessBlockConfiguration"].values())
    assert props["BucketEncryption"]["ServerSideEncryptionConfiguration"][0]["ServerSideEncryptionByDefault"]["SSEAlgorithm"] == "AES256"
    (tls,) = tpl["Resources"]["SnapshotBucketPolicy"]["Properties"]["PolicyDocument"]["Statement"]
    assert tls["Effect"] == "Deny" and tls["Condition"] == {"Bool": {"aws:SecureTransport": "false"}}
    (objects,) = [st for n, st in _statements(tpl) if n == "DataRole" and st.get("Sid") == "SnapshotObjects"]
    assert sorted(_actions(objects)) == ["s3:DeleteObject", "s3:GetObject", "s3:PutObject"]
    assert str(objects["Resource"]).endswith("/*'}"), "objects, never the bucket's configuration"
    fn = tpl["Resources"]["AdapterFunction"]["Properties"]["Environment"]["Variables"]
    assert fn["PRAWF_SNAPSHOT_BUCKET"] == {"Ref": "SnapshotBucket"}


def test_the_data_role_reads_porth_writes_single_items_and_denies_partiql(tpl):
    stmts = [st for n, st in _statements(tpl) if n == "DataRole" and "Service" not in str(st.get("Principal", ""))]
    allowed = {a for st in stmts if st["Effect"] == "Allow" for a in _actions(st) if a.startswith("dynamodb:")}
    denied = {a for st in stmts if st["Effect"] == "Deny" for a in _actions(st)}
    assert allowed == {"dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:DescribeTable",
                       "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Scan",
                       "dynamodb:ConditionCheckItem"}
    assert not any(a.startswith(("dynamodb:BatchWrite", "dynamodb:Transact")) for a in allowed)
    assert {"dynamodb:Scan", "dynamodb:PartiQLSelect", "dynamodb:ExecuteStatement"} <= denied


def test_the_data_role_writes_porths_seven_tables_and_no_index(tpl):
    (writes,) = [st for n, st in _statements(tpl) if n == "DataRole" and st.get("Sid") == "WritePorthTables"]
    tables = {str(r) for r in writes["Resource"]}
    assert len(tables) == 7
    assert any("Users" in t for t in tables) and any("OrgUnits" in t for t in tables), "reset restores every table of the slot"
    assert any("ClaimMapping" in t for t in tables), "the claim-mapping seed writes it; reset restores it"
    assert not any("index" in t for t in tables), "writes go to tables; indexes are read"


def test_the_execution_role_reads_no_install_record_and_writes_no_parameter(tpl):
    """/porth/auth was read to rebuild the platform baseline (PRF-11). Bootstrap now captures what the
    install wrote, so the adapter holds no reason to read the install's own records."""
    assert not any("/porth/auth" in str(st.get("Resource")) for _, st in _statements(tpl))
    assert not any(a.startswith("ssm:Put") or a.startswith("ssm:Delete") for _, st in _statements(tpl) for a in _actions(st))


def test_the_data_role_publishes_on_porths_bus_and_no_other(tpl):
    (events,) = [st for n, st in _statements(tpl) if n == "DataRole" and st.get("Sid") == "PorthEventsOnly"]
    assert _actions(events) == ["events:PutEvents"]
    assert "event-bus/${PorthEventBus}" in str(events["Resource"])
    fn = tpl["Resources"]["AdapterFunction"]["Properties"]["Environment"]["Variables"]
    assert fn["PORTH_EVENT_BUS"] == {"Ref": "PorthEventBus"}, "porth-common's default bus is not Porth's"


def test_porth_tables_are_named_never_wildcarded(raw):
    assert "table/porth-*" not in raw
    assert "table/*" not in raw


def test_the_cross_account_permission_is_off_unless_a_caller_is_named(tpl):
    perm = tpl["Resources"]["CallerInvokePermission"]
    assert perm["Condition"] == "HasCaller"
    assert perm["Properties"]["Principal"] == {"Ref": "CallerRoleArn"}
    assert tpl["Parameters"]["CallerRoleArn"]["Default"] == ""
    off = tpl["Conditions"]["HasCaller"]["Not"][0]["Or"]
    assert {"Equals": [{"Ref": "CallerRoleArn"}, ""]} in off
    assert {"Equals": [{"Ref": "CallerRoleArn"}, "none"]} in off, "the deploy's release pass"


def test_the_deploy_releases_the_caller_grant_before_granting_it():
    wf = (TEMPLATE.parents[2] / ".github/workflows/deploy-provisioning-adapter.yml").read_text("utf-8")
    release, grant = wf.index('deploy "CallerRoleArn=none"'), wf.index('deploy "${CALLER_ARG[@]}"')
    assert release < grant, "the stale grant must go before a fresh one can be added"
    assert "CallerBinding" not in wf


def test_the_default_slot_map_serves_both_ems_slots_as_disposable(tpl):
    """Both EMS slots, both resettable by prawf (Richard, 2026-11-21). Contract 1.1 names the slot on
    every call, so two slots are safe; a 1.0.0 call, which cannot name one, is refused (slots.resolve).
    Written in the resource, never a parameter: sam deploy keeps a stack's previous parameter values."""
    assert "SlotMap" not in tpl["Parameters"], "a parameter would keep its old value across deploys"
    import json
    default = json.loads(tpl["Resources"]["SlotMapParameter"]["Properties"]["Value"])
    assert default["slots"] == {
        "porth-dau": {"environment_id": "ems-porth-dau", "environment_class": "disposable"},
        "porth-sample": {"environment_id": "ems-porth-sample", "environment_class": "disposable"},
    }


def test_every_sid_is_alphanumeric(tpl):
    import re
    for _, st in _statements(tpl):
        if "Sid" in st:
            assert re.fullmatch(r"[A-Za-z0-9]+", st["Sid"]), st["Sid"]


def test_prawfs_bookkeeping_has_its_own_table_kept_out_of_porths(tpl):
    """Richard, 2026-10-25: a test tool's rows do not belong in the application's tables."""
    table = tpl["Resources"]["AuditTable"]
    assert table["Type"] == "AWS::DynamoDB::Table"
    assert table["DeletionPolicy"] == "RetainExceptOnCreate" and table["UpdateReplacePolicy"] == "Retain", "the record of what prawf did"
    props = table["Properties"]
    assert props["TableName"] == "prawf-adapter-audit"
    assert [k["AttributeName"] for k in props["KeySchema"]] == ["PK", "SK"]
    assert "GlobalSecondaryIndexes" not in props
    fn = tpl["Resources"]["AdapterFunction"]["Properties"]["Environment"]["Variables"]
    assert fn["PRAWF_AUDIT_TABLE"] == {"Ref": "AuditTable"}
    (grant,) = [st for n, st in _statements(tpl) if n == "DataRole" and st.get("Sid") == "PrawfAuditTable"]
    assert grant["Resource"] == {"GetAtt": "AuditTable.Arn"}
    assert "dynamodb:Scan" not in _actions(grant)


def test_the_tenant_settings_key_is_read_at_the_parameters_version_so_a_new_key_redeploys(raw):
    """A {{resolve:ssm:...}} whose text does not change is not read again, so a moved key (the development
    key pool, 2026-12-13) would leave the adapter on the old one. The deploy passes the version."""
    text = TEMPLATE.read_text()
    assert text.count("tenant-settings-key-arn:${TenantSettingsKeyArnVersion}}}") == 2
    assert "tenant-settings-key-arn}}" not in text
    workflow = (TEMPLATE.parents[2] / ".github" / "workflows" / "deploy-provisioning-adapter.yml").read_text()
    assert '"TenantSettingsKeyArnVersion=${{ steps.porth.outputs.TenantSettingsKeyArnVersion }}"' in workflow
    assert "--query Parameter.Version" in workflow
