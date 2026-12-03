"""Background jobs: one row per job, numbered from 1 in each tenant.

A job counts a set of numbers on Step Functions (``ems-jobs-{slot}``). The numbers
and the progress live on the row; the execution carries only the job's number and
the Porth context, so nothing that flows between states can change what a job does.

Both Directors that reach these rows (the API's and the worker's) build this
repository for one tenant in one environment, as SampleAppRepository does. No
method takes a tenant.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from boto3.dynamodb.conditions import Key

from .repository import ScopeMissingError, _conditional_check_failed

QUEUED, RUNNING, DONE, FAILED = "queued", "running", "done", "failed"

#: Not a stored status. A job that has been queued or running for longer than an
#: execution can live (the state machine's 30-minute limit) is not coming back.
STALLED = "stalled"
STALLED_AFTER = timedelta(minutes=35)

#: Numbers counted by one step of the state machine.
CHUNK_SIZE = 10
#: What each number is divided into. A 0 is the impossible calculation.
DIVIDEND = 1000

LIST_LIMIT = 50


class JobNotStartable(Exception):
    """The job is missing, finished, or already running in another execution."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _job_key(number: int) -> str:
    # Zero-padded, so newest first is a descending query.
    return f"JOB#{number:08d}"


class JobsRepository:
    """This tenant's jobs."""

    def __init__(self, table: Any, *, environment: str, tenant_id: str) -> None:
        if not environment or not tenant_id:
            raise ScopeMissingError(
                f"jobs need both an environment and a tenant; got "
                f"environment={environment!r} tenant_id={tenant_id!r}"
            )
        self.table = table
        self.partition = f"ENV#{environment}#TENANT#{tenant_id}"

    # -- the API's half --------------------------------------------------------

    def create(self, *, numbers: list[int], pause_seconds: int, created_by: str,
               trace_id: str, created_by_name: str = "") -> dict:
        row = {
            "pk": self.partition,
            "number": self._next_number(),
            "status": QUEUED,
            "numbers": list(numbers),
            "size": len(numbers),
            "pause_seconds": pause_seconds,
            "count": 0,
            # A string: DynamoDB refuses floats, and the sum is float arithmetic.
            "total": "0.0",
            "created_by": created_by,
            "created_by_name": created_by_name,
            "created_at": _now().isoformat(),
            "trace_id": trace_id,
        }
        row["sk"] = _job_key(row["number"])
        self.table.put_item(Item=row, ConditionExpression="attribute_not_exists(pk)")
        return row

    def list(self, limit: int = LIST_LIMIT) -> list[dict]:
        """Newest first."""
        response = self.table.query(
            KeyConditionExpression=Key("pk").eq(self.partition) & Key("sk").begins_with("JOB#"),
            ScanIndexForward=False,
            Limit=limit,
        )
        return response.get("Items", [])

    def get(self, number: int) -> dict | None:
        return self.table.get_item(
            Key={"pk": self.partition, "sk": _job_key(number)}, ConsistentRead=True
        ).get("Item")

    # -- the worker's half -----------------------------------------------------

    def start(self, number: int, *, execution: str) -> dict:
        """queued -> running, once. The same execution asking again is a retry."""
        try:
            return self._update(
                number,
                "SET #s = :running, #e = :execution, started_at = if_not_exists(started_at, :now)",
                "#s = :queued OR (#s = :running AND #e = :execution)",
                {"#s": "status", "#e": "execution"},
                {":running": RUNNING, ":queued": QUEUED, ":execution": execution,
                 ":now": _now().isoformat()},
            )
        except Exception as exc:
            if _conditional_check_failed(exc):
                raise JobNotStartable(
                    f"job {number} is missing, finished, or running in another execution"
                ) from exc
            raise

    def save_progress(self, number: int, *, expected_count: int, count: int,
                      total: float) -> bool:
        """Move the job's place, from where this step found it. False when another
        attempt already moved it, so a retried step cannot count a number twice."""
        try:
            self._update(
                number,
                "SET #c = :count, #t = :total",
                "#s = :running AND #c = :expected",
                {"#s": "status", "#c": "count", "#t": "total"},
                {":running": RUNNING, ":expected": expected_count, ":count": count,
                 ":total": repr(total)},
            )
            return True
        except Exception as exc:
            if _conditional_check_failed(exc):
                return False
            raise

    def complete(self, number: int) -> dict:
        return self._update(
            number,
            "SET #s = :done, finished_at = if_not_exists(finished_at, :now)",
            "#s = :running OR #s = :done",
            {"#s": "status"},
            {":done": DONE, ":running": RUNNING, ":now": _now().isoformat()},
        )

    def fail(self, number: int, *, error: str, message: str,
             execution: str | None = None) -> dict | None:
        """Mark it failed, where it stopped. None when it is finished, or is another
        execution's job.

        ``execution=None`` is a job that never got one: it stopped at no number."""
        values = {":failed": FAILED, ":error": error, ":message": message[:500],
                  ":now": _now().isoformat(), ":queued": QUEUED}
        names = {"#s": "status", "#err": "error", "#e": "execution"}
        expression = ("SET #s = :failed, #err = :error, error_message = :message, "
                      "finished_at = if_not_exists(finished_at, :now)")
        condition = "#s = :queued AND attribute_not_exists(#e)"
        if execution is not None:
            values |= {":running": RUNNING, ":execution": execution, ":one": 1}
            names |= {"#c": "count"}
            expression += ", error_position = #c + :one"
            condition = f"({condition}) OR (#s = :running AND #e = :execution)"
        try:
            return self._update(number, expression, condition, names, values)
        except Exception as exc:
            if _conditional_check_failed(exc):
                return None
            raise

    # -- internals -------------------------------------------------------------

    def _next_number(self) -> int:
        response = self.table.update_item(
            Key={"pk": self.partition, "sk": "COUNTER#JOB"},
            UpdateExpression="ADD #n :one",
            ExpressionAttributeNames={"#n": "last_number"},
            ExpressionAttributeValues={":one": 1},
            ReturnValues="UPDATED_NEW",
        )
        return int(response["Attributes"]["last_number"])

    def _update(self, number: int, expression: str, condition: str,
                names: dict, values: dict) -> dict:
        return self.table.update_item(
            Key={"pk": self.partition, "sk": _job_key(number)},
            UpdateExpression=expression,
            # attribute_exists: an update must never create a job.
            ConditionExpression=f"attribute_exists(pk) AND ({condition})",
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
            ReturnValues="ALL_NEW",
        ).get("Attributes", {})


