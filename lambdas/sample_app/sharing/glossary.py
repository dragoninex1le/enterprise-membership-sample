"""The shared glossary, on groups and approver groups (PORTH-779), behind the sharing
authorizer.

EMS's glossary works like a small wiki, shaped like ElegansPedia: one shared root every
tenant reads. Every route is here, on the sharing API.

1. **A private addition.** Writing a term needs ``glossary.write``, the one permission
   the glossary has. The term is owned by the writer's default group (the tenant's
   whole-tenant group when they are in none); that group sees it and may edit, delete
   and share it.
2. **Proposed to the whole tenant**, then **the whole organisation**, then **everyone**.
   Each step waits for that step's approver group (set in Porth's administration,
   PORTH-766: the tenant's for the tenant step, the organisation's, then everyone's),
   which approves or declines. A decline clears that step's waiting flag; the term keeps
   the reach it had. A tenant in no organisation skips the organisation step.
3. **Approved at a step**, the term reaches that wide group, whose users may view it and
   suggest a change. From then on edits are held, the owner group's own included, for
   the approver group of the widest step the term is shared through; readers keep the
   approved text. That approver group may also take the term back out of its step, and
   every step after it.
4. **Approved at the last step (everyone), the term joins the shared root** (PORTH-770).
   A new root object takes its text and history, owned by the root's owner group (set
   in Porth's administration; Porth's marker ``root:{repository}`` stands for it, so a
   new owner group acts with nothing rewritten). The addition is closed: its identifier
   resolves to the root term through the track, and its held edits move to the root.
   On a root term the owner group's edits go live, readers' suggestions wait on the
   root's desk for the owner group, and nothing is approved, declined or taken out.

Who may do what is Porth's check, on every request: the caller's groups (their own, the
whole tenant, the organisation, everyone, and the approver groups the session carries),
then the term's own flags. No route here reads a permission except writing a new term.
"""

from __future__ import annotations

import re
from dataclasses import asdict, replace

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from porth_common.models import group as groups
from porth_common.shared_content import check, layout, moves
from porth_common.shared_content import track as tr
from porth_common.shared_content.check import Caller

from .. import shared_content as sc
from .session import context

REPO, TYPE = "glossary", "term"
#: The steps, narrowest first.
STEPS = ("tenant", "organisation", "everyone")

router = APIRouter(prefix="/shared/glossary", tags=["shared glossary"])


