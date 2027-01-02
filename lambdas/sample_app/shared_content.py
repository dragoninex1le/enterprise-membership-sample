"""EMS's store for repository content (Porth repositories, group design; PORTH-778).

Three repositories, declared in deploy/sample-app/permissions.json:

* **invoice-templates** (PORTH-780): each tenant's own templates, shared outwards. A reader
  may take up a copy when the owner allows.
* **glossary** (PORTH-779): one shared root every tenant reads. A term approved at the last
  step joins it.
* **expenses** (PORTH-722): each person's own. An expense belongs to the user who made it
  (``owner_user_id``, and no owner group), and only they see it until they share it with a
  group: one their tenant created, or one another tenant created and opened. It has no steps.

In the first two, a new object is owned by its writer's default group in that repository (its
whole-tenant group unless an administrator set another; PORTH-789) and is proposed step by
step: the whole tenant, its organisation's group, then the one for everyone. Each step waits
for that step's approver group. It can also be proposed to any group an administrator of its
tenant created, at any time, and waits for that group's own approver group. Once an object is
shared through anything that needs approval, edits to it, its owner group's included, are
held as suggestions for the approver group of the widest step, or, when it is shared with
created groups alone, for the approver group of any of them.

The organisation's group and everyone's are EMS's own (tenant_groups.py, PORTH-789), and
each repository has its own set. Porth puts them in a person's session, and that is what
lets them read what was shared there. Each repository has a whole-tenant group of its own
too, which its declaration names; everyone in the tenant is in it. A group an administrator
makes is for one repository as well, and owns nothing in the other.

This is a *facts* store: it reads one object's partition and hands Porth's check the
facts. It never decides who may do what; :func:`porth_common.shared_content.storage.authorize`
does.

One table, its own (``SHARED_CONTENT_TABLE``), kept apart from the ledgers so the
sharing role, which reads across tenants, can reach nothing else. Every object has a
partition of its own, so one read returns the object and everything about it:

=================================================================  ==========================
pk                                                                 sk
=================================================================  ==========================
``ENV#{env}#TENANT#{owner}#REPO#{repo}#OBJ#{type}#{id}``           ``OBJECT``: the object, its
                                                                   shares with groups an
                                                                   administrator created
                                                                   among it;
                                                                   ``GROUP#{group}``: one such
                                                                   share, for the indexes;
                                                                   ``WAITING#{step}``: a step
                                                                   it waits at, on that step's
                                                                   desk;
                                                                   ``SUGGESTION#{at}#{id}``:
                                                                   a held edit;
                                                                   ``…@{group}``: the same, on
                                                                   one group's desk
``ENV#{env}#ROOT#REPO#{repo}#OBJ#{type}#{id}``                     the same, for a shared root
``ENV#{env}#TRACK#{owner}#{repo}#{object}``                        the track of one object
=================================================================  ==========================

Every tenant-rooted partition begins ``ENV#{env}#TENANT#{tenant}#``, which is exactly what
the tenant session policy's fence matches, so the ordinary tenant role reaches its own
tenant's objects and nothing else. Object ids carry their owner (``{owner}:{uuid}``,
``root:{uuid}``) so the sharing API can address another tenant's object without a lookup.

Four indexes:

* ``by-group`` (``gpk``/``gsk``): ``ENV#{env}#TENANT#{tenant}#OWNER#{group}`` on an object
  row answers "everything my groups own", and ``…#USER#{user}`` on one that belongs to a user
  "everything of mine"; ``…#GROUP#{group}`` on a live group row answers
  "everything shared with my group", under the group's own tenant, which for an expense may
  not be the owner's. All begin with the tenant, so the tenant role is
  fenced on the index as on the table. ``{group}`` is ``{tenant}:tenant`` for the whole
  tenant's, in either repository.
* ``by-audience`` (``apk``/``ask``): the widest step an object is shared through, from its
  sharing bits: ``ENV#{env}#AUD#{repo}#{type}#everyone``, ``…#org#{org}`` or
  ``…#tenant#{tenant}``. How a reader finds what is shared with them; every object found
  that way is checked again before it is returned.
* ``by-pending`` (``ppk``/``psk``): ``ENV#{env}#PENDING#{repo}#{type}#{tributary}#{scope}``
  on whatever waits for that step's approver group at that scope: an object waiting at a
  wide step (a row for each, since it can wait at several at once), a share waiting for a
  created group (``#tenant-groups#{group}``), a held edit. An approver's
  desk is one query per desk. Read only through the sharing API. A shared root's desk
  (``#root#*``) holds what readers suggest for a root object; its root owner group
  decides it (PORTH-770).
* ``by-tenant`` (``tpk``/``tsk``, keys only): ``ENV#{env}#TENANT#{tenant}#OBJECTS`` on
  every object row a tenant owns. Read only by the repository events consumer, which
  rewrites a tenant's objects when it moves organisation (PORTH-774).

Writes that change an object are conditional on the object being as the act was decided on it
(Porth's storage rule, PORTH-771): its access number, and when it was last written, since a
write replaces the whole row. Two approvers deciding at once leave one decision in effect, and
an edit that lands while somebody shares the object is not undone; the other gets
:class:`Changed`. A share with a created group is
kept on the object row, which is what is checked; its ``GROUP#`` row is written with it, in
one transaction, only so the indexes can find it.
"""

