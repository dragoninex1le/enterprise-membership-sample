"""The Step Functions carrier: what `hash_sfn` starts, and what each task does.

The properties, as on the queue:

* **the envelope never rides the execution** - what is started is a context;
* **every task reads the context from $$.Execution.Input**, which only
  StartExecution writes, never from the state a previous task produced;
* **a refusal is named for the state machine** and is caught, never retried.
"""

import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest
import yaml

from ffug import handler as h
from ffug import salt
from ffug import sfn_task as t
from ffug.tests.test_handler import (  # noqa: F401
    ACME_PRIME,
    GLOBEX_PRIME,
    call,
    porth,
    table,
    verified_context,
)

TEMPLATE = Path(__file__).resolve().parents[3] / "template.yml"


@pytest.fixture
def states(monkeypatch):
    client = MagicMock()
    client.start_execution.return_value = {
        "executionArn": "arn:aws:states:us-east-1:1:execution:ems-ffug-hash-x:abc"
    }
    monkeypatch.setattr(h, "STATE_MACHINE_ARN", "arn:aws:states:us-east-1:1:stateMachine:ems-ffug-hash-x")
    monkeypatch.setattr(h, "_states", lambda: client)
    return client


def _started(states):
    return json.loads(states.start_execution.call_args[1]["input"])


# --- the ingress ---------------------------------------------------------------


def test_the_execution_input_carries_a_context_and_no_envelope(porth, table, states):
    result = call("hash_sfn", document={"amount": 1})

    assert result["ok"] is True and result["status"] == "started"
    body = json.dumps(_started(states))
    for forbidden in ("porth_context", "token", "signature", "envelope"):
        assert forbidden not in body, f"{forbidden!r} reached the execution input"


def test_the_started_context_restores_to_the_verified_tenant(porth, table, states):
    from porth_common.context import PersistedContext

    call("hash_sfn", document={"amount": 1})
    restored = PersistedContext.restore(_started(states)["porthContext"])

    assert (restored.environment, restored.tenant_id) == ("prod", "acme")


def test_the_wait_and_probe_are_passed_through(porth, table, states):
    call("hash_sfn", document=1, wait_seconds=960, foreign_tenant="globex")
    started = _started(states)
    assert started["wait_seconds"] == 960
    assert started["foreign_tenant"] == "globex"


@pytest.mark.parametrize("wait", [-1, 1801, "soon"])
def test_a_wait_out_of_range_is_refused_and_starts_nothing(porth, table, states, wait):
    result = call("hash_sfn", document=1, wait_seconds=wait)
    assert result["ok"] is False and result["error"]["code"] == "bad_wait"
    assert not states.start_execution.called


def test_no_state_machine_is_a_refusal_not_a_dropped_request(porth, table, monkeypatch):
    monkeypatch.setattr(h, "STATE_MACHINE_ARN", "")
    result = call("hash_sfn", document=1)
    assert result["error"]["code"] == "state_machine_unavailable"


def test_an_inactive_tenant_is_refused_at_the_door(porth, table, states):
    porth.tenant_is(status="suspended")
    result = call("hash_sfn", document=1)
    assert result["ok"] is False
    assert not states.start_execution.called


# --- the task ------------------------------------------------------------------


class _Batch:
    """PerRecordDirectors, faked at its boundary as the worker tests fake it."""

    def __init__(self, scoped=None, refusal=None):
        self._scoped = scoped
        self.refusals = (refusal,) if refusal else ()

    def __call__(self, items, **kwargs):
        self.items = items
        self.kwargs = kwargs
        return self

    def __iter__(self):
        return iter([self._scoped] if self._scoped else [])


def _director(tenant, table):
    credentials = MagicMock(environment="prod", tenant_id=tenant, identity=f"prod/{tenant}#1",
                            expires_at=1_900_000_000)
    director = MagicMock(environment="prod", tenant_id=tenant, async_trace_id="trace-1")
    director.credentials.return_value = credentials
    director.table = table
    return director


def _event(step="hash", **extra):
    return {
        "step": step,
        "porthContext": {"environment": "prod", "tenant_id": "acme", "trace_id": "trace-1"},
        "document": {"amount": 1},
        **extra,
    }


def test_a_task_hashes_under_its_own_tenant(monkeypatch, table):
    table.get_item.return_value = {"Item": {"status": "active", "prime": ACME_PRIME}}
    batch = _Batch(scoped=MagicMock(director=_director("acme", table)))
    monkeypatch.setattr(t, "PerRecordDirectors", batch)

    result = t.handler(_event())

    assert batch.kwargs["director_cls"] is h.FfugDirector
    assert batch.kwargs["context_of"](_event())["tenant_id"] == "acme"
    assert result["tenant_id"] == "acme"
    assert result["trace_id"] == "trace-1"
    assert result["digest"] == salt.digest(ACME_PRIME, {"amount": 1})
    assert result["credential"]["scope"] == "prod/acme"
    assert result["foreign_probe"] == "skipped"


