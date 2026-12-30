"""Porth's group and tenant events, applied to EMS's repository content.

Porth stores groups and tenants; EMS stores objects. Porth never reads EMS's store, so
when a change in Porth leaves objects pointing at the wrong thing, Porth says so on its
bus and this consumer puts the objects right. Two events, filtered to this deployment's
environment by the rule that delivers them:

* ``group.replaced`` (PORTH-773): a tenant administrator deleted a group, naming its
  successor. Every object the group owned now belongs to the successor (from the
  by-group index), and so does every group row naming it. Where the successor is for one
  feature (PORTH-789), an object of the other goes to the whole tenant instead. A row for the successor is
  merged with the deleted group's, and a row is dropped where the successor already
  owns the object or is the whole-tenant group: a share with the whole tenant goes
  through the tenant step and its approver group, never through a row.
* ``tenant.moved`` (PORTH-774): a tenant moved to another organisation. Every object it
  owns (from the by-tenant index) records the new organisation; what it shared with, or
  proposed to, the old organisation is cleared (the organisation step only: an object
  shared with everyone still is), and the track says why. Held edits that no step
  decides any more go back to whoever made them.

Each act on an object is recorded in the track as Porth's (the actor is whoever made
the change in Porth). Both are idempotent, since delivery is at least once: an object
already moved is left alone. One log line per event with the counts.
"""

from __future__ import annotations

import logging
import os
from typing import Any

import boto3

from porth_common.events.group_events import GroupEvent
from porth_common.events.tenant_lifecycle import TenantLifecycleEvent
from porth_common.models import group as groups
from porth_common.shared_content import moves
from porth_common.shared_content import track as tr
from porth_common.shared_content.check import Caller
from porth_common.shared_content.declarations import TENANT_GROUPS

from . import shared_content as sc

log = logging.getLogger(__name__)

#: How often an object rewrite is tried again when someone changed it meanwhile.
_ATTEMPTS = 3


def _caller(tenant_id: str, actor: str) -> Caller:
    """Porth, acting for whoever made the change, as the track names it."""
    return Caller(tenant_id=tenant_id, user_id=actor or "porth", permissions=frozenset())


def _retrying(fn, *args) -> Any:
    for attempt in range(_ATTEMPTS):
        try:
            return fn(*args)
        except sc.Changed:
            if attempt == _ATTEMPTS - 1:
                raise


# ---- group.replaced (PORTH-773) ------------------------------------------------------------


def replace_group(store: sc.SharedContentStore, tenant_id: str, group_id: str,
                  successor_id: str, actor: str, successor_repository: str = "") -> dict[str, int]:
    """Hand everything *group_id* of *tenant_id* owned, and every group row naming it, to
    *successor_id*, or to the whole tenant in a repository the successor is not for
    (*successor_repository*: the one it is for, if one). Returns the counts."""
    caller = _caller(tenant_id, actor)
    counts = {"objects": 0, "rows_moved": 0, "rows_dropped": 0}

    def heir(repo: str) -> str:
        repository = sc.repository(repo)
        return (successor_id if successor_repository in ("", repository.id)
                else repository.whole_tenant_group(tenant_id))

    def reown(repo: str, object_type: str, object_id: str) -> bool:
        item = store.get(repo, object_type, object_id)
        if item is None or item.get("owner_group") != group_id:
            return False
        number, heir_id = int(item["access_number"]), heir(repo)
        store.put(repo, object_type, {**item, "owner_group": heir_id}, expect=number)
        store.append(tr.record("change-owner", sc.ref(repo, object_type, object_id), caller,
                               rule="group_replaced", number=number, group=group_id,
                               to_group=heir_id, reason=f"group {group_id} deleted"))
        return True

    for row in store.owned_rows(tenant_id, group_id):
        if _retrying(reown, row["repository"], row["object_type"], row["object_id"]):
            counts["objects"] += 1

    rows = list(store.group_rows_of(tenant_id, group_id))
    for repo_key, definition in sc.repositories().items():
        for object_type in definition.object_types:
            rows += [r for r in store.waiting(repo_key, object_type.key, TENANT_GROUPS, tenant_id)
                     if r.get("sk", "").startswith("GROUP#") and r.get("group_id") == group_id]
    for row in rows:
        moved = _move_row(store, caller, row, group_id, heir(row["repository"]), tenant_id)
        counts["rows_moved" if moved else "rows_dropped"] += 1
    return counts


def _move_row(store: sc.SharedContentStore, caller: Caller, row: dict, group_id: str,
              successor_id: str, tenant_id: str) -> bool:
    """Move one group row to the successor; False when it is dropped instead."""
    repo, object_type, object_id = row["repository"], row["object_type"], row["object_id"]
    item, rows, _ = store.read(repo, object_type, object_id)
    store.delete_group_row(repo, object_type, object_id, group_id)
    if (item is None or groups.kind_of(successor_id, tenant_id) != "created"
            or item.get("owner_group") == successor_id):
        return False
    mine = next((r for r in rows if r["group_id"] == group_id), row)
    theirs = next((r for r in rows if r["group_id"] == successor_id), None)
    both = [r for r in (mine, theirs) if r is not None]
    live = [r for r in both if not r.get("pending")]
    rights = 0
    for r in (live or both):
        rights |= int(r["rights"])
    store.put_group_row(repo, object_type, object_id,
                        moves.GroupShare(successor_id, rights, not live))
    store.append(tr.record("share", sc.ref(repo, object_type, object_id), caller,
                           rule="group_replaced", group=group_id, to_group=successor_id,
                           reason=f"group {group_id} deleted"))
    return True