from __future__ import annotations

import json
import os
import uuid
from dataclasses import asdict
from datetime import UTC, datetime
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Any

from boto3.dynamodb.conditions import Attr, Key
from botocore.exceptions import ClientError

from porth_common.models import group as groups
from porth_common.providers.aws.document_table import transact_write
from porth_common.shared_content import check, layout, moves
from porth_common.shared_content.check import Caller, ObjectFacts
from porth_common.shared_content.declarations import (
    TENANT_GROUPS, ObjectTypeDefinition, RepositoryDefinition)
from porth_common.shared_content.track import ObjectRef, TrackRecord

TABLE_ENV = "SHARED_CONTENT_TABLE"
GROUP_INDEX = "by-group"
AUDIENCE_INDEX = "by-audience"
PENDING_INDEX = "by-pending"
TENANT_INDEX = "by-tenant"
ROOT = "root"
#: The desk a shared root's owner group decides readers' suggestions on (PORTH-770).
ROOT_DESK = "root"
OBJECT = "OBJECT"
#: What a closed addition leaves in its partition: the root object it became (PORTH-770).
MOVED = "MOVED"
#: How many earlier versions of a glossary term are kept on its row.
HISTORY_KEEP = 20
#: The index attributes; never returned to a caller.
_KEYS = ("pk", "sk", "gpk", "gsk", "apk", "ask", "ppk", "psk", "tpk", "tsk")

_PERMISSIONS = Path(__file__).resolve().parents[2] / "deploy" / "sample-app" / "permissions.json"


@lru_cache(maxsize=1)
def repositories() -> dict[str, RepositoryDefinition]:
    """The declarations, from the same file the install registers with Porth (the deploy
    copies it into the bundle before ``sam build``; tests read it where it lives), each in
    the file's namespace so it has the id approver groups and sessions name it by."""
    bundled = Path(__file__).resolve().parent / "permissions.json"
    path = bundled if bundled.exists() else _PERMISSIONS
    doc = json.loads(path.read_text())
    namespace = doc["namespace"]
    return {r["key"]: RepositoryDefinition.model_validate(r).in_namespace(namespace)
            for r in doc.get("repositories", [])}


def repository(key: str) -> RepositoryDefinition:
    return repositories()[key]


def declared(repo: str, object_type: str) -> ObjectTypeDefinition:
    return repository(repo).object_type(object_type)


def now() -> str:
    return datetime.now(UTC).isoformat()


def new_id(owner: str | None) -> str:
    return f"{owner or ROOT}:{uuid.uuid4().hex[:12]}"


def owner_of(object_id: str) -> str | None:
    owner, sep, _ = object_id.partition(":")
    if not sep or not owner:
        raise ValueError(f"not an object id: {object_id!r}")
    return None if owner == ROOT else owner


def _plain(value: Any) -> Any:
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return value


def _public(item: dict) -> dict:
    return {k: v for k, v in item.items() if k not in _KEYS}


def owner_group(repo: str, group_id: str | None, tenant_id: str | None) -> str | None:
    """*group_id* as the owner of an object in *repo*. Each repository has a whole-tenant
    group of its own (PORTH-789); a person's default group, a deleted group's successor and a
    row written before that name the tenant's."""
    if not group_id or tenant_id is None:
        return group_id
    return repository(repo).owner_group(group_id, tenant_id)


def _object(row: dict) -> dict:
    """An object row as the app reads it."""
    item = _public(row)
    if item.get("owner_group") and item.get("repository"):
        item["owner_group"] = owner_group(
            item["repository"], item["owner_group"], item.get("owner_tenant_id"))
    return item


class Changed(Exception):
    """The object changed after the act was decided on it (another decision landed
    first). Nothing was written; read it again and decide on what is there now."""


def _lost(exc: ClientError) -> bool:
    """Whether a write was refused because the object had changed, or was changing."""
    code = exc.response.get("Error", {}).get("Code")
    if code == "TransactionCanceledException":
        reasons = {r.get("Code") for r in exc.response.get("CancellationReasons") or ()}
        return bool(reasons & {"ConditionalCheckFailed", "TransactionConflict"})
    return code == "ConditionalCheckFailedException"


def shares_of(item: dict) -> dict[str, dict]:
    """The groups an administrator created that the object is shared with, or proposed to:
    ``{group: {"rights", "pending"}}``."""
    return item.get("group_shares") or {}


def groups_with(item: dict, *, waiting: bool = False) -> list[str]:
    """The created groups the object is shared with; or, *waiting*, those it is proposed to."""
    return sorted(g for g, s in shares_of(item).items() if bool(s.get("pending")) == waiting)


