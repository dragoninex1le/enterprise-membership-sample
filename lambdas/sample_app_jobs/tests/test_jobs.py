"""Jobs, from the API's POST to the worker's last step.

The rows are real DynamoDB rows (moto) through porth-common's own DocumentTable,
because what is being tested is mostly condition expressions. The Director is the
one thing stood in for: narrowing is IAM's, asserted against the template below.
"""
import json
import logging
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import boto3
import pytest
from fastapi import FastAPI
from moto import mock_aws
from porth_common.director.step_functions import PorthContextRefused
from porth_common.providers.aws.document_table import DocumentTable
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.testclient import TestClient

from sample_app.director import SampleAppDirector
from sample_app.jobs import STALLED_AFTER, JobNotStartable, JobsRepository, view
from sample_app.routers import jobs as api
from sample_app_jobs import handler as worker

ENV, TENANT = "porth-dau", "acme"
EXECUTION = "arn:aws:states:us-east-1:1:execution:ems-jobs-porth-dau:job-1-abc"


@pytest.fixture
def table(monkeypatch):
    for key in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        monkeypatch.setenv(key, "testing")
    with mock_aws():
        client = boto3.client("dynamodb", region_name="us-east-1")
        client.create_table(
            TableName="app",
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"},
                       {"AttributeName": "sk", "KeyType": "RANGE"}],
            AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"},
                                  {"AttributeName": "sk", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        yield DocumentTable(client, "app")


def repo(table, tenant=TENANT):
    return JobsRepository(table, environment=ENV, tenant_id=tenant)


@pytest.fixture
def jobs(table):
    return repo(table)


@pytest.fixture
def step(monkeypatch, jobs):
    """Run one step of a job, as the state machine would."""
    director = SimpleNamespace(jobs=jobs, tenant_id=TENANT, environment=ENV, trace_id="t-1")
    monkeypatch.setattr(worker, "task_director", lambda *_a, **_k: director)

    def run(name, number, **extra):
        return worker.handler(
            {"step": name, "porthContext": {}, "job_number": number, "execution": EXECUTION, **extra}
        )

    return run


def new_job(jobs, numbers, pause=0):
    return jobs.create(numbers=numbers, pause_seconds=pause, created_by="u-1", trace_id="t-1")["number"]


# --- rows ---------------------------------------------------------------------


def test_numbers_start_at_one_in_each_tenant(table):
    assert [new_job(repo(table), [1]) for _ in range(3)] == [1, 2, 3]
    assert new_job(repo(table, "other"), [1]) == 1


def test_a_tenant_sees_only_its_own_jobs(table):
    new_job(repo(table), [1])
    assert repo(table, "other").list() == []
    assert repo(table, "other").get(1) is None


def test_the_list_is_newest_first(jobs):
    for _ in range(11):
        new_job(jobs, [1])
    assert [int(r["number"]) for r in jobs.list()] == list(range(11, 0, -1))


def test_an_update_never_creates_a_job(jobs):
    with pytest.raises(JobNotStartable):
        jobs.start(9, execution=EXECUTION)
    assert jobs.fail(9, error="X", message="") is None
    assert jobs.list() == []


# --- the worker ---------------------------------------------------------------


def test_a_job_counts_every_number_in_chunks_of_ten(jobs, step):
    numbers = list(range(1, 41))
    n = new_job(jobs, numbers)
    step("start", n)
    places = []
    while True:
        out = step("chunk", n)
        places.append(int(jobs.get(n)["count"]))
        if out["done"]:
            break
    step("complete", n)

    row = view(jobs.get(n))
    assert places == [10, 20, 30, 40]
    assert (row["status"], row["count"], row["size"]) == ("done", 40, 40)
    assert row["total"] == pytest.approx(sum(1000 / v for v in numbers))


def test_a_zero_fails_the_job_at_that_number_and_keeps_what_was_counted(jobs, step, caplog):
    numbers = [4] * 17 + [0] + [4] * 22
    n = new_job(jobs, numbers)
    step("start", n)
    assert step("chunk", n)["done"] is False
    with pytest.raises(ZeroDivisionError) as raised:
        step("chunk", n)

    with caplog.at_level(logging.ERROR):
        step("fail", n, error="ZeroDivisionError",
             cause=json.dumps({"errorMessage": str(raised.value), "errorType": "ZeroDivisionError"}))

    row = view(jobs.get(n))
    assert (row["status"], row["count"], row["error"], row["error_position"]) == (
        "failed", 17, "ZeroDivisionError", 18)
    assert row["total"] == 17 * 250
    line = json.loads(caplog.records[-1].getMessage())
    assert line == {
        "event": "job_failed", "job": n, "error": "ZeroDivisionError",
        "message": "division by zero",
        "position": 18, "tenant_id": TENANT, "environment": ENV, "trace_id": "t-1",
    }


def test_the_same_execution_may_start_a_job_again_and_another_may_not(jobs, step):
    n = new_job(jobs, [1])
    step("start", n)
    step("start", n)
    with pytest.raises(JobNotStartable):
        jobs.start(n, execution="another")


def test_another_execution_cannot_fail_a_running_job(jobs, step):
    n = new_job(jobs, [1])
    step("start", n)
    assert jobs.fail(n, error="X", message="", execution="another") is None
    assert jobs.get(n)["status"] == "running"


def test_a_finished_job_cannot_be_started_or_failed(jobs, step):
    n = new_job(jobs, [1])
    step("start", n), step("chunk", n), step("complete", n)
    with pytest.raises(JobNotStartable):
        step("start", n)
    assert step("fail", n, error="States.Timeout", cause="") == {"failed": False}
    assert jobs.get(n)["status"] == "done"


def test_a_repeated_save_cannot_count_twice(jobs, step):
    n = new_job(jobs, [1] * 30)
    step("start", n)
    assert jobs.save_progress(n, expected_count=0, count=10, total=1.0) is True
    assert jobs.save_progress(n, expected_count=0, count=10, total=1.0) is False
    assert int(jobs.get(n)["count"]) == 10


def test_a_step_beaten_to_the_save_reports_the_place_that_was_saved(jobs, step, monkeypatch):
    n = new_job(jobs, [1] * 10)
    step("start", n)
    real = jobs.save_progress

    def beaten(number, **kwargs):
        real(number, **kwargs)
        return False

    monkeypatch.setattr(jobs, "save_progress", beaten)
    assert step("chunk", n)["done"] is True


def test_the_pause_comes_once_after_the_first_chunk(jobs, step):
    n = new_job(jobs, [1] * 30, pause=960)
    step("start", n)
    assert [step("chunk", n)["wait_seconds"] for _ in range(3)] == [960, 0, 0]


def test_a_refused_context_is_not_caught_here(monkeypatch):
    def refuse(*_a, **_k):
        raise PorthContextRefused("malformed", "no tenant")

    monkeypatch.setattr(worker, "task_director", refuse)
    with pytest.raises(PorthContextRefused):
        worker.handler({"step": "chunk", "job_number": 1})


# --- what the page reads ------------------------------------------------------


def test_a_job_left_running_past_the_executions_limit_shows_as_stalled(jobs, step):
    n = new_job(jobs, [1])
    step("start", n)
    row = jobs.get(n)
    started = datetime.fromisoformat(row["started_at"])
    assert view(row, now=started + STALLED_AFTER - timedelta(seconds=1))["status"] == "running"
    assert view(row, now=started + STALLED_AFTER + timedelta(seconds=1))["status"] == "stalled"


def test_a_finished_job_is_never_stalled(jobs, step):
    n = new_job(jobs, [1])
    step("start", n), step("chunk", n), step("complete", n)
    later = datetime.now(timezone.utc) + timedelta(days=3)
    assert view(jobs.get(n), now=later)["status"] == "done"


# --- the API ------------------------------------------------------------------


def director(jobs, *, permissions="jobs.read,jobs.run", tenant=TENANT):
    built = SampleAppDirector({"requestContext": {"authorizer": {"lambda": {
        "tenant_id": tenant, "environment": ENV, "user_id": "u-1", "roles": "controller",
        "user_email": "sam@example.com", "permissions": permissions,
    }}}})
    built._jobs = jobs
    return built


@pytest.fixture
def states(monkeypatch):
    client = MagicMock()
    client.start_execution.return_value = {"executionArn": EXECUTION}
    monkeypatch.setattr(api, "_step_functions", lambda: client)
    return client


def client_for(built):
    app = FastAPI()

    class Inject(BaseHTTPMiddleware):
        async def dispatch(self, request, call_next):
            request.state.director = built
            return await call_next(request)

    app.add_middleware(Inject)
    app.include_router(api.router)
    return TestClient(app)


def test_running_a_job_writes_the_row_and_starts_the_execution(jobs, states):
    response = client_for(director(jobs)).post(
        "/sample/jobs", json={"numbers": [1, 2, 3], "pause_seconds": 5})

    assert response.status_code == 202
    assert (response.json()["number"], response.json()["status"]) == (1, "queued")
    assert response.json()["created_by_name"] == "sam@example.com"
    sent = states.start_execution.call_args.kwargs
    body = json.loads(sent["input"])
    # The execution carries the context and the number; the numbers stay on the row.
    assert set(body) == {"porthContext", "job_number"}
    assert (body["porthContext"]["tenant_id"], body["porthContext"]["environment"]) == (TENANT, ENV)
    assert body["porthContext"]["trace_id"] == jobs.get(1)["trace_id"]
    assert sent["name"].startswith("job-1-")


def test_an_execution_that_cannot_start_fails_the_job(jobs, states):
    states.start_execution.side_effect = RuntimeError("AccessDenied")
    assert client_for(director(jobs)).post("/sample/jobs", json={"numbers": [1]}).status_code == 502
    row = view(jobs.get(1))
    assert (row["status"], row["error"], row["error_position"]) == ("failed", "RuntimeError", None)


def test_a_platform_operator_is_refused_before_anything_is_written(jobs, states):
    built = director(jobs, tenant="platform")
    assert client_for(built).post("/sample/jobs", json={"numbers": [1]}).status_code == 403
    assert jobs.list() == []
    states.start_execution.assert_not_called()


@pytest.mark.parametrize("body", [
    {"numbers": []}, {"numbers": [1] * 201}, {"numbers": [-1]}, {"numbers": ["x"]},
    {"numbers": [1], "pause_seconds": 1001}, {"numbers": [1], "pause_seconds": -1},
])
def test_a_set_that_is_not_one_to_200_numbers_is_refused(jobs, states, body):
    assert client_for(director(jobs)).post("/sample/jobs", json=body).status_code == 422
    assert jobs.list() == []


def test_reading_needs_jobs_read_and_running_needs_jobs_run(jobs, states):
    reader = client_for(director(jobs, permissions="jobs.read"))
    assert reader.post("/sample/jobs", json={"numbers": [1]}).status_code == 403
    assert reader.get("/sample/jobs").json() == []
    assert client_for(director(jobs, permissions="")).get("/sample/jobs").status_code == 403


def test_one_job_shows_its_numbers_and_a_missing_one_is_404(jobs, states):
    api_client = client_for(director(jobs))
    api_client.post("/sample/jobs", json={"numbers": [7, 0]})
    assert api_client.get("/sample/jobs/1").json()["numbers"] == [7, 0]
    assert "numbers" not in api_client.get("/sample/jobs").json()[0]
    assert api_client.get("/sample/jobs/2").status_code == 404
