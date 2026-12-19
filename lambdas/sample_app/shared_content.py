"""EMS's store for content shared across tenants (Porth repositories, ADR-Z13).

Two repositories, declared in deploy/sample-app/permissions.json:

* **invoice-templates**: each tenant owns its templates and may share one with its
  organisation or with every tenant; a reader may take up a copy when the owner allows.
* **glossary**: one shared root every tenant reads, like a small wiki (ElegansPedia's
  shape). A term is added from its writer's tenant through three approval points:
  the tenant, its organisation, then every tenant (PORTH-722, Richard 2026-12-18).
  It stays one row, owned by its writer's tenant, and each approval widens how far
  it reaches. A change to a term reached anywhere is a suggestion, approved at the
  term's widest point.

This is a *facts* store: it reads one row and hands Porth's check the facts. It never
decides who may do what; :func:`porth_common.shared_content.storage.authorize` does.

One table, its own (``SHARED_CONTENT_TABLE``), kept apart from the ledgers so the
sharing role, which reads across tenants, can reach nothing else. Keys:

====================================================  =====================================
pk                                                    what
====================================================  =====================================
``ENV#{env}#TENANT#{tenant}#REPO#{repo}``             a tenant's own objects
``ENV#{env}#ROOT#REPO#{repo}``                        a shared root's objects, assignments
``ENV#{env}#TRACK#{owner}#{repo}#{object}``           the track of one object
====================================================  =====================================

The first matches the tenant session policy's ``…#TENANT#{tenant}#*`` fence, so the
ordinary tenant role reads and writes its own objects and nothing else. Object ids
carry their owner (``{owner}:{uuid}``, ``root:{uuid}``) so the sharing API can address
another tenant's object without a lookup. An object in a tributary also carries the
``by-audience`` index key, which is how a reader finds what is shared with it; every
object found that way is checked again before it is returned. An object waiting at an
approval point, or carrying a suggested change, is indexed under ``pending`` instead,
so the people who decide find it; readers look there too, and the check decides.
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

from boto3.dynamodb.conditions import Key

from porth_common.shared_content import layout
from porth_common.shared_content.assignments import Assignment
from porth_common.shared_content.check import Caller, ObjectFacts
from porth_common.shared_content.declarations import RepositoryDefinition
from porth_common.shared_content.track import ObjectRef, TrackRecord

TABLE_ENV = "SHARED_CONTENT_TABLE"
AUDIENCE_INDEX = "by-audience"
ROOT = "root"
#: How many earlier versions of a glossary term are kept on its row.
HISTORY_KEEP = 20

_PERMISSIONS = Path(__file__).resolve().parents[2] / "deploy" / "sample-app" / "permissions.json"


@lru_cache(maxsize=1)
def repositories() -> dict[str, RepositoryDefinition]:
    """The declarations, from the same file the install registers with Porth: the deploy
    copies it into the bundle before ``sam build``; tests read it where it lives."""
    bundled = Path(__file__).resolve().parent / "permissions.json"
    path = bundled if bundled.exists() else _PERMISSIONS
    doc = json.loads(path.read_text())
    return {r["key"]: RepositoryDefinition.model_validate(r) for r in doc.get("repositories", [])}


def repository(key: str) -> RepositoryDefinition:
    return repositories()[key]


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


class SharedContentStore:
    """One environment's shared content, reached with whatever credentials *table* was
    built from: the tenant role on the owner routes, the sharing role behind the sharing
    authorizer. IAM, not this class, decides which partitions those reach."""

    def __init__(self, table: Any, environment: str) -> None:
        if not environment:
            raise ValueError("a shared-content store needs the environment")
        self.table = table
        self.env = environment

    # ---- keys -------------------------------------------------------------------------

    def partition(self, repo: str, owner: str | None) -> str:
        if owner is None:
            return f"ENV#{self.env}#ROOT#REPO#{repo}"
        return f"ENV#{self.env}#TENANT#{owner}#REPO#{repo}"

    @staticmethod
    def sort_key(object_type: str, object_id: str) -> str:
        return f"OBJ#{object_type}#{object_id}"

    def audience_key(self, repo: str, number: int, owner_org: str | None,
                     waiting: bool = False) -> str | None:
        """The index key a reader queries to find this object. Anything waiting for a
        decision (at an approval point, or *waiting*: a suggested change) is under
        ``pending``, where the people who decide look; otherwise the widest tributary
        it is shared to. A ``tenant`` tributary needs no key: its readers are the owner
        tenant, which reads its own partition. The check decides the rest."""
        definition = repository(repo)
        sharing = layout.read(number, layout.SHARING.name)
        pending = layout.read(number, layout.PENDING.name)
        if waiting or any(layout.has(pending, t.bit) for t in definition.tributaries):
            return f"ENV#{self.env}#AUD#{repo}#pending"
        audiences = {t.audience for t in definition.tributaries if layout.has(sharing, t.bit)}
        if "public" in audiences or "each-tenant" in audiences:
            return f"ENV#{self.env}#AUD#{repo}#public"
        if "organisation" in audiences and owner_org:
            return f"ENV#{self.env}#AUD#{repo}#org#{owner_org}"
        return None

    # ---- objects ----------------------------------------------------------------------

    def get(self, repo: str, object_type: str, object_id: str) -> dict | None:
        item = self.table.get_item(Key={
            "pk": self.partition(repo, owner_of(object_id)),
            "sk": self.sort_key(object_type, object_id),
        }).get("Item")
        return _plain(item) if item else None

    def put(self, repo: str, object_type: str, item: dict) -> dict:
        """Write one object. *item* carries object_id, owner_tenant_id,
        owner_organization_id, access_number and the content fields."""
        object_id = item["object_id"]
        owner = owner_of(object_id)
        if owner != item.get("owner_tenant_id"):
            raise ValueError("an object's id and its owner disagree")
        number = int(item["access_number"])
        layout.check_version(number)
        row = {
            **item,
            "pk": self.partition(repo, owner),
            "sk": self.sort_key(object_type, object_id),
            "repository": repo,
            "object_type": object_type,
            "updated_at": now(),
        }
        row.pop("apk", None)
        row.pop("ask", None)
        audience = self.audience_key(repo, number, item.get("owner_organization_id"),
                                     waiting=bool(item.get("suggestions")))
        if audience:
            row["apk"] = audience
            row["ask"] = f"{object_type}#{object_id}"
        self.table.put_item(Item={k: v for k, v in row.items() if v is not None})
        return {k: v for k, v in row.items() if k not in ("pk", "sk", "apk", "ask")}

    def delete(self, repo: str, object_type: str, object_id: str) -> None:
        self.table.delete_item(Key={
            "pk": self.partition(repo, owner_of(object_id)),
            "sk": self.sort_key(object_type, object_id),
        })

    def list_owned(self, repo: str, object_type: str, owner: str | None) -> list[dict]:
        items: list[dict] = []
        kwargs = {"KeyConditionExpression": Key("pk").eq(self.partition(repo, owner))
                  & Key("sk").begins_with(f"OBJ#{object_type}#")}
        while True:
            page = self.table.query(**kwargs)
            items += [_plain(i) for i in page.get("Items", [])]
            if "LastEvaluatedKey" not in page:
                return [_public(i) for i in items]
            kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    def list_candidates(self, repo: str, object_type: str, caller: Caller) -> list[dict]:
        """Every object *caller* might reach, once each: the shared root's, their own
        tenant's, and what the index holds for everyone, for their organisation and
        waiting for a decision. Not yet checked: the caller checks each."""
        found = {i["object_id"]: i for i in self.list_owned(repo, object_type, None)}
        found.update((i["object_id"], i) for i in self.list_owned(repo, object_type, caller.tenant_id))
        for item in (self.list_shared_with(repo, object_type, caller)
                     + self.list_shared_with(repo, object_type, caller, pending=True)):
            found.setdefault(item["object_id"], item)
        return list(found.values())

    def list_shared_with(self, repo: str, object_type: str, caller: Caller,
                         *, pending: bool = False) -> list[dict]:
        """Candidates shared with *caller*: public ones and its organisation's (or, with
        *pending*, those waiting for approval). Not yet checked: the caller checks each."""
        keys = [f"ENV#{self.env}#AUD#{repo}#pending"] if pending else (
            [f"ENV#{self.env}#AUD#{repo}#public"]
            + ([f"ENV#{self.env}#AUD#{repo}#org#{caller.organization_id}"]
               if caller.organization_id else [])
        )
        found: list[dict] = []
        for apk in keys:
            kwargs = {"IndexName": AUDIENCE_INDEX,
                      "KeyConditionExpression": Key("apk").eq(apk)
                      & Key("ask").begins_with(f"{object_type}#")}
            while True:
                page = self.table.query(**kwargs)
                found += [_plain(i) for i in page.get("Items", [])]
                if "LastEvaluatedKey" not in page:
                    break
                kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
        return [_public(i) for i in found]

    # ---- the check's facts (FactsStore) -----------------------------------------------

    def facts(self, repository: str, object_type: str, object_id: str,
              caller: Caller) -> ObjectFacts | None:
        try:
            item = self.get(repository, object_type, object_id)
        except ValueError:
            return None
        if item is None:
            return None
        return ObjectFacts(
            access_number=int(item["access_number"]),
            owner_tenant_id=item.get("owner_tenant_id"),
            owner_organization_id=item.get("owner_organization_id"),
            assigned_roles=frozenset(self.roles_held(repository, caller)),
            writer_user_id=item.get("writer_user_id"),
        )

    # ---- assignments (AssignmentStore) on a shared root ---------------------------------

    def _assignment_sk(self, a: Assignment) -> str:
        return f"ASSIGN#{a.role}#{a.tenant_id}#{a.user_id}"

    def roles_held(self, repo: str, caller: Caller) -> set[str]:
        definition = repository(repo)
        held = set()
        for role in definition.assigned_roles:
            sk = f"ASSIGN#{role}#{caller.tenant_id}#{caller.user_id}"
            if self.table.get_item(Key={"pk": self.partition(repo, None), "sk": sk}).get("Item"):
                held.add(role)
        return held

    def holders(self, repository: str, root: str, role: str) -> list[Assignment]:
        page = self.table.query(KeyConditionExpression=Key("pk").eq(self.partition(repository, None))
                                & Key("sk").begins_with(f"ASSIGN#{role}#"))
        return [Assignment(repository, root, role, i["tenant_id"], i["user_id"])
                for i in page.get("Items", [])]

    def put_assignment(self, a: Assignment, organization_id: str | None = None) -> None:
        """Record an assignment. The appointee's organisation is kept for the screens
        (who approves where); the check never reads it."""
        row = {"pk": self.partition(a.repository, None), "sk": self._assignment_sk(a),
               "tenant_id": a.tenant_id, "user_id": a.user_id, "role": a.role, "at": now()}
        if organization_id:
            row["organization_id"] = organization_id
        self.table.put_item(Item=row)

    def assignment(self, a: Assignment) -> dict | None:
        item = self.table.get_item(Key={"pk": self.partition(a.repository, None),
                                        "sk": self._assignment_sk(a)}).get("Item")
        return _plain(item) if item else None

    def assignments(self, repo: str) -> list[dict]:
        """Every assignment on *repo*'s root: role, tenant, user, organisation, when."""
        rows: list[dict] = []
        kwargs = {"KeyConditionExpression": Key("pk").eq(self.partition(repo, None))
                  & Key("sk").begins_with("ASSIGN#")}
        while True:
            page = self.table.query(**kwargs)
            rows += [_public(_plain(i)) for i in page.get("Items", [])]
            if "LastEvaluatedKey" not in page:
                return rows
            kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    def delete_assignment(self, a: Assignment) -> None:
        self.table.delete_item(Key={"pk": self.partition(a.repository, None),
                                    "sk": self._assignment_sk(a)})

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