def edits_held_at(repo: str, object_type: str, item: dict) -> str | None:
    """The step whose approver group decides edits to the object; None while edits go live
    (always, on a root object: its owner group's edits go live)."""
    return moves.edit_held_at(int(item["access_number"]), declared(repo, object_type),
                              has_group_rows=bool(groups_with(item)),
                              root=owner_of(item["object_id"]) is None)


def scope_at(object_type: ObjectTypeDefinition, step: str, owner_tenant_id: str | None,
             owner_organization_id: str | None) -> str | None:
    """Which of *step*'s groups an object with this owner goes to, and so whose approver
    group decides: a tenant, an organisation, or the one for everyone."""
    return check.scope_of(object_type.tributary(step).scope_kind, owner_tenant_id,
                          owner_organization_id)


class SharedContentStore:
    """One environment's repository content, reached with whatever credentials *table* was
    built from: the tenant role on the owner routes, the sharing role behind the sharing
    authorizer. IAM, not this class, decides which partitions those reach."""

    def __init__(self, table: Any, environment: str) -> None:
        if not environment:
            raise ValueError("a shared-content store needs the environment")
        self.table = table
        self.env = environment

    # ---- keys -------------------------------------------------------------------------

    def partition(self, repo: str, object_type: str, object_id: str) -> str:
        owner = owner_of(object_id)
        base = f"ENV#{self.env}#ROOT" if owner is None else f"ENV#{self.env}#TENANT#{owner}"
        return f"{base}#REPO#{repo}#OBJ#{object_type}#{object_id}"

    def owner_key(self, tenant_id: str, group_id: str) -> str:
        """Where the objects a group owns are filed. What the whole tenant owns is under one
        key whichever repository's group owns it: the sort key begins with the repository."""
        if groups.kind_of(group_id, tenant_id) == "tenant":
            group_id = groups.whole_tenant(tenant_id)
        return f"ENV#{self.env}#TENANT#{tenant_id}#OWNER#{group_id}"

    def user_key(self, tenant_id: str, user_id: str) -> str:
        """Where the objects that belong to a user are filed."""
        return f"ENV#{self.env}#TENANT#{tenant_id}#USER#{user_id}"

    def shared_key(self, tenant_id: str, group_id: str) -> str:
        return f"ENV#{self.env}#TENANT#{tenant_id}#GROUP#{group_id}"

    def audience_key(self, repo: str, object_type: str, number: int,
                     owner_tenant_id: str | None, owner_organization_id: str | None) -> str | None:
        """Where readers look for the object: under the widest step it is shared through.
        None while it is shared through none."""
        steps = declared(repo, object_type)
        for step in reversed(moves.shared_with(number, steps)["shared"]):
            scope = scope_at(steps, step, owner_tenant_id, owner_organization_id)
            if scope:
                return self._audience(repo, object_type, steps.tributary(step).scope_kind, scope)
        return None

    def _audience(self, repo: str, object_type: str, kind: str, scope: str) -> str:
        where = {"everyone": "everyone", "organisation": f"org#{scope}", "tenant": f"tenant#{scope}"}
        return f"ENV#{self.env}#AUD#{repo}#{object_type}#{where[kind]}"

    def pending_key(self, repo: str, object_type: str, tributary: str, scope: str) -> str:
        return f"ENV#{self.env}#PENDING#{repo}#{object_type}#{tributary}#{scope}"

    def tenant_key(self, tenant_id: str) -> str:
        return f"ENV#{self.env}#TENANT#{tenant_id}#OBJECTS"

    # ---- reading one object -------------------------------------------------------------

    def _rows(self, repo: str, object_type: str, object_id: str) -> list[dict]:
        try:
            pk = self.partition(repo, object_type, object_id)
        except ValueError:
            return []
        rows: list[dict] = []
        kwargs = {"KeyConditionExpression": Key("pk").eq(pk)}
        while True:
            page = self.table.query(**kwargs)
            rows += [_plain(i) for i in page.get("Items", [])]
            if "LastEvaluatedKey" not in page:
                return rows
            kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    def read(self, repo: str, object_type: str, object_id: str) -> tuple[dict | None, list[dict]]:
        """The object and its held edits, from one partition read."""
        item, suggestions = None, []
        for row in self._rows(repo, object_type, object_id):
            if row["sk"] == OBJECT:
                item = _object(row)
            elif row["sk"].startswith("SUGGESTION#") and "desk" not in row:
                suggestions.append(_public(row))
        return item, sorted(suggestions, key=lambda s: s.get("at", ""))

    def get(self, repo: str, object_type: str, object_id: str) -> dict | None:
        try:
            pk = self.partition(repo, object_type, object_id)
        except ValueError:
            return None
        item = self.table.get_item(Key={"pk": pk, "sk": OBJECT}).get("Item")
        return _object(_plain(item)) if item else None

    def facts(self, repository: str, object_type: str, object_id: str) -> ObjectFacts | None:
        """What Porth's check needs (FactsStore), all of it on the object row."""
        item = self.get(repository, object_type, object_id)
        return facts_of(item) if item else None

    # ---- writing one object -------------------------------------------------------------

    def put(self, repo: str, object_type: str, item: dict, *, expect: int | None,
            share: moves.GroupShare | None = None, unshare: str | None = None) -> dict:
        """Write the object row. *item* carries object_id, owner_tenant_id,
        owner_organization_id, owner_group (or owner_user_id, for an object that belongs to a
        user), access_number and the content fields.

        *share* shares the object with a group an administrator created, or replaces that share
        (PORTH-772): a waiting one is on that group's desk and gives nothing. *unshare* is
        such a group it is no longer shared with, nor proposed to.

        *expect* is the access number the act was decided on: the write lands only if
        the row still holds it and nobody has written it since *item* was read
        (:class:`Changed` otherwise). None writes a new object, and only if none is there
        yet."""
        object_id = item["object_id"]
        owner = owner_of(object_id)
        if owner != item.get("owner_tenant_id"):
            raise ValueError("an object's id and its owner disagree")
        number = int(item["access_number"])
        layout.check_version(number)
        group, user = owner_group(repo, item.get("owner_group"), owner), item.get("owner_user_id")
        if group and user:
            raise ValueError("an object has one owner: a group or a user")
        before = shares_of(item)
        shares = {g: s for g, s in before.items() if g != unshare}
        if share:
            shares[share.group_id] = {"rights": share.rights, "pending": share.pending}
        row = {
            **_public(item),
            "owner_group": group,
            "group_shares": shares or None,
            # What another tenant's group was called when this was shared with it.
            "outside_groups": {g: n for g, n in (item.get("outside_groups") or {}).items()
                               if g in shares} or None,
            "pk": self.partition(repo, object_type, object_id),
            "sk": OBJECT,
            "repository": repo,
            "object_type": object_type,
            "updated_at": now(),
        }
        if owner is not None and (group or user):
            row["gpk"] = self.user_key(owner, user) if user else self.owner_key(owner, group)
            row["gsk"] = f"{repo}#{object_type}#{object_id}"
        if owner is not None:
            row["tpk"], row["tsk"] = self.tenant_key(owner), f"{repo}#{object_type}#{object_id}"
        audience = self.audience_key(repo, object_type, number, owner,
                                     item.get("owner_organization_id"))
        if audience:
            row["apk"], row["ask"] = audience, object_id
        condition = Attr("pk").not_exists() if expect is None else (
            Attr("access_number").eq(int(expect)) & Attr("updated_at").eq(item["updated_at"]))
        written = {k: v for k, v in row.items() if v is not None}
        writes = [{"Put": {"Item": written, "ConditionExpression": condition}}]
        steps = declared(repo, object_type)
        waits = moves.shared_with(number, steps)["pending"]
        waited = moves.shared_with(int(expect), steps)["pending"] if expect is not None else []
        for step in waits:
            scope = scope_at(steps, step, owner, item.get("owner_organization_id"))
            if scope:
                writes.append({"Put": {"Item": {
                    "pk": row["pk"], "sk": f"WAITING#{step}", "object_id": object_id,
                    "repository": repo, "object_type": object_type, "at": row["updated_at"],
                    "ppk": self.pending_key(repo, object_type, step, scope), "psk": object_id}}})
        writes += [{"Delete": {"Key": {"pk": row["pk"], "sk": f"WAITING#{step}"}}}
                   for step in waited if step not in waits]
        if share:
            writes.append({"Put": {"Item": self._group_row(repo, object_type, object_id, share)}})
        if unshare in before:
            writes.append({"Delete": {"Key": {"pk": row["pk"], "sk": f"GROUP#{unshare}"}}})
        try:
            if len(writes) == 1:
                self.table.put_item(Item=written, ConditionExpression=condition)
            else:
                transact_write(self.table, writes)
        except ClientError as exc:
            if _lost(exc):
                raise Changed(object_id) from exc
            raise
        return _public(row)

    def _group_row(self, repo: str, object_type: str, object_id: str,
                   share: moves.GroupShare) -> dict:
        """Where a share with a created group is found from the group: what waits for it on
        its approver group's desk, what it has among what is shared with it."""
        if owner_of(object_id) is None:
            raise ValueError("a shared root's object has no tenant to share inside")
        row = {
            "pk": self.partition(repo, object_type, object_id),
            "sk": f"GROUP#{share.group_id}",
            "group_id": share.group_id, "rights": share.rights, "pending": share.pending,
            "object_id": object_id, "repository": repo, "object_type": object_type, "at": now(),
        }
        if share.pending:
            row["ppk"] = self.pending_key(repo, object_type, TENANT_GROUPS, share.group_id)
            row["psk"] = f"{object_id}#GROUP#{share.group_id}"
        else:
            # Under the group's own tenant, where the people in it look.
            row["gpk"] = self.shared_key(share.group_id.partition(":")[0], share.group_id)
            row["gsk"] = f"{repo}#{object_type}#{object_id}"
        return row

    def put_suggestion(self, repo: str, object_type: str, item: dict, suggestion: dict,
                       step: str) -> dict:
        """Hold an edit to *item* for the approver group of *step*, or, on a root object
        (*step* :data:`ROOT_DESK`), for the root's owner group. Shared with created groups
        alone, the object has an approver group for each: the edit is on every one's desk
        (``desks``), and the first to decide it settles it."""
        object_id = item["object_id"]
        key = f"SUGGESTION#{suggestion['at']}#{suggestion['id']}"
        row = {**_public(suggestion), "pk": self.partition(repo, object_type, object_id),
               "sk": key, "object_id": object_id, "step": step, "desks": self._desks(item, step)}

        def on_desk(scope: str) -> dict:
            return {"ppk": self.pending_key(repo, object_type, step, scope),
                    "psk": f"{object_id}#{key}"}

        for group_id in row["desks"]:
            self.table.put_item(Item={**row, "sk": f"{key}@{group_id}", "desk": group_id,
                                      **on_desk(group_id)})
        if step == ROOT_DESK:
            scope = "*"
        else:
            scope = scope_at(declared(repo, object_type), step, item.get("owner_tenant_id"),
                             item.get("owner_organization_id"))
        self.table.put_item(Item={**row, **(on_desk(scope) if scope else {})})
        return _public(row)

    @staticmethod
    def _desks(item: dict, step: str | None) -> list[str]:
        """The created groups whose approver groups decide edits held at *step*."""
        return groups_with(item) if step == TENANT_GROUPS else []

    def delete_suggestion(self, repo: str, object_type: str, object_id: str, suggestion: dict) -> None:
        pk = self.partition(repo, object_type, object_id)
        key = f"SUGGESTION#{suggestion['at']}#{suggestion['id']}"
        for sk in (*(f"{key}@{g}" for g in suggestion.get("desks") or ()), key):
            self.table.delete_item(Key={"pk": pk, "sk": sk})

    def rehome_suggestions(self, repo: str, object_type: str, item: dict, step: str | None) -> list[dict]:
        """After the object moved, put its held edits on the desk of *step* (the widest
        step needing approval it is shared through now), or on that of each created group it
        is shared with now. None: nothing decides them any
        more, so they are taken off every desk and returned for the caller to hand back."""
        _, held = self.read(repo, object_type, item["object_id"])
        returned, desks = [], self._desks(item, step)
        for suggestion in held:
            if suggestion.get("step") == step and (suggestion.get("desks") or []) == desks:
                continue
            self.delete_suggestion(repo, object_type, item["object_id"], suggestion)
            if step is not None:
                self.put_suggestion(repo, object_type, item, suggestion, step)
            else:
                returned.append(suggestion)
        return returned

    def close(self, repo: str, object_type: str, object_id: str, moved_to: str) -> None:
        """Remove an addition promoted into the shared root, leaving only a row that
        names the root object it became, so its identifier still resolves."""
        self.delete(repo, object_type, object_id)
        self.table.put_item(Item={"pk": self.partition(repo, object_type, object_id), "sk": MOVED,
                                  "object_id": object_id, "moved_to": moved_to, "at": now()})

    def moved_to(self, repo: str, object_type: str, object_id: str) -> str | None:
        """The root object a closed addition became, or None."""
        try:
            pk = self.partition(repo, object_type, object_id)
        except ValueError:
            return None
        row = self.table.get_item(Key={"pk": pk, "sk": MOVED}).get("Item")
        return str(row["moved_to"]) if row else None

    def delete(self, repo: str, object_type: str, object_id: str) -> None:
        """The object and everything in its partition. Its track stays."""
        for row in self._rows(repo, object_type, object_id):
            self.table.delete_item(Key={"pk": row["pk"], "sk": row["sk"]})

    # ---- lists ----------------------------------------------------------------------------

    def _query(self, index: str, key: str, value: str, begins: tuple[str, str] | None = None) -> list[dict]:
        condition = Key(key).eq(value)
        if begins:
            condition &= Key(begins[0]).begins_with(begins[1])
        kwargs = {"IndexName": index, "KeyConditionExpression": condition}
        found: list[dict] = []
        while True:
            page = self.table.query(**kwargs)
            found += [_plain(i) for i in page.get("Items", [])]
            if "LastEvaluatedKey" not in page:
                return found
            kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    def owned_by(self, repo: str, object_type: str, tenant_id: str, group_id: str) -> list[dict]:
        """Every object *group_id* of *tenant_id* owns, from the by-group index."""
        return [_object(i) for i in self._query(GROUP_INDEX, "gpk", self.owner_key(tenant_id, group_id),
                                                ("gsk", f"{repo}#{object_type}#"))]

    def shared_with_group(self, repo: str, object_type: str, tenant_id: str, group_id: str) -> list[str]:
        """The ids of the objects shared with *group_id*, which *tenant_id* created, whichever
        tenant's they are."""
        return [i["object_id"] for i in self._query(GROUP_INDEX, "gpk", self.shared_key(tenant_id, group_id),
                                                    ("gsk", f"{repo}#{object_type}#"))]

    def audience(self, repo: str, object_type: str, caller: Caller) -> list[dict]:
        """Candidates shared into this repository's groups that the caller is in: everyone's,
        an organisation's, their tenant's. Not yet checked: the caller checks each. An object is filed under
        its widest step only, so everyone's and their organisation's are always looked at:
        somebody reached through a narrower step, their own tenant's say, finds it there."""
        steps = declared(repo, object_type)
        if not steps.steps():
            return []
        receiving = check.receiving_groups(caller, repository(repo), steps)
        keys = {self._audience(repo, object_type, "everyone", "")}
        if caller.organization_id:
            keys.add(self._audience(repo, object_type, "organisation", caller.organization_id))
        keys |= {self._audience(repo, object_type, steps.tributary(step).scope_kind, scope)
                 for step, scopes in receiving.items() for scope in scopes}
        return [_object(i) for k in sorted(keys) for i in self._query(AUDIENCE_INDEX, "apk", k)]

    def waiting(self, repo: str, object_type: str, tributary: str, scope: str) -> list[dict]:
        """Everything on one approver desk: objects waiting at the step, shares waiting for
        the created group it is the desk of, held edits. Each row as stored, with ``sk``
        saying which it is."""
        rows = self._query(PENDING_INDEX, "ppk", self.pending_key(repo, object_type, tributary, scope))
        return [{**_object(r), "sk": r["sk"]} for r in rows]

    def owned_rows(self, tenant_id: str, group_id: str) -> list[dict]:
        """Every object *group_id* of *tenant_id* owns, in every repository."""
        return [_object(i) for i in self._query(GROUP_INDEX, "gpk", self.owner_key(tenant_id, group_id))]

    def group_rows_of(self, tenant_id: str, group_id: str) -> list[dict]:
        """Every share *group_id* of *tenant_id* has, in every repository, as its ``GROUP#``
        row. What only waits for it is on its desk (:meth:`waiting`)."""
        return [_public(i) for i in self._query(GROUP_INDEX, "gpk", self.shared_key(tenant_id, group_id))]

    def tenant_objects(self, tenant_id: str) -> list[tuple[str, str, str]]:
        """(repository, object type, object id) of every object *tenant_id* owns."""
        out = []
        for row in self._query(TENANT_INDEX, "tpk", self.tenant_key(tenant_id)):
            repo, object_type, object_id = row["tsk"].split("#", 2)
            out.append((repo, object_type, object_id))
        return out

    def my_groups(self, caller: Caller) -> list[str]:
        """The caller's groups that can own or be shared with an object of their tenant:
        the whole-tenant group (each repository's own, filed as one: :meth:`owner_key`) and
        the groups their tenant created."""
        mine = [groups.whole_tenant(caller.tenant_id)]
        mine += sorted(g for g in caller.groups if groups.kind_of(g, caller.tenant_id) == "created")
        return mine

    def mine(self, repo: str, object_type: str, caller: Caller) -> list[dict]:
        """Everything the caller owns, once each: what belongs to them, for a type owned by a
        person, and otherwise what their groups own."""
        if declared(repo, object_type).owner == "person":
            if not caller.porth_user:
                return []
            return [_object(i) for i in self._query(
                GROUP_INDEX, "gpk", self.user_key(caller.tenant_id, caller.porth_user),
                ("gsk", f"{repo}#{object_type}#"))]
        found: dict[str, dict] = {}
        for group_id in self.my_groups(caller):
            for item in self.owned_by(repo, object_type, caller.tenant_id, group_id):
                found.setdefault(item["object_id"], item)
        return list(found.values())

    def owns(self, caller: Caller, item: dict) -> bool:
        """Whether *item*, an object as the store gives it, is the caller's: it belongs to them,
        or one of their groups owns it."""
        if item.get("owner_user_id"):
            return (item["owner_tenant_id"], item["owner_user_id"]) == (caller.tenant_id, caller.porth_user)
        return item.get("owner_group") in {
            owner_group(item["repository"], g, caller.tenant_id) for g in self.my_groups(caller)}

    def shared_with_caller(self, repo: str, object_type: str, caller: Caller) -> list[dict]:
        """Every object shared with a group the caller is in, once each: what the audience
        index holds for them, and what is shared with a created group of theirs. That is one
        of their tenant's, or a platform group, whose members come from any tenant. Not yet
        checked."""
        found = {i["object_id"]: i for i in self.audience(repo, object_type, caller)}
        for group_id in sorted(check.groups_held(caller, repository(repo))):
            tenant_id = group_id.partition(":")[0]
            if groups.kind_of(group_id, tenant_id) != "created":
                continue
            for object_id in self.shared_with_group(repo, object_type, tenant_id, group_id):
                if object_id not in found and (item := self.get(repo, object_type, object_id)):
                    found[object_id] = item
        return list(found.values())

    # ---- the track (TrackStore) ---------------------------------------------------------

    def track_partition(self, ref: ObjectRef) -> str:
        return f"ENV#{self.env}#TRACK#{ref.tenant_id or ROOT}#{ref.repository}#{ref.object_id}"

    def append(self, entry: TrackRecord) -> None:
        """Written under the source when there is one (a take-up is part of the source's
        history, and that is where the owner looks), else under the subject."""
        about = entry.source or entry.subject
        self.table.put_item(Item={
            "pk": self.track_partition(about),
            "sk": f"{entry.at}#{entry.act}#{uuid.uuid4().hex[:6]}",
            "record": json.dumps(asdict(entry)),
        }, ConditionExpression="attribute_not_exists(pk)")  # append only, never overwrite

    def where_used(self, source: ObjectRef) -> list[TrackRecord]:
        page = self.table.query(KeyConditionExpression=Key("pk").eq(self.track_partition(source)))
        out = []
        for item in page.get("Items", []):
            raw = json.loads(item["record"])
            for key in ("subject", "source"):
                if raw.get(key):
                    raw[key] = ObjectRef(**raw[key])
            out.append(TrackRecord(**raw))
        return out