class TermBody(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    #: Markdown. ``[[Other term]]`` links to another term by title.
    body: str = Field("", max_length=20000)
    see_also: list[str] = Field(default_factory=list, max_length=20)


class StepBody(BaseModel):
    group: str


class ReasonedStepBody(StepBody):
    reason: str = Field("", max_length=2000)


class ReasonBody(BaseModel):
    reason: str = Field("", max_length=2000)


class OwnerBody(BaseModel):
    group_id: str = Field(min_length=1)


def _repo():
    return sc.repository(REPO)


def _type():
    return _repo().object_type(TYPE)


def _step(key: str) -> str:
    if key not in STEPS:
        raise HTTPException(status_code=422, detail={"reason": "no_such_step",
                                                     "detail": f"no such step: {key!r}"})
    return key


def slug(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")


def with_history(item: dict, body: dict, user: str) -> dict:
    """The term with *body* (title, body, see_also) applied, its previous text kept."""
    history = list(item.get("history") or [])
    if item.get("body") is not None:
        history.append({"title": item.get("title"), "body": item.get("body"),
                        "edited_by": item.get("edited_by"), "at": item.get("updated_at")})
    fields = {k: body.get(k, item.get(k)) for k in ("title", "body", "see_also")}
    return {**item, **fields, "slug": slug(fields["title"]), "edited_by": user,
            "history": history[-sc.HISTORY_KEEP:]}


def in_root(item: dict) -> bool:
    """Whether the term is a root object (part of the shared root), not a tenant's addition."""
    return sc.owner_of(item["object_id"]) is None


def held_at(item: dict) -> str | None:
    """The step whose approver group decides edits to the term; None while edits go live
    (always, on a root term: its owner group's edits go live)."""
    return moves.edit_held_at(int(item["access_number"]), _type(), root=in_root(item))


def describe(item: dict) -> dict:
    """A term as the screens show it, with where it stands."""
    out = sc.describe(REPO, TYPE, item)
    shared = out["shared"]
    out["status"] = {
        "shared": shared,
        "waiting": out["waiting"],
        "widest": next((s for s in reversed(STEPS) if s in shared), None),
        "edits_decided_at": held_at(item),
        "sent_back": item.get("sent_back"),
        "taken_out": item.get("taken_out"),
        "in_root": in_root(item),
        "promoted_from": item.get("promoted_from"),
    }
    return out


def _mine(s: dict, caller: Caller) -> bool:
    return s.get("by_user") == caller.user_id and s.get("by_tenant") == caller.tenant_id


def _term(item: dict, held: list[dict], caller: Caller) -> dict:
    """A term as one caller has it: only their own held edits, and their own sent back."""
    out = describe(item)
    out.pop("returned", None)
    out["my_suggestions"] = [s for s in held if _mine(s, caller)]
    out["my_returned"] = [s for s in item.get("returned") or [] if _mine(s, caller)]
    return out


def _as_reader(caller: Caller) -> Caller:
    """The caller without their approver groups: what has reached them as a reader."""
    return replace(caller, approves=frozenset())


def _write(store, item: dict, *, was: int) -> dict:
    try:
        return store.put(REPO, TYPE, item, expect=was)
    except sc.Changed as exc:
        raise sc.refused(exc) from exc


def _move(store, caller, item, decision, number: int, act: str, **extra) -> dict:
    """Write the moved term (if nothing else moved it first), put its held edits on the
    desk that decides them now, and record the act."""
    track = {k: extra.pop(k) for k in ("tributary", "reason") if k in extra}
    saved = _write(store, {**item, **extra, "access_number": number}, was=int(item["access_number"]))
    for s in store.rehome_suggestions(REPO, TYPE, saved, held_at(saved)):
        # Nothing decides it any more (the term left every step needing approval): it goes
        # back to whoever made it, as sent back.
        saved = _write(store, _returned(saved, s, caller, "no step decides edits any more"),
                       was=number)
    store.append(tr.record(act, sc.ref(REPO, TYPE, item["object_id"]), caller, rule="allowed",
                           number=number, group=decision.group, scope=decision.scope, **track))
    return describe(saved)


def _returned(item: dict, suggestion: dict, caller: Caller, reason: str) -> dict:
    back = {**suggestion, "reason": reason, "declined_by": caller.user_id,
            "declined_by_tenant": caller.tenant_id, "declined_at": sc.now()}
    return {**item, "returned": [*(item.get("returned") or []), back][-sc.HISTORY_KEEP:]}


# ---- reading -----------------------------------------------------------------------------


@router.get("")
def read_glossary(ctx=Depends(context)) -> list[dict]:
    """Every term shared with a wide group the reader is in: their tenant, their
    organisation, everyone. Each checked as a reader (an approver's view of a term
    waiting at their step is the desk, not the glossary)."""
    store, caller, _ = ctx
    reader = _as_reader(caller)
    found = [i for i in store.audience(REPO, TYPE, caller)
             if check.check(reader, _repo(), TYPE, "view", sc.facts_of(i))]
    return sorted((_term(i, [], caller) for i in found), key=lambda t: t.get("title", "").lower())


@router.get("/mine")
def my_terms(ctx=Depends(context)) -> list[dict]:
    """Every term the reader's groups own, each with where it stands."""
    store, caller, _ = ctx
    return sorted((describe(i) for i in store.mine(REPO, TYPE, caller)),
                  key=lambda t: t.get("title", "").lower())


@router.get("/me")
def me(ctx=Depends(context)) -> dict:
    """Who the reader is to the glossary: their groups, the group a new term of theirs
    takes, whether they may write one, and the desks their approver groups have."""
    store, caller, _ = ctx
    return {
        "tenant_id": caller.tenant_id, "user_id": caller.user_id,
        "organization_id": caller.organization_id,
        "groups": sorted(check.groups_held(caller)),
        "default_group": caller.default_group,
        "may_write": bool(check.may_create(caller, _repo(), TYPE)),
        "desks": [asdict(d) for d in check.desks(caller, _repo())],
        "owns_root": _repo().id in caller.owns_roots,
        "steps": [{"group": t.group, "after": t.after, "rights": t.rights,
                   "requires_approval": t.requires_approval} for t in _type().tributaries],
    }


@router.get("/desk")
def desk(ctx=Depends(context)) -> list[dict]:
    """What waits for the reader's approver groups: terms proposed at a step they
    approve, and edits held for them. One index query per desk; each entry checked."""
    store, caller, _ = ctx
    out = []
    for d in check.desks(caller, _repo()):
        for row in store.waiting(REPO, d.object_type, d.tributary, d.scope):
            kind = row.pop("sk")
            if kind == sc.OBJECT:
                if (check.check(caller, _repo(), TYPE, "approve", sc.facts_of(row), tributary=d.tributary)
                        and not sc.had_a_hand(row, caller)):
                    out.append({"kind": "proposal", "step": d.tributary, "scope": d.scope,
                                "group": d.group, "term": describe(row)})
            elif kind.startswith("SUGGESTION#"):
                term = store.get(REPO, TYPE, row["object_id"])
                if (term and check.check(caller, _repo(), TYPE, "decide-edit", sc.facts_of(term))
                        and _author(row) != sc.hand_of(caller)):
                    out.append({"kind": "change", "step": d.tributary, "scope": d.scope,
                                "group": d.group, "suggestion": row, "term": describe(term)})
    if _repo().id in caller.owns_roots:
        # The root's desk: what readers suggest for root terms, for its owner group.
        for row in store.waiting(REPO, TYPE, sc.ROOT_DESK, "*"):
            if not row.pop("sk").startswith("SUGGESTION#"):
                continue
            term = store.get(REPO, TYPE, row["object_id"])
            if (term and check.check(caller, _repo(), TYPE, "decide-edit", sc.facts_of(term))
                    and _author(row) != sc.hand_of(caller)):
                out.append({"kind": "change", "step": sc.ROOT_DESK, "scope": "*",
                            "group": groups.root_owner(_repo().id), "suggestion": row,
                            "term": describe(term)})
    return sorted(out, key=lambda e: e["term"].get("title", "").lower())


def _resolved(store, object_id: str) -> str:
    """*object_id*, or, for an addition promoted into the shared root, the root term it
    became: from the row the closed addition left, else from the track (PORTH-770)."""
    try:
        addition = sc.ref(REPO, TYPE, object_id)
    except ValueError:
        return object_id
    if addition.tenant_id is None or store.get(REPO, TYPE, object_id) is not None:
        return object_id
    pointer = store.moved_to(REPO, TYPE, object_id)
    if pointer:
        return pointer
    moved = tr.promoted_to(store, addition)
    return moved.object_id if moved else object_id


@router.get("/{object_id}")
def read_term(object_id: str, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    object_id = _resolved(store, object_id)
    sc.require(store, caller, REPO, TYPE, "view", object_id)
    item, _, held = store.read(REPO, TYPE, object_id)
    return _term(item, held, caller)


@router.get("/{object_id}/permissions")
def term_permissions(object_id: str, ctx=Depends(context)) -> dict:
    """What the term carries, how far it reaches, and what Porth's check decides for the
    reader on every act, with the group that decides it. Whoever may view the term may
    see this. Nothing here grants anything."""
    store, caller, _ = ctx
    sc.require(store, caller, REPO, TYPE, "view", object_id)
    item, group_rows, _ = store.read(REPO, TYPE, object_id)
    facts = sc.facts_of(item, group_rows)
    number = facts.access_number
    enabled = layout.read(number, layout.OBJECT_ACCESS.name)
    where = moves.shared_with(number)
    acts: list[tuple[str, str | None]] = [(f, None) for f in layout.OBJECT_FLAGS]
    acts += [(a, None) for a in check.OWNER_ACTS]
    for t in _type().tributaries:
        if t.requires_approval:
            acts += [(a, t.group) for a in ("approve", "decline", "take-out")]
    acts.append(("decide-edit", None))
    decisions = []
    own = sc.had_a_hand(item, caller)
    for action, step in acts:
        prepared = check.prepare(caller, _repo(), TYPE, action, step)
        d = prepared if isinstance(prepared, check.Decision) else prepared.evaluate(facts)
        entry = {"action": action, "step": step, "allowed": d.allowed, "reason": d.reason,
                 "detail": d.detail, "group": d.group, "audience": d.audience}
        if d.allowed and own and action in ("approve", "decline"):
            # Porth's check allows the group; EMS's own rule refuses the person.
            entry.update(allowed=False, reason=sc.HAD_A_HAND,
                         detail="EMS's rule: you created, proposed or edited this since it "
                                "was last approved")
        decisions.append(entry)
    spec = check.prepare(caller, _repo(), TYPE, "view")
    reach = spec.reach(facts) if isinstance(spec, check.CheckSpec) else []
    return {
        "object_id": object_id,
        "access_number": hex(number),
        "fields": layout.decode(number),
        "owner_tenant_id": facts.owner_tenant_id,
        "owner_organization_id": facts.owner_organization_id,
        "owner_group": facts.owner_group,
        "hands": sorted(sc.hands_of(item)),
        "flags": [{"flag": f, "bit": b, "on": layout.has(enabled, b)}
                  for f, b in layout.OBJECT_FLAGS.items()],
        "steps": [{"group": t.group, "after": t.after, "rights": t.rights,
                   "requires_approval": t.requires_approval,
                   "shared": t.group in where["shared"], "waiting": t.group in where["pending"],
                   "scope": sc.scope_at(t.group, facts.owner_tenant_id, facts.owner_organization_id)}
                  for t in _type().tributaries],
        "group_rows": group_rows,
        "you": {
            "groups": sorted(check.groups_held(caller)),
            "reach": [{**check.reached_through(g),
                       "rights": [f for f, b in layout.OBJECT_FLAGS.items() if layout.has(r, b)]}
                      for g, r in reach],
            "actions": decisions,
        },
    }


# ---- the owner group's side ----------------------------------------------------------------


@router.post("", status_code=201)
def write_term(body: TermBody, ctx=Depends(context)) -> dict:
    """A private addition, owned by the writer's default group (their whole-tenant group
    when they are in none). Only that group sees it until it is proposed."""
    store, caller, _ = ctx
    decision = check.may_create(caller, _repo(), TYPE)
    if not decision:
        raise HTTPException(status_code=403, detail={"reason": decision.reason, "detail": decision.detail})
    item = with_history({}, body.model_dump(), caller.user_id)
    item.update(object_id=sc.new_id(caller.tenant_id), owner_tenant_id=caller.tenant_id,
                owner_organization_id=caller.organization_id, owner_group=decision.group,
                created_by=caller.user_id, created_at=sc.now(), history=[],
                access_number=layout.build(object_access=layout.ALL_FLAGS & ~layout.flags("take-up")))
    item["hands"] = sc.hands(item, "create", sc.hand_of(caller))
    try:
        return describe(store.put(REPO, TYPE, item, expect=None))
    except sc.Changed as exc:
        raise sc.refused(exc) from exc


@router.put("/{object_id}")
def edit_term(object_id: str, body: TermBody, response: Response, ctx=Depends(context)) -> dict:
    """The owner group edits the term. Before any step needing approval it goes live;
    after one, it is held for that step's approver group (202) and readers keep the
    approved text."""
    store, caller, _ = ctx
    item, _ = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    step = held_at(item)
    if step is not None:
        response.status_code = 202
        return {"held": True, "step": step, "suggestion": _hold(store, caller, item, body, step)}
    number = int(item["access_number"])
    edited = with_history(item, body.model_dump(), caller.user_id)
    return describe(_write(store, {**edited, "hands": sc.hands(item, "edit", sc.hand_of(caller))},
                           was=number))


def _hold(store, caller: Caller, item: dict, body: TermBody, step: str) -> dict:
    suggestion = {**body.model_dump(), "id": sc.new_id(caller.tenant_id).split(":")[1],
                  "by_user": caller.user_id, "by_tenant": caller.tenant_id, "at": sc.now()}
    return store.put_suggestion(REPO, TYPE, item, suggestion, step)


@router.post("/{object_id}/share")
def propose(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    """The owner group proposes the term at the next step. It waits there for that
    step's approver group. Out of order is refused; a tenant in no organisation skips
    the organisation step."""
    store, caller, _ = ctx
    step = _step(body.group)
    item, decision = sc.require(store, caller, REPO, TYPE, "share", object_id)
    try:
        number = moves.share(int(item["access_number"]), _type(), step,
                             owner_has_organisation=bool(item.get("owner_organization_id")))
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    return _move(store, caller, item, decision, number, "share", tributary=step,
                 sent_back=None, proposed_at=sc.now(),
                 hands=sc.hands(item, "share", sc.hand_of(caller)))


@router.post("/{object_id}/unshare")
def remove_access(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    """The owner group withdraws a proposal still waiting, or removes access from a step
    and every step after it."""
    store, caller, _ = ctx
    step = _step(body.group)
    item, decision = sc.require(store, caller, REPO, TYPE, "unshare", object_id)
    try:
        number = moves.unshare(int(item["access_number"]), _type(), step)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    return _move(store, caller, item, decision, number, "unshare", tributary=step)


@router.put("/{object_id}/owner")
def change_owner(object_id: str, body: OwnerBody, ctx=Depends(context)) -> dict:
    """The owner group hands the term to another group of its tenant (or the whole
    tenant). It never leaves the tenant."""
    store, caller, _ = ctx
    item, decision = sc.require(store, caller, REPO, TYPE, "change-owner", object_id)
    try:
        group = moves.change_owner(item.get("owner_tenant_id"), body.group_id)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    number = int(item["access_number"])
    saved = _write(store, {**item, "owner_group": group}, was=number)
    store.append(tr.record("change-owner", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=number, group=decision.group, to_group=group))
    return describe(saved)


# response_model=None, response_class=Response: FastAPI 0.111 (the Lambda's pin) reads
# `-> None` under `from __future__ import annotations` as a response model and refuses a 204.
@router.delete("/{object_id}", status_code=204, response_model=None, response_class=Response)
def delete_term(object_id: str, ctx=Depends(context)) -> None:
    """The owner group deletes a term nobody else reads and nothing waits on. A term
    others read has access removed first, except a root term: its root's owner group
    removes it from the shared glossary."""
    store, caller, _ = ctx
    item, decision = sc.require(store, caller, REPO, TYPE, "delete", object_id)
    where = moves.shared_with(int(item["access_number"]))
    if not in_root(item) and (where["shared"] or where["pending"]):
        raise HTTPException(status_code=409, detail={
            "reason": "still_shared",
            "detail": f"shared with {where['shared']}, waiting at {where['pending']}; remove access first"})
    store.append(tr.record("delete", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=int(item["access_number"]), group=decision.group))
    store.delete(REPO, TYPE, object_id)


# ---- approver groups ---------------------------------------------------------------------


@router.post("/{object_id}/approve")
def approve(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    """The step's approver group approves the term waiting there: it now reaches that
    step's group."""
    store, caller, _ = ctx
    step = _step(body.group)
    item, decision = sc.require(store, caller, REPO, TYPE, "approve", object_id, tributary=step)
    if sc.had_a_hand(item, caller):
        raise sc.refuse_own("created, proposed or edited this since it was last approved")
    if moves.promotes(_repo(), _type(), step):
        return _promote(store, caller, item, decision, step)
    try:
        number = moves.approve(int(item["access_number"]), _type(), step)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    return _move(store, caller, item, decision, number, "approve", tributary=step,
                 approved_at=sc.now(), sent_back=None, taken_out=None,
                 hands=sc.hands(item, "approve"))


#: What a root term takes from the addition it was promoted from.
_CONTENT = ("title", "body", "see_also", "slug", "history", "created_by", "created_at", "edited_by")


def _promote(store, caller: Caller, item: dict, decision, step: str) -> dict:
    """The last step's approval: the addition becomes a root term (PORTH-770).

    The addition is closed first, conditional on the access number the approval was
    decided on, so two approvers at once make one root term and the other reads
    ``changed_meanwhile``. Then the root term is written, the addition's held edits move
    to the root's desk, the promotion is recorded (the track is how the addition's
    identifier resolves to the root term), and the addition's partition is removed."""
    was = int(item["access_number"])
    try:
        number = moves.promote(was, _type(), step)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    root_id = sc.new_id(None)
    _write(store, {**item, "access_number": moves.moved(was), "promoted_to": root_id}, was=was)
    _, _, held = store.read(REPO, TYPE, item["object_id"])
    root = {
        **{k: item[k] for k in _CONTENT if k in item},
        "object_id": root_id, "owner_tenant_id": None, "owner_organization_id": None,
        "owner_group": groups.root_owner(_repo().id), "access_number": number,
        "approved_at": sc.now(),
        "promoted_from": {"object_id": item["object_id"], "tenant_id": item.get("owner_tenant_id"),
                          "group": item.get("owner_group")},
    }
    root["hands"] = sc.hands(root, "approve")  # approved: only its creator now
    try:
        saved = store.put(REPO, TYPE, root, expect=None)
    except sc.Changed as exc:
        raise sc.refused(exc) from exc
    for suggestion in held:
        store.put_suggestion(REPO, TYPE, saved, suggestion, sc.ROOT_DESK)
    store.append(tr.promoted(sc.ref(REPO, TYPE, item["object_id"]), sc.ref(REPO, TYPE, root_id),
                             caller, rule="allowed", tributary=step, group=decision.group,
                             number=number))
    store.close(REPO, TYPE, item["object_id"], root_id)
    return describe(saved)


@router.post("/{object_id}/decline")
def decline(object_id: str, body: ReasonedStepBody, ctx=Depends(context)) -> dict:
    """The step's approver group sends the term back, with a reason its owner group
    reads. It stops waiting there and keeps the reach it had."""
    store, caller, _ = ctx
    step = _step(body.group)
    item, decision = sc.require(store, caller, REPO, TYPE, "decline", object_id, tributary=step)
    if sc.had_a_hand(item, caller):
        raise sc.refuse_own("created, proposed or edited this since it was last approved")
    try:
        number = moves.decline(int(item["access_number"]), _type(), step)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    sent_back = {"step": step, "reason": body.reason, "by_user": caller.user_id,
                 "by_tenant": caller.tenant_id, "at": sc.now()}
    return _move(store, caller, item, decision, number, "decline", tributary=step,
                 reason=body.reason or None, sent_back=sent_back)


@router.post("/{object_id}/take-out")
def take_out(object_id: str, body: ReasonedStepBody, ctx=Depends(context)) -> dict:
    """The step's approver group takes an approved term back out of its step, and every
    step after it. Its owner tenant is told."""
    store, caller, _ = ctx
    step = _step(body.group)
    item, decision = sc.require(store, caller, REPO, TYPE, "take-out", object_id, tributary=step)
    try:
        number = moves.take_out(int(item["access_number"]), _type(), step)
    except moves.MoveRefused as exc:
        raise sc.refused(exc) from exc
    taken_out = {"step": step, "reason": body.reason, "by_user": caller.user_id,
                 "by_tenant": caller.tenant_id, "at": sc.now()}
    out = _move(store, caller, item, decision, number, "take-out", tributary=step,
                reason=body.reason or None, taken_out=taken_out)
    notifier = sc.notifier()
    if notifier:
        tr.notify_owner_taken_out(sc.ref(REPO, TYPE, object_id), step, caller, notifier,
                                  reason=body.reason or None)
    return out


@router.post("/{object_id}/suggestions", status_code=201)
def suggest(object_id: str, body: TermBody, ctx=Depends(context)) -> dict:
    """A reader suggests a change. It waits for the approver group of the widest step the
    term is shared through; until then every reader sees the current text."""
    store, caller, _ = ctx
    item, _ = sc.require(store, caller, REPO, TYPE, "suggest", object_id)
    step = sc.ROOT_DESK if in_root(item) else held_at(item)
    if step is None:
        raise HTTPException(status_code=409, detail={
            "reason": "edits_go_live",
            "detail": "no step needing approval shares this term yet; its owner group edits it"})
    return _hold(store, caller, item, body, step)


def _author(s: dict) -> str:
    return sc.hand(s.get("by_tenant"), s.get("by_user"))


def _deciding(store, caller, object_id: str, suggestion_id: str):
    """The held edit, once Porth's check lets *caller*'s group decide it and EMS's rule
    lets *caller*: whoever made it never decides it (PORTH-786)."""
    item, decision = sc.require(store, caller, REPO, TYPE, "decide-edit", object_id)
    _, _, held = store.read(REPO, TYPE, object_id)
    found = next((s for s in held if s["id"] == suggestion_id), None)
    if found is None:
        raise HTTPException(status_code=404, detail={"reason": "no_such_suggestion", "detail": ""})
    if _author(found) == sc.hand_of(caller):
        raise sc.refuse_own("made this edit")
    return item, decision, found


@router.post("/{object_id}/suggestions/{suggestion_id}/accept")
def accept_suggestion(object_id: str, suggestion_id: str, ctx=Depends(context)) -> dict:
    """The deciding approver group accepts a held edit: the term takes the new text, and
    the old is kept in its history."""
    store, caller, _ = ctx
    item, decision, s = _deciding(store, caller, object_id, suggestion_id)
    number = int(item["access_number"])
    saved = _write(store, {**with_history(item, s, s["by_user"]),
                           "hands": sc.hands(item, "accept-edit", _author(s))}, was=number)
    store.delete_suggestion(REPO, TYPE, object_id, s)
    store.append(tr.record("accept-edit", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=number, group=decision.group, tributary=decision.tributary,
                           scope=decision.scope))
    return describe(saved)


@router.post("/{object_id}/suggestions/{suggestion_id}/reject")
def reject_suggestion(object_id: str, suggestion_id: str, body: ReasonBody,
                      ctx=Depends(context)) -> dict:
    """The deciding approver group sends a held edit back, with a reason whoever made it
    reads."""
    store, caller, _ = ctx
    item, decision, s = _deciding(store, caller, object_id, suggestion_id)
    number = int(item["access_number"])
    saved = _write(store, _returned(item, s, caller, body.reason), was=number)
    store.delete_suggestion(REPO, TYPE, object_id, s)
    store.append(tr.record("reject-edit", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=number, group=decision.group, tributary=decision.tributary,
                           scope=decision.scope, reason=body.reason or None))
    return describe(saved)