def _public(item: dict) -> dict:
    return {k: v for k, v in item.items() if k not in ("pk", "sk", "apk", "ask")}


def describe(repo: str, item: dict) -> dict:
    """An object as the screens show it: its content plus where it sits and what its
    owner allowed, read from the access number by name."""
    number = int(item["access_number"])
    definition = repository(repo)
    from porth_common.shared_content import moves

    return {
        **{k: v for k, v in item.items() if k != "access_number"},
        "tributaries": moves.tributaries_of(number, definition),
        "licence": layout.read(number, layout.LICENCE_AUDIENCE.name),
        "copying_allowed": bool(layout.read(number, layout.COPYING_ALLOWED.name)),
    }


def permissions(repo: str, object_type: str, item: dict, caller: Caller,
                assigned: frozenset[str]) -> dict:
    """What one object carries and what it allows, for a screen to show.

    Read from the object (its access number, owner and writer) and the repository's
    declaration (which object role may do which action). ``you`` is what Porth's check
    decides for *caller* on each action today, with its reason; *assigned* is the
    appointments the store records for them. Nothing here grants anything."""
    from dataclasses import replace

    from porth_common.shared_content import check, moves
    from porth_common.shared_content.declarations import AUDIENCE, OWNER, WRITER

    definition = repository(repo)
    declared = definition.object_type(object_type)
    number = int(item["access_number"])
    enabled = layout.read(number, layout.OBJECT_ACCESS.name)
    by_bit = sorted(declared.actions, key=lambda a: a.bit)
    on = {a.key: bool(enabled & layout.bit(a.bit)) for a in by_bit}
    facts = ObjectFacts(
        access_number=number,
        owner_tenant_id=item.get("owner_tenant_id"),
        owner_organization_id=item.get("owner_organization_id"),
        assigned_roles=assigned,
        writer_user_id=item.get("writer_user_id"),
    )
    roles = []
    for role in (WRITER, AUDIENCE, *definition.assigned_roles, OWNER):
        point = definition.approval_point(role)
        roles.append({"role": role, "point": point.key if point else None,
                      "actions": [a.key for a in by_bit if role in a.object_roles and on[a.key]]})
    # The roles the caller holds on the object, whatever Porth permissions they hold.
    spec = check.prepare(replace(caller, permissions=frozenset(definition.permissions())),
                         definition, object_type, by_bit[0].key)
    held = sorted(spec.roles_held(facts)) if isinstance(spec, check.CheckSpec) else []
    decisions = []
    for action in by_bit:
        prepared = check.prepare(caller, definition, object_type, action.key)
        decision = prepared if isinstance(prepared, check.Decision) else prepared.evaluate(facts)
        decisions.append({"action": action.key, "allowed": decision.allowed,
                          "reason": decision.reason, "detail": decision.detail})
    where = moves.tributaries_of(number, definition)
    return {
        "object_id": item.get("object_id"),
        "access_number": hex(number),
        "fields": layout.decode(number),
        "owner_tenant_id": item.get("owner_tenant_id"),
        "owner_organization_id": item.get("owner_organization_id"),
        "writer_user_id": item.get("writer_user_id"),
        "approved_at": where["shared"],
        "waiting_at": where["pending"],
        "switches": [{"action": a.key, "bit": a.bit, "on": on[a.key]} for a in by_bit],
        "roles": roles,
        "you": {"roles": held, "actions": decisions},
    }