def facts_of(item: dict) -> ObjectFacts:
    """The check's facts for an object."""
    return ObjectFacts(
        access_number=int(item["access_number"]),
        owner_tenant_id=item.get("owner_tenant_id"),
        owner_organization_id=item.get("owner_organization_id"),
        owner_group=item.get("owner_group"),
        owner_user_id=item.get("owner_user_id"),
        group_rows={g: int(shares_of(item)[g]["rights"]) for g in groups_with(item)},
        pending_rows=frozenset(groups_with(item, waiting=True)),
    )


# ---- who had a hand: EMS's own rule, not Porth's (PORTH-786) -------------------------------
#
# Porth's check says which groups may decide; which person in them may is the
# application's call. EMS's rule: nobody decides what they had a hand in. Its creator,
# whoever proposed it and whoever had an edit applied to it since it was last approved
# do not approve or decline it, and whoever made a held edit does not accept or reject
# it; another member of the group does.

#: The acts that give the person doing them a hand in the object.
HAND_ACTS = ("create", "share", "edit", "accept-edit")

#: The refusal EMS gives, beside Porth's reasons.
HAD_A_HAND = "had_a_hand"


def hand(tenant_id: str | None, user_id: str | None) -> str:
    """A person, named with their tenant: ``{tenant}/{user}``."""
    return f"{tenant_id}/{user_id}"