def _is_stalled(row: dict, now: datetime) -> bool:
    if row.get("status") not in (QUEUED, RUNNING):
        return False
    since = row.get("started_at") or row.get("created_at") or ""
    try:
        return now - datetime.fromisoformat(since) > STALLED_AFTER
    except ValueError:
        return False


def view(row: dict, *, now: datetime | None = None, numbers: bool = False) -> dict:
    """The row as the Jobs page reads it."""
    now = now or _now()
    out = {
        "number": int(row["number"]),
        "status": STALLED if _is_stalled(row, now) else row.get("status", ""),
        "count": int(row.get("count", 0)),
        "size": int(row.get("size", 0)),
        "total": float(row.get("total", "0")),
        "pause_seconds": int(row.get("pause_seconds", 0)),
        "created_by": row.get("created_by", ""),
        "created_by_name": row.get("created_by_name", ""),
        "created_at": row.get("created_at", ""),
        "started_at": row.get("started_at", ""),
        "finished_at": row.get("finished_at", ""),
        "error": row.get("error", ""),
        "error_message": row.get("error_message", ""),
        "error_position": int(row["error_position"]) if row.get("error_position") else None,
        "trace_id": row.get("trace_id", ""),
    }
    if numbers:
        out["numbers"] = [int(n) for n in row.get("numbers", [])]
    return out


__all__ = [
    "CHUNK_SIZE", "DIVIDEND", "DONE", "FAILED", "JobNotStartable", "JobsRepository",
    "QUEUED", "RUNNING", "STALLED", "view",
]