# ---- tenant.moved (PORTH-774) --------------------------------------------------------------


def move_tenant(store: sc.SharedContentStore, tenant_id: str, old_org: str | None,
                new_org: str | None, actor: str) -> dict[str, int]:
    """Record *new_org* on every object *tenant_id* owns and clear what it shared with,
    or proposed to, *old_org*. Returns the counts."""
    caller = _caller(tenant_id, actor)
    counts = {"objects": 0, "shares_cleared": 0, "proposals_cleared": 0, "edits_returned": 0}

    def rewrite(repo: str, object_type: str, object_id: str) -> None:
        item, rows, _ = store.read(repo, object_type, object_id)
        if item is None:
            return
        if item.get("owner_organization_id") == new_org:
            # Already moved (delivery is at least once), or written since in the new
            # organisation: anything it now shares there or proposes is the new one's.
            return
        number, declared = int(item["access_number"]), sc.declared(repo, object_type)
        after = moves.left_organisation(number, declared)
        before = moves.shared_with(number, declared)
        saved = store.put(repo, object_type, {**item, "owner_organization_id": new_org,
                                              "access_number": after}, expect=number)
        counts["objects"] += 1
        if after == number:
            return
        shared = "organisation" in before["shared"]
        counts["shares_cleared" if shared else "proposals_cleared"] += 1
        store.append(tr.record("unshare", sc.ref(repo, object_type, object_id), caller,
                               rule="tenant_moved", number=after, tributary="organisation",
                               scope=old_org,
                               reason=f"tenant {tenant_id} moved from {old_org} to {new_org}"))
        step = moves.edit_held_at(after, declared,
                                  has_group_rows=any(not r.get("pending") for r in rows))
        returned = store.rehome_suggestions(repo, object_type, saved, step)
        if returned:
            counts["edits_returned"] += len(returned)
            back = [{**s, "reason": "the tenant moved organisation", "declined_at": sc.now()}
                    for s in returned]
            store.put(repo, object_type,
                      {**saved, "returned": [*(saved.get("returned") or []), *back][-sc.HISTORY_KEEP:]},
                      expect=after)

    for repo, object_type, object_id in store.tenant_objects(tenant_id):
        _retrying(rewrite, repo, object_type, object_id)
    return counts


# ---- the Lambda ----------------------------------------------------------------------------


def _store() -> sc.SharedContentStore:
    table = boto3.resource("dynamodb").Table(os.environ[sc.TABLE_ENV])
    return sc.SharedContentStore(table, os.environ["EMS_ENVIRONMENT_SLOT"])


def handler(event: dict, context: Any = None, store: sc.SharedContentStore | None = None) -> dict:
    detail_type = event.get("detail-type", "")
    detail = event.get("detail") or {}
    store = store or _store()
    if detail.get("environment") != store.env:
        log.warning("ems.repository.event_ignored detail_type=%s environment=%s expected=%s",
                    detail_type, detail.get("environment"), store.env)
        return {"applied": False, "reason": "other_environment"}
    if detail_type == "group.replaced":
        e = GroupEvent.from_detail(detail_type, detail)
        successor = e.data["successor_id"]
        counts = replace_group(store, e.tenant_id, e.group_id, successor, e.actor,
                               e.data.get("successor_repository_id") or "")
        log.info("ems.repository.group_replaced tenant=%s group=%s successor=%s objects=%d "
                 "rows_moved=%d rows_dropped=%d environment=%s", e.tenant_id, e.group_id,
                 successor, counts["objects"], counts["rows_moved"], counts["rows_dropped"],
                 store.env)
        return {"applied": True, **counts}
    if detail_type == "tenant.moved":
        e = TenantLifecycleEvent.from_detail(detail_type, detail)
        old, new = e.data.get("old_organization_id"), e.data.get("new_organization_id")
        counts = move_tenant(store, e.tenant_id, old, new, str(e.data.get("actor") or ""))
        log.info("ems.repository.tenant_moved tenant=%s from=%s to=%s objects=%d "
                 "shares_cleared=%d proposals_cleared=%d edits_returned=%d environment=%s",
                 e.tenant_id, old, new, counts["objects"], counts["shares_cleared"],
                 counts["proposals_cleared"], counts["edits_returned"], store.env)
        return {"applied": True, **counts}
    log.warning("ems.repository.event_ignored detail_type=%s", detail_type)
    return {"applied": False, "reason": "unknown_detail_type"}