def hand_of(caller: Caller) -> str:
    return hand(caller.tenant_id, caller.user_id)


def creator_of(item: dict) -> str:
    """Who created the object: its owner tenant (for a root object, the tenant of the
    addition it was promoted from) and ``created_by``."""
    tenant = item.get("owner_tenant_id") or (item.get("promoted_from") or {}).get("tenant_id")
    user = item.get("created_by")
    return hand(tenant, user) if tenant and user else ""


def hands_of(item: dict) -> set[str]:
    """Who had a hand in the object. A row written before EMS kept them names its
    creator only."""
    creator = creator_of(item)
    return set(item.get("hands") or ()) | ({creator} if creator else set())


def hands(item: dict, act: str, who: str = "") -> list[str]:
    """The object's hands after *act* by *who*, to store on its row. An approval clears
    everyone but the creator; create, share, edit and an accepted held edit add *who*;
    nothing else changes them."""
    if act == "approve":
        creator = creator_of(item)
        return [creator] if creator else []
    current = hands_of(item)
    if act in HAND_ACTS and who:
        current.add(who)
    return sorted(current)


def had_a_hand(item: dict, caller: Caller) -> bool:
    return hand_of(caller) in hands_of(item)


def refuse_own(what: str):
    """EMS's refusal of someone deciding what they had a hand in (403)."""
    from fastapi import HTTPException

    return HTTPException(status_code=403, detail={
        "reason": HAD_A_HAND,
        "detail": f"you {what}; another member of the deciding group decides it"})