def test_the_foreign_read_is_refused(monkeypatch, table):
    def get_item(Key):
        if "globex" in Key["pk"]:
            raise Exception("An error occurred (AccessDeniedException) when calling GetItem")
        return {"Item": {"status": "active", "prime": ACME_PRIME}}

    table.get_item.side_effect = get_item
    monkeypatch.setattr(t, "PerRecordDirectors", _Batch(scoped=MagicMock(director=_director("acme", table))))

    assert t.handler(_event(foreign_tenant="globex"))["foreign_probe"] == "denied"


def test_a_foreign_read_that_succeeds_is_reported_as_the_breach(monkeypatch, table):
    table.get_item.return_value = {"Item": {"status": "active", "prime": ACME_PRIME}}
    monkeypatch.setattr(t, "PerRecordDirectors", _Batch(scoped=MagicMock(director=_director("acme", table))))

    assert t.handler(_event(foreign_tenant="globex"))["foreign_probe"] == "ALLOWED"


def test_the_complete_step_checks_it_agrees_with_the_first(monkeypatch, table):
    table.get_item.return_value = {"Item": {"status": "active", "prime": ACME_PRIME}}
    monkeypatch.setattr(t, "PerRecordDirectors", _Batch(scoped=MagicMock(director=_director("acme", table))))
    first = salt.digest(ACME_PRIME, {"amount": 1})

    assert t.handler(_event("complete", first_digest=first))["agrees_with_first"] is True
    assert t.handler(_event("complete", first_digest="nope"))["agrees_with_first"] is False


def test_a_refused_context_raises_the_name_the_state_machine_catches(monkeypatch):
    refusal = MagicMock(reason_code="malformed_context", detail="bad", tenant_id="", trace_id="")
    monkeypatch.setattr(t, "PerRecordDirectors", _Batch(refusal=refusal))

    with pytest.raises(t.PorthContextRefused):
        t.handler(_event())


def test_a_tenant_gone_since_the_start_raises_its_own_name(monkeypatch, table):
    table.get_item.return_value = {"Item": {"status": "suspended", "prime": ACME_PRIME}}
    monkeypatch.setattr(t, "PerRecordDirectors", _Batch(scoped=MagicMock(director=_director("acme", table))))

    with pytest.raises(t.TenantNotActive):
        t.handler(_event())


def test_an_unknown_step_is_refused(monkeypatch):
    with pytest.raises(ValueError):
        t.handler(_event("other"))


# --- the template ----------------------------------------------------------------


class _Loader(yaml.SafeLoader):
    pass


for _tag in ("!Ref", "!Sub", "!GetAtt", "!If", "!Select", "!Split", "!Not", "!Equals",
             "!And", "!Or", "!Join", "!FindInMap", "!ImportValue", "!Condition"):
    _Loader.add_constructor(_tag, lambda loader, node: (
        loader.construct_sequence(node) if isinstance(node, yaml.SequenceNode)
        else loader.construct_scalar(node) if isinstance(node, yaml.ScalarNode)
        else loader.construct_mapping(node)
    ))


@pytest.fixture(scope="module")
def resources():
    return yaml.load(TEMPLATE.read_text(), Loader=_Loader)["Resources"]


def _task_payloads(resources):
    states = resources["FfugHashStateMachine"]["Properties"]["Definition"]["States"]
    return {name: s["Parameters"]["Payload"] for name, s in states.items() if s["Type"] == "Task"}


def test_every_task_reads_its_context_from_the_execution_input(resources):
    payloads = _task_payloads(resources)
    assert payloads, "the state machine has no tasks"
    for name, payload in payloads.items():
        assert payload.get("porthContext.$") == "$$.Execution.Input.porthContext", name


def test_no_task_retries_every_error(resources):
    states = resources["FfugHashStateMachine"]["Properties"]["Definition"]["States"]
    for name, state in states.items():
        for rule in state.get("Retry", []):
            assert "States.ALL" not in rule["ErrorEquals"], name
            assert "PorthContextRefused" not in rule["ErrorEquals"], name


def test_every_task_catches_a_refused_context(resources):
    states = resources["FfugHashStateMachine"]["Properties"]["Definition"]["States"]
    for name, state in states.items():
        if state["Type"] == "Task":
            caught = [e for rule in state.get("Catch", []) for e in rule["ErrorEquals"]]
            assert "PorthContextRefused" in caught, name


def _grants(role, action):
    out = []
    for policy in role["Properties"].get("Policies", []):
        for statement in policy["PolicyDocument"]["Statement"]:
            if not isinstance(statement, dict):
                continue
            actions = statement.get("Action")
            actions = actions if isinstance(actions, list) else [actions]
            if action in actions:
                out.append(statement)
    return out


def test_only_the_ingress_may_start_an_execution(resources):
    roles = {name: r for name, r in resources.items() if r["Type"] == "AWS::IAM::Role"}
    holders = sorted(name for name, role in roles.items() if _grants(role, "states:StartExecution"))
    assert holders == ["FfugFunctionRole"]


def test_the_task_role_has_no_data_access_of_its_own(resources):
    role = resources["FfugSfnTaskFunctionRole"]
    for policy in role["Properties"]["Policies"]:
        for statement in policy["PolicyDocument"]["Statement"]:
            actions = statement["Action"] if isinstance(statement["Action"], list) else [statement["Action"]]
            assert not any(a.startswith(("dynamodb:", "kms:", "lambda:")) for a in actions)
