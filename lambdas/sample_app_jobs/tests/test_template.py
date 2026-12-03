"""What makes a job's context trustworthy lives in template.yml."""
import pytest

from ffug.tests.test_template_isolation import actions, statements
from ffug.tests.test_template_isolation import resources, template  # noqa: F401 - fixtures

TASKS = ("Start", "Chunk", "Complete", "MarkFailed")


@pytest.fixture
def states(resources):  # noqa: F811
    return resources["JobsStateMachine"]["Properties"]["Definition"]["States"]


@pytest.mark.parametrize("name", TASKS)
def test_every_step_takes_its_context_from_the_execution_input(states, name):
    payload = states[name]["Parameters"]["Payload"]
    assert payload["porthContext.$"] == "$$.Execution.Input.porthContext"
    assert payload["job_number.$"] == "$$.Execution.Input.job_number"
    assert payload["execution.$"] == "$$.Execution.Id"


@pytest.mark.parametrize("name", TASKS)
def test_a_refused_context_is_never_retried(states, name):
    retried = {e for r in states[name]["Retry"] for e in r["ErrorEquals"]}
    assert retried and all(e.startswith("Lambda.") for e in retried)
    assert states[name]["Catch"][0] == {
        "ErrorEquals": ["PorthContextRefused"], "ResultPath": "$.error", "Next": "Refused"}


@pytest.mark.parametrize("name", ("Start", "Chunk", "Complete"))
def test_any_other_failure_marks_the_job_failed(states, name):
    assert states[name]["Catch"][1]["ErrorEquals"] == ["States.ALL"]
    assert states[name]["Catch"][1]["Next"] == "MarkFailed"
    assert states["MarkFailed"]["Next"] == "Failed"


def test_every_transition_lands_on_a_state(resources, states):  # noqa: F811
    targets = {resources["JobsStateMachine"]["Properties"]["Definition"]["StartAt"]}
    for state in states.values():
        targets |= {state.get("Next"), state.get("Default")}
        targets |= {c["Next"] for c in state.get("Choices", []) + state.get("Catch", [])}
    assert targets - {None} == set(states)


def test_only_the_api_function_can_start_a_job(resources):  # noqa: F811
    starters = []
    for name, resource in resources.items():
        for policy in resource.get("Properties", {}).get("Policies", []):
            if "StartExecution" in str(policy):
                starters.append(name)
    assert starters == ["SampleAppFunction"]


def test_the_worker_reaches_no_data_but_through_narrowing(resources):  # noqa: F811
    role = resources["JobsWorkerFunctionRole"]
    assert set(actions(role)) == {"sts:AssumeRole", "ssm:GetParameter"}
    assert [s["Resource"] for s in statements(role) if s["Action"] == "sts:AssumeRole"] == [
        {"GetAtt": "SampleAppTenantRole.Arn"}]


def test_the_settings_grant_is_read_only_on_the_settings_table(resources):  # noqa: F811
    policy = resources["SettingsReadAccess"]["Properties"]
    (statement,) = policy["PolicyDocument"]["Statement"]
    assert set(statement["Action"]) == {"dynamodb:Query", "dynamodb:BatchGetItem", "dynamodb:GetItem"}
    assert all("${SettingsTableName}" in r["Sub"] for r in statement["Resource"])


def test_every_function_given_the_settings_table_can_read_it(resources):  # noqa: F811
    readers = {r["Ref"] for r in resources["SettingsReadAccess"]["Properties"]["Roles"]}
    for name, resource in resources.items():
        env = resource.get("Properties", {}).get("Environment", {}).get("Variables", {})
        if resource["Type"] == "AWS::Serverless::Function" and "ESTYN_SETTINGS_TABLE" in env:
            assert f"{name}Role" in readers, name