def describe(repo: str, object_type: str, item: dict) -> dict:
    """An object as the screens show it: its content plus where it sits, read from its
    access number by name."""
    number = int(item["access_number"])
    steps = declared(repo, object_type)
    where = moves.shared_with(number, steps)
    enabled = layout.read(number, layout.OBJECT_ACCESS.name)
    return {
        **{k: v for k, v in item.items()
           if k not in ("access_number", "group_shares", "outside_groups", "proposals")},
        "shared": where["shared"],
        "waiting": where["pending"],
        "take_up_allowed": layout.has(enabled, layout.FLAG_TAKE_UP),
        "conditions": steps.condition_names(layout.read(number, layout.CONDITIONS.name)),
    }


def caller_of(director: Any) -> Caller:
    """The Caller for a request, from the Director (owner routes and the sharing API
    alike): the session's permissions, groups, default groups and approver entries.

    Porth lets a created group that is for no one repository own in any. EMS has none like
    that but the ones made before groups had a feature (PORTH-789), when only a term could
    belong to a group. So until an administrator chooses its feature, one is read as the
    glossary's: it goes on owning terms, and never comes to own a template."""
    ctx = getattr(director, "_raw_context", None) or {}
    member_of = frozenset(getattr(director, "groups", ()) or ())
    default = getattr(director, "default_group", "") or ""
    defaults = frozenset(getattr(director, "default_groups", ()) or ())
    features = frozenset(getattr(director, "group_repositories", ()) or ())
    chosen = {group_id for _, group_id in groups.read_repository_entries(features)}
    unchosen = {g for g in member_of - chosen
                if groups.kind_of(g, director.tenant_id) == "created"}
    glossary = repository("glossary").id
    if default in unchosen:
        if glossary not in {r for r, _ in groups.read_repository_entries(defaults)}:
            defaults |= {groups.repository_entry(glossary, default)}
        default = groups.whole_tenant(director.tenant_id)
    return Caller(
        tenant_id=director.tenant_id,
        user_id=director.porth_user_id or director.user_id or ctx.get("external_id", ""),
        permissions=frozenset(director.permissions),
        organization_id=ctx.get("organization_id") or None,
        surface=ctx.get("surface") or None,
        hatch=ctx.get("hatch") or None,
        platform_operator=bool(getattr(director, "is_platform_operator", False)),
        groups=member_of,
        default_group=default,
        default_groups=defaults,
        group_repositories=features | {groups.repository_entry(glossary, g) for g in unchosen},
        approves=frozenset(getattr(director, "approves", ()) or ()),
        owns_roots=frozenset(getattr(director, "owns_roots", ()) or ()),
    )


