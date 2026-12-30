"""EMS's own groups of tenants (PORTH-789): the rule, and when it runs.

Porth's side (the store, sign-in, who may be an approver) is tested in Porth. Here a
stand-in for Porth's function answers, so what is checked is which groups EMS says a
tenant is in and that the right thing runs for each event.
"""
from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
import yaml

from porth_common.app_groups import AppGroups, TenantFacts
from porth_common.models.group import application, read_application
from porth_common.shared_content.declarations import RepositoryDefinition

from sample_app import tenant_groups as tg

ROOT = Path(__file__).resolve().parents[3]


def _tenant(tenant_id="acme", org="o1", tier="production", platform=False, org_name="Acme Group"):
    return TenantFacts(tenant_id=tenant_id, name=tenant_id, status="active", organization_id=org,
                       organization_name=org_name, tier=tier, is_platform=platform, version="v1")


@pytest.mark.parametrize("tier", ["production", "staging", "development", "sandbox"])
def test_each_feature_has_its_own_groups_for_everyone_and_for_an_organisation(tier):
    """Whatever type of tenant it is."""
    assert [(g.key, g.name) for g in tg.groups_of(_tenant(tier=tier))] == [
        ("templates-everyone", "Invoice templates: everyone"),
        ("templates-organisation.o1", "Invoice templates: everyone in Acme Group"),
        ("glossary-everyone", "Glossary: everyone"),
        ("glossary-organisation.o1", "Glossary: everyone in Acme Group")]


def test_every_step_that_leads_to_a_group_has_one():
    """What EMS shares into a group must reach somebody: each such step in the
    declarations has its group in the rule, and the rule makes no group no step uses. No two
    steps lead to one group, so no two features share one."""
    doc = json.loads((ROOT / "deploy" / "sample-app" / "permissions.json").read_text())
    into = [t.leads_to for r in doc["repositories"]
            for o in RepositoryDefinition.model_validate(r).object_types
            for t in o.tributaries if t.leads_to_kept_group]
    made = [read_application(application("platform", tg.NAMESPACE, g.key)).step
            for g in tg.groups_of(_tenant())]
    assert sorted(made) == sorted(into) and len(set(into)) == len(into) == 4


EVERYONES = ["templates-everyone", "glossary-everyone"]


def test_the_platforms_own_tenant_is_only_with_everyone():
    assert [g.key for g in tg.groups_of(_tenant("platform", org="ops", platform=True))] == EVERYONES


def test_a_tenant_in_no_organisation_is_only_with_everyone():
    assert [g.key for g in tg.groups_of(_tenant(org=""))] == EVERYONES


def test_an_organisation_with_no_name_is_shown_by_its_id():
    assert tg.groups_of(_tenant(org_name=""))[1].name == "Invoice templates: everyone in o1"


class _Porth:
    def __init__(self, tenants):
        self.tenants, self.calls = tenants, []

    def invoke(self, *, Payload, **_):
        asked = json.loads(Payload)
        self.calls.append(asked)
        operation = asked["operation"]
        if operation == "tenants":
            wanted = asked.get("tenant_id")
            result = {"tenants": [t.model_dump() for t in self.tenants
                                  if wanted in (None, t.tenant_id)]}
        elif operation == "sync":
            result = {"tenants": [{"tenant_id": t["tenant_id"], "outcome": "set",
                                   "added": [g["key"] for g in t["groups"]]} for t in asked["tenants"]]}
        else:
            result = {"tidied": {}}
        return {"Payload": io.BytesIO(json.dumps({"ok": True, **result}).encode())}


def _keep(porth):
    return AppGroups(tg.NAMESPACE, tg.groups_of, environment="e-test", function_name="f", client=porth)