def caller_of(director: Any) -> Caller:
    """The Caller for an owner route, from the ordinary Director."""
    ctx = getattr(director, "_raw_context", None) or {}
    permissions = ctx.get("permissions") or ""
    if isinstance(permissions, str):
        permissions = [p for p in permissions.split(",") if p]
    return Caller(
        tenant_id=director.tenant_id,
        user_id=director.porth_user_id or director.user_id or ctx.get("external_id", ""),
        permissions=frozenset(permissions),
        organization_id=ctx.get("organization_id") or None,
        surface=ctx.get("surface") or None,
        hatch=ctx.get("hatch") or None,
        platform_operator=bool(getattr(director, "is_platform_operator", False)),
    )


def store_for(director: Any) -> SharedContentStore:
    return SharedContentStore(director.table(os.environ[TABLE_ENV]), director.environment)


# ---- acting on one object, for both APIs ---------------------------------------------

#: A refusal reason → the status a screen should show.
_STATUS = {"object_not_found": 404, "object_not_reachable": 404, "no_session": 401}


def require(store: SharedContentStore, caller: Caller, repo: str, object_type: str,
            action: str, object_id: str) -> dict:
    """The object, once Porth's check allows *caller* to do *action* to it. Refused →
    an HTTP error naming the reason. An object the caller cannot reach reads as missing,
    so a refusal does not say what exists in another tenant."""
    from fastapi import HTTPException

    from porth_common.shared_content.storage import authorize

    decision = authorize(store, caller, repository(repo), object_type, action, object_id)
    if not decision:
        raise HTTPException(status_code=_STATUS.get(decision.reason, 403), detail=decision.reason)
    item = store.get(repo, object_type, object_id)
    if item is None:
        raise HTTPException(status_code=404, detail="object_not_found")
    return item


def refused(exc: Exception):
    """A move or assignment refusal as a 409 naming its reason."""
    from fastapi import HTTPException

    detail = {"reason": getattr(exc, "reason", "refused"), "detail": str(exc)}
    if getattr(exc, "blocking", None):
        detail["blocking"] = exc.blocking
    return HTTPException(status_code=409, detail=detail)


def ref(repo: str, object_type: str, object_id: str) -> ObjectRef:
    return ObjectRef(repo, object_type, object_id, owner_of(object_id))


def notifier():
    """Recall and withdrawal notices go on the bus named by SHARED_CONTENT_NOTICE_BUS;
    with none set, the track still records the act and no notice is sent."""
    bus = os.environ.get("SHARED_CONTENT_NOTICE_BUS", "")
    if not bus:
        return None
    from porth_common.shared_content.track import EventBusNotifier

    return EventBusNotifier(bus, source="ems.shared-content")
