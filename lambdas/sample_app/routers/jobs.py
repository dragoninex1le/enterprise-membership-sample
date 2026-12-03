"""Background jobs on Step Functions.

POST starts one; the two GETs read the list and one job. The worker is
``sample_app_jobs``, and the state machine is template.yml's ``JobsStateMachine``.
"""
from __future__ import annotations

import json
import logging
import os
import uuid
from functools import lru_cache
from typing import Annotated

import boto3
from fastapi import APIRouter, Depends, HTTPException
from porth_common.context import PersistedContext, ScopeRefusedError
from pydantic import BaseModel, Field

from ..dependencies import author, porth, require_permission
from ..director import SampleAppDirector
from ..jobs import view

log = logging.getLogger(__name__)

STATE_MACHINE_ARN = os.environ.get("JOBS_STATE_MACHINE_ARN", "")

router = APIRouter(prefix="/sample/jobs", tags=["jobs"])


class NewJob(BaseModel):
    #: 0 is allowed on purpose: a set holding one is a job that fails.
    numbers: list[Annotated[int, Field(ge=0, le=1_000_000)]] = Field(min_length=1, max_length=200)
    pause_seconds: int = Field(default=0, ge=0, le=1000)


@lru_cache(maxsize=1)
def _step_functions():
    # The function's own role, not the request's narrowed credentials: being
    # allowed to start this state machine is a property of the function.
    return boto3.client("stepfunctions")


@router.post("", status_code=202, dependencies=[Depends(require_permission("jobs.run"))])
def run_job(body: NewJob, director: SampleAppDirector = Depends(porth)) -> dict:
    # The context first, so a caller whose work cannot be persisted (a platform
    # operator) leaves no row and no job number behind.
    try:
        context = PersistedContext.from_director(director)
    except ScopeRefusedError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    row = director.jobs.create(
        numbers=body.numbers,
        pause_seconds=body.pause_seconds,
        created_by=author(director),
        created_by_name=director._raw_context.get("user_display_name")
        or director._raw_context.get("user_email") or "",
        trace_id=context.trace_id,
    )
    number = row["number"]
    try:
        # StartExecution is the write that makes the context trusted: the worker
        # reads it from $$.Execution.Input, which nothing else writes.
        started = _step_functions().start_execution(
            stateMachineArn=STATE_MACHINE_ARN,
            name=f"job-{number}-{uuid.uuid4().hex}",
            input=json.dumps({"porthContext": context.to_item(), "job_number": number}),
        )
    except Exception as exc:  # noqa: BLE001 - whatever it was, the job is not running
        log.exception("sample_app.job_not_started job=%s tenant_id=%s", number, director.tenant_id)
        director.jobs.fail(number, error=type(exc).__name__,
                           message="the state machine could not be started")
        raise HTTPException(status_code=502, detail=f"Job {number} could not be started") from exc

    log.info("sample_app.job_started job=%s size=%s tenant_id=%s trace_id=%s execution=%s",
             number, len(body.numbers), director.tenant_id, context.trace_id,
             started["executionArn"].rsplit(":", 1)[-1])
    return view(row)


@router.get("", dependencies=[Depends(require_permission("jobs.read"))])
def list_jobs(director: SampleAppDirector = Depends(porth)) -> list[dict]:
    return [view(row) for row in director.jobs.list()]


@router.get("/{number}", dependencies=[Depends(require_permission("jobs.read"))])
def read_job(number: int, director: SampleAppDirector = Depends(porth)) -> dict:
    row = director.jobs.get(number)
    if row is None:
        raise HTTPException(status_code=404, detail=f"no job {number}")
    return view(row, numbers=True)