def test_one_tenants_event_runs_the_rule_for_that_tenant():
    porth = _Porth([_tenant("acme"), _tenant("globex", org="o2")])
    event = {"detail-type": "tenant.moved", "detail": {
        "contract_version": 1, "environment": "e-test", "tenant_id": "globex", "service_id": None,
        "action": "moved", "occurred_at": "2026-12-27T00:00:00Z", "data": {}}}
    assert tg.handler(event, keep=_keep(porth)) == {"outcome": "set"}
    synced = [t for c in porth.calls if c["operation"] == "sync" for t in c["tenants"]]
    assert [t["tenant_id"] for t in synced] == ["globex"]
    assert [g["key"] for g in synced[0]["groups"]] == [
        "templates-everyone", "templates-organisation.o2",
        "glossary-everyone", "glossary-organisation.o2"]


def test_another_environments_event_is_ignored():
    porth = _Porth([_tenant()])
    event = {"detail-type": "tenant.created", "detail": {
        "contract_version": 1, "environment": "other", "tenant_id": "acme", "service_id": None,
        "action": "created", "occurred_at": "2026-12-27T00:00:00Z", "data": {}}}
    assert tg.handler(event, keep=_keep(porth)) == {"outcome": "ignored"} and porth.calls == []


@pytest.mark.parametrize("source, detail_type", [
    ("aws.events", "Scheduled Event"),
    ("aws.cloudformation", "CloudFormation Stack Status Change"),
])
def test_the_schedule_and_a_deploy_run_it_for_every_tenant_and_tidy(source, detail_type):
    porth = _Porth([_tenant("acme"), _tenant("globex", org="o2")])
    scheduled = {"detail-type": detail_type, "source": source, "detail": {}}
    assert tg.handler(scheduled, keep=_keep(porth)) == {"tenants": 2, "changed": 2}
    assert [c["operation"] for c in porth.calls] == ["tenants", "sync", "tidy"]


# ---- the stack ----------------------------------------------------------------------------


class _Cfn(yaml.SafeLoader):
    pass


_Cfn.add_multi_constructor("!", lambda loader, suffix, node: (
    loader.construct_scalar(node) if isinstance(node, yaml.ScalarNode)
    else loader.construct_sequence(node, deep=True) if isinstance(node, yaml.SequenceNode)
    else loader.construct_mapping(node, deep=True)))


def _function():
    template = yaml.load((ROOT / "template.yml").read_text(), Loader=_Cfn)
    return template["Resources"]["TenantGroupsFunction"]["Properties"]


def test_it_runs_for_every_change_to_a_tenant_after_a_deploy_and_on_a_schedule():
    """Until the groups are filled, what is shared beyond a tenant reaches nobody outside
    it, so a deploy fills them at once and a missed event is repaired within the hour."""
    events = {name: e["Properties"] for name, e in _function()["Events"].items()}
    assert set(events) == {"TenantChanged", "Deployed", "EveryTenant"}
    changed = events["TenantChanged"]
    assert changed["EventBusName"] == "PorthEventBusName"
    assert sorted(changed["Pattern"]["detail-type"]) == [
        "tenant.created", "tenant.deleted", "tenant.moved", "tenant.reactivated",
        "tenant.suspended", "tenant.updated"]
    assert changed["Pattern"]["detail"]["environment"] == ["EnvironmentSlot"]

    deployed = events["Deployed"]
    assert "EventBusName" not in deployed  # CloudFormation's events are on the default bus
    assert deployed["Pattern"] == {
        "source": ["aws.cloudformation"], "detail-type": ["CloudFormation Stack Status Change"],
        "detail": {"stack-id": ["AWS::StackId"],
                   "status-details": {"status": ["CREATE_COMPLETE", "UPDATE_COMPLETE"]}}}
    assert events["EveryTenant"]["Schedule"] == "rate(15 minutes)"


def test_the_function_can_do_nothing_but_ask_porth():
    properties = _function()
    (policy,) = properties["Policies"]
    (statement,) = policy["Statement"]
    assert statement["Action"] == "lambda:InvokeFunction"
    assert statement["Resource"].endswith(":function:porth-${PorthBranch}-app-groups")
    assert properties["Environment"]["Variables"]["PORTH_APP_GROUPS_FUNCTION"] == \
        "porth-${PorthBranch}-app-groups"
    assert tg.NAMESPACE == json.loads(
        (ROOT / "deploy" / "sample-app" / "permissions.json").read_text())["namespace"]
