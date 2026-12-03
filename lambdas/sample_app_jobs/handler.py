"""The jobs worker: one Lambda, one step of a job per invocation.

Step Functions calls it with ``{"step", "porthContext", "job_number", ...}``.
``porthContext`` and ``job_number`` come from ``$$.Execution.Input``, which only
StartExecution writes. Every step builds its own Director from that context, so a
step that runs after a long pause runs on fresh credentials for the job's tenant.
The role has no table access of its own.

A failed job says so three times: the ``job_failed`` line below (ERROR, one per
failed job), the Lambda's ``Errors`` metric (the exception escapes), and the state
machine's ``ExecutionsFailed``.
"""
from __future__ import annotations

import json
import logging
import os
from typing import Any

from porth_common.director import Director
from porth_common.director.step_functions import task_director
from porth_common.protocols.cloud_clients import DOCUMENT_STORE

from sample_app.jobs import CHUNK_SIZE, DIVIDEND, RUNNING, JobNotStartable, JobsRepository
from sample_app.repository import TABLE_NAME

log = logging.getLogger(__name__)
log.setLevel(os.environ.get("SAMPLE_APP_LOG_LEVEL", "INFO"))
logging.getLogger("porth_common").setLevel(os.environ.get("PORTH_COMMON_LOG_LEVEL", "INFO"))


class JobDirector(Director):
    """The job's tenant, narrowed, plus its jobs. Narrowed at construction, so a
    failure to narrow is raised here and not at the first read."""

    SERVICE_ID = "ffug"
    RESOURCES = (DOCUMENT_STORE,)

    @property
    def jobs(self) -> JobsRepository:
        return JobsRepository(
            self.table(TABLE_NAME), environment=self.environment, tenant_id=self.tenant_id
        )


def _start(director: JobDirector, event: dict[str, Any]) -> dict[str, Any]:
    number = event["job_number"]
    row = director.jobs.start(number, execution=event["execution"])
    log.info(json.dumps({"event": "job_running", "job": number, "size": int(row["size"]),
                         **_scope(director)}))
    return {"size": int(row["size"])}


def _chunk(director: JobDirector, event: dict[str, Any]) -> dict[str, Any]:
    """Count the next CHUNK_SIZE numbers and save the place."""
    number = event["job_number"]
    row = director.jobs.get(number)
    if row is None or row["status"] != RUNNING:
        raise JobNotStartable(f"job {number} is not running")

    numbers, found = [int(n) for n in row["numbers"]], int(row["count"])
    count, total = found, float(row["total"])
    try:
        for value in numbers[found:found + CHUNK_SIZE]:
            total += DIVIDEND / value
            count += 1
    finally:
        # Also when the calculation failed: the row shows how far it got.
        saved = count == found or director.jobs.save_progress(
            number, expected_count=found, count=count, total=total
        )
    if not saved:
        # Another attempt at this step got there first. Its place is the place.
        count = int((director.jobs.get(number) or row)["count"])
    return {
        "done": count >= len(numbers),
        # Once, after the first chunk.
        "wait_seconds": int(row["pause_seconds"]) if found == 0 else 0,
    }


def _complete(director: JobDirector, event: dict[str, Any]) -> dict[str, Any]:
    number = event["job_number"]
    row = director.jobs.complete(number)
    log.info(json.dumps({"event": "job_done", "job": number, "count": int(row["count"]),
                         "total": row["total"], **_scope(director)}))
    return {"count": int(row["count"]), "total": row["total"]}


def _fail(director: JobDirector, event: dict[str, Any]) -> dict[str, Any]:
    number, error = event["job_number"], event["error"]
    message = _message(event.get("cause", ""))
    row = director.jobs.fail(number, error=error, message=message, execution=event["execution"])
    if row is None:
        # Finished, or another execution's job: not this execution's to fail.
        log.warning(json.dumps({"event": "job_failure_ignored", "job": number, "error": error,
                                **_scope(director)}))
        return {"failed": False}
    log.error(json.dumps({"event": "job_failed", "job": number, "error": error,
                          "message": message, "position": int(row["error_position"]),
                          **_scope(director)}))
    return {"failed": True}


_STEPS = {"start": _start, "chunk": _chunk, "complete": _complete, "fail": _fail}


def handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
    step = _STEPS[event["step"]]
    director = task_director(event, director_cls=JobDirector, runtime_context=context)
    return step(director, event)


def _scope(director: JobDirector) -> dict[str, str]:
    return {"tenant_id": director.tenant_id, "environment": director.environment,
            "trace_id": director.trace_id}


def _message(cause: str) -> str:
    """The exception's message, out of the JSON Step Functions passes as Cause."""
    try:
        return str(json.loads(cause).get("errorMessage", ""))
    except (ValueError, AttributeError):
        return cause
