"""ffug's Step Functions task: a Director rebuilt from the execution input.

The Step Functions half of the 2026-11-30 proof. `hash_sfn` started an execution
with a `PersistedContext` in its input. The state machine passes it to each task
from `$$.Execution.Input.porthContext`: the execution input, written once by
`StartExecution` and by nothing after it. A context read from `$` instead would
be whatever the previous state produced, and a callback task's output is
whatever `SendTaskSuccess` sent.

Two steps, two invocations, one execution:

* `hash` reads this tenant's prime and hashes the document, and, when the input
  names a `foreign_tenant`, tries to read that tenant's projection too, which
  IAM must refuse;
* `complete` runs after the Wait. It rebuilds its own Director from the same
  input, hashes again and checks it agrees with the first step. After a Wait
  longer than an issuance (900 s), its credential is a fresh one.

Each step reports the scope and credential it ran under, so the proof can read
them from the execution's output and nothing needs writing.

**A refusal is an exception named for the state machine.** Step Functions routes
by the exception's class name, so a context that will not restore or narrow
raises `PorthContextRefused`, which the state machine catches and does not retry.
porth-common 0.0.36 ships this as `porth_common.director.step_functions`; this
copy stands until ffug's pin reaches it.
"""

from __future__ import annotations

import logging
import os
from datetime import UTC, datetime
from typing import Any

from porth_common.director.per_record import PerRecordDirectors
from porth_common.internal_plane import log_plane_identity

from . import keys, salt
from .handler import _DENIED, FfugDirector

log = logging.getLogger(__name__)
log.setLevel(os.environ.get("FFUG_LOG_LEVEL", "INFO"))
logging.getLogger("porth_common").setLevel(os.environ.get("PORTH_COMMON_LOG_LEVEL", "INFO"))

CONTEXT_FIELD = "porthContext"


class PorthContextRefused(Exception):  # noqa: N818 - the state machine matches on this name
    """The task's context would not restore or narrow. Caught, never retried."""


class TenantNotActive(Exception):  # noqa: N818 - the state machine matches on this name
    """The tenant has no active projection: suspended or deleted since the start."""


def _director(event: dict[str, Any], context: Any) -> FfugDirector:
    batch = PerRecordDirectors(
        [event],
        context_of=lambda item: item[CONTEXT_FIELD],
        director_cls=FfugDirector,
        runtime_context=context,
    )
    for scoped in batch:
        return scoped.director
    refusal = batch.refusals[0]
    log.warning(
        "ffug.sfn.refused reason=%s tenant_id=%s trace_id=%s: %s",
        refusal.reason_code, refusal.tenant_id or "-", refusal.trace_id or "-", refusal.detail,
    )
    raise PorthContextRefused(f"{refusal.reason_code}: {refusal.detail}")


def _credential(director: FfugDirector) -> dict[str, Any]:
    """Which issuance this step ran on. Its identity and expiry, never a key."""
    credentials = director.credentials()
    expires_at = getattr(credentials, "expires_at", None)
    if isinstance(expires_at, datetime):
        expires = expires_at.astimezone(UTC).isoformat()
    elif isinstance(expires_at, int | float):
        expires = datetime.fromtimestamp(expires_at, UTC).isoformat()
    else:
        expires = ""
    return {
        "scope": f"{credentials.environment}/{credentials.tenant_id}",
        "identity": str(getattr(credentials, "identity", "")),
        "expires_at": expires,
    }


def _prime(director: FfugDirector) -> str:
    row = director.table.get_item(
        Key=keys.projection_key(director.environment, director.tenant_id)
    ).get("Item")
    if row is None or row.get("status") != "active" or not row.get("prime"):
        raise TenantNotActive(f"tenant {director.tenant_id} has no active projection")
    return str(row["prime"])


def _probe_foreign(director: FfugDirector, foreign_tenant: str) -> str:
    """Read another tenant's projection on this tenant's credential: must be refused."""
    if not foreign_tenant:
        return "skipped"
    if foreign_tenant == director.tenant_id:
        return "skipped_same_tenant"
    try:
        director.table.get_item(Key=keys.projection_key(director.environment, foreign_tenant))
    except Exception as exc:  # noqa: BLE001 - being refused is the point
        if any(marker in str(exc) for marker in _DENIED):
            return "denied"
        raise
    # Read and not refused: the isolation failure this probe exists to catch.
    log.error(
        "ffug.sfn.isolation_breach tenant_id=%s read=%s trace_id=%s",
        director.tenant_id, foreign_tenant, director.async_trace_id,
    )
    return "ALLOWED"


def handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
    log_plane_identity(FfugDirector.SERVICE_ID)
    step = str((event or {}).get("step") or "")
    if step not in ("hash", "complete"):
        raise ValueError(f"unknown step {step!r}")

    director = _director(event or {}, context)
    prime = _prime(director)
    digest = salt.digest(prime, event.get("document"))
    result: dict[str, Any] = {
        "step": step,
        "tenant_id": director.tenant_id,
        "environment": director.environment,
        "trace_id": director.async_trace_id,
        "digest": digest,
        "credential": _credential(director),
    }

    if step == "hash":
        result["foreign_probe"] = _probe_foreign(director, str(event.get("foreign_tenant") or ""))
    else:
        result["agrees_with_first"] = digest == event.get("first_digest")

    log.info(
        "ffug.sfn.%s tenant_id=%s digest=%s credential=%s trace_id=%s",
        step, director.tenant_id, digest[:12], result["credential"]["expires_at"] or "-",
        director.async_trace_id,
    )
    return result