def store_for(director: Any) -> SharedContentStore:
    return SharedContentStore(director.table(os.environ[TABLE_ENV]), director.environment)


# ---- acting on one object, for both APIs ---------------------------------------------

#: A refusal reason → the status a screen should show.
_STATUS = {"object_not_found": 404, "object_not_reachable": 404, "no_session": 401}


def require(store: SharedContentStore, caller: Caller, repo: str, object_type: str,
            action: str, object_id: str, *, tributary: str | None = None,
            to_group: str | None = None):
    """The object, once Porth's check allows *caller* to do *action* to it, and the
    decision (which names the group whose rights allowed it). Refused → an HTTP error
    naming the reason. An object the caller cannot reach reads as missing, so a refusal
    does not say what exists in another tenant."""
    from fastapi import HTTPException

    from porth_common.shared_content.storage import authorize

    decision = authorize(store, caller, repository(repo), object_type, action, object_id,
                         tributary=tributary, to_group=to_group)
    if not decision:
        raise HTTPException(status_code=_STATUS.get(decision.reason, 403),
                            detail={"reason": decision.reason, "detail": decision.detail})
    item = store.get(repo, object_type, object_id)
    if item is None:
        raise HTTPException(status_code=404, detail={"reason": "object_not_found", "detail": ""})
    return item, decision


def refused(exc: Exception):
    """A move refusal, or a write that lost to another decision, as a 409 naming its reason."""
    from fastapi import HTTPException

    if isinstance(exc, Changed):
        return HTTPException(status_code=409, detail={
            "reason": "changed_meanwhile",
            "detail": "someone else changed this object first; read it again"})
    detail = {"reason": getattr(exc, "reason", "refused"), "detail": str(exc)}
    if getattr(exc, "blocking", None):
        detail["blocking"] = exc.blocking
    return HTTPException(status_code=409, detail=detail)


def receiving_group(environment: str, tenant_id: str, group_id: str):
    """*group_id* as Porth answers it, where something of *tenant_id*'s can be shared into it
    now (PORTH-722): one that tenant created, or another's that is open. None for any other.
    Refused (503) when Porth could not be asked."""
    from fastapi import HTTPException

    from porth_common import app_groups

    try:
        return app_groups.receiving_group(
            group_id, tenant_id=tenant_id, environment=environment,
            function_name=os.environ["PORTH_APP_GROUPS_FUNCTION"])
    except app_groups.AppGroupsError as exc:
        raise HTTPException(status_code=503, detail={
            "reason": "porth_unavailable",
            "detail": "could not ask about that group; try again"}) from exc


def ref(repo: str, object_type: str, object_id: str) -> ObjectRef:
    return ObjectRef(repo, object_type, object_id, owner_of(object_id))


def notifier():
    """Recall, withdrawal and take-out notices go on the bus named by
    SHARED_CONTENT_NOTICE_BUS; with none set, the track still records the act and no
    notice is sent."""
    bus = os.environ.get("SHARED_CONTENT_NOTICE_BUS", "")
    if not bus:
        return None
    from porth_common.shared_content.track import EventBusNotifier

    return EventBusNotifier(bus, source="ems.shared-content")
