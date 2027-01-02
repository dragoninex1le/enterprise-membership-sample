"""Approval by approver groups, the same for every EMS repository that needs it: the
glossary (PORTH-779), invoice templates (PORTH-790) and expenses (PORTH-722).

The places an object can go are declared in deploy/sample-app/permissions.json: the whole
tenant, the whole organisation, everyone, and each group its tenant created (the step
``tenant-groups``, naming the group). They have no order, and it can wait at several at once.
Anybody in a group may propose an object they can read to that group, whatever their role and
whichever group owns it. It waits there for that place's approver group, set in Porth's
administration, which approves it or sends it back with a reason. Once a step
that needs approval shares an object, edits to it are held for the approver group of the
widest such step, and readers keep the approved version. An approver group may also take the
object back out of its step, or out of its created group.

An expense differs in who shares it: its owner alone, into any group it can go to, whether
or not they are in it (``owner_shares``). That may be a group of another tenant's that is open.

**Nothing waiting for approval changes** (PORTH-722), so an approver group approves what it
read: an edit is refused until each place the object waits at has decided, or its owner has
withdrawn it. Since an owner could withdraw, change and propose it again before an approver
presses the button, an approval also says which proposal was read (``seen``): when it was
proposed there, as the desk gives it.

Porth's check decides which groups may do each of these, except proposing, which is EMS's own
rule (:meth:`Approvals.may_propose_to`). EMS adds one rule about people (PORTH-786): nobody
decides what they had a hand in.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field, model_validator

from porth_common.models import group as groups
from porth_common.shared_content import check, layout, moves
from porth_common.shared_content import track as tr
from porth_common.shared_content.check import Caller
from porth_common.shared_content.declarations import TENANT_GROUPS

from . import shared_content as sc


#: Why EMS refuses a proposal to a group the proposer is not in.
NOT_IN_GROUP = "not_in_group"
#: Why EMS refuses to change an object that waits for an approver group.
WAITING = "waiting_for_approval"
#: Why EMS refuses a share with a group of the owner's tenant that Porth doesn't know.
NO_SUCH_GROUP = "no_such_group"


class StepBody(BaseModel):
    """What an object is shared through: a step, or one group an administrator created."""

    group: Literal["tenant-groups", "tenant", "organisation", "everyone"]
    to_group: str = Field("", max_length=200, description="For tenant-groups: the group")
    seen: str = Field("", max_length=40, description="For approve: the desk entry's proposed_at. "
                      "Refused when the object has been proposed there again since")

    @model_validator(mode="after")
    def _one_group(self):
        if (self.group == TENANT_GROUPS) != bool(self.to_group):
            raise ValueError("to_group names the created group, for tenant-groups and nothing else")
        return self


class ReasonedStepBody(StepBody):
    reason: str = Field("", max_length=2000)


def author(suggestion: dict) -> str:
    """Whoever made a held edit, named with their tenant."""
    return sc.hand(suggestion.get("by_tenant"), suggestion.get("by_user"))


def returned(item: dict, suggestion: dict, caller: Caller, reason: str) -> dict:
    """The object with a held edit put among those sent back to whoever made them."""
    back = {**suggestion, "reason": reason, "declined_by": caller.user_id,
            "declined_by_tenant": caller.tenant_id, "declined_at": sc.now()}
    return {**item, "returned": [*(item.get("returned") or []), back][-sc.HISTORY_KEEP:]}


@dataclass(frozen=True)
class Approvals:
    """The approval side of one object type."""

    repo: str
    object_type: str
    #: What a desk entry calls the object.
    noun: str
    #: The object as the screens show it.
    describe: Callable[[dict], dict]
    #: The object with an edit's fields applied by a user: ``(item, edit, user_id)``.
    with_edit: Callable[[dict, dict, str], dict]
    #: Whether only its owner shares an object, into any group it can go to. Otherwise
    #: anybody who reads one may propose it, to a group they are in.
    owner_shares: bool = False

    def repository(self):
        return sc.repository(self.repo)

    def declared(self):
        return self.repository().object_type(self.object_type)

    def ref(self, object_id: str):
        return sc.ref(self.repo, self.object_type, object_id)

    def require(self, store, caller: Caller, action: str, object_id: str,
                at: StepBody | None = None):
        return sc.require(store, caller, self.repo, self.object_type, action, object_id,
                          tributary=at.group if at else None, to_group=at.to_group if at else None)

    # ---- where an object stands ---------------------------------------------------------

    def held_at(self, item: dict) -> str | None:
        return sc.edits_held_at(self.repo, self.object_type, item)

    def waits_at(self, item: dict) -> list[str]:
        """The steps and created groups whose approver groups the object waits for."""
        return [*moves.shared_with(int(item["access_number"]), self.declared())["pending"],
                *sc.groups_with(item, waiting=True)]

    @staticmethod
    def proposed_at(item: dict, place: str) -> str:
        """When the object was proposed to *place*, a step or a created group. One proposed
        before each place had a time of its own has the one."""
        return (item.get("proposals") or {}).get(place) or item.get("proposed_at") or ""

    def refuse_while_waiting(self, item: dict) -> None:
        """What an approver group is reading does not change under it."""
        if self.waits_at(item):
            raise HTTPException(status_code=409, detail={
                "reason": WAITING,
                "detail": "this is waiting for approval, so it can't be changed; withdraw it "
                          "first, or wait for the decision"})

    def standing(self, item: dict, shown: dict) -> dict:
        """Where the object is on its way through the steps. *shown* is
        :func:`shared_content.describe` of it."""
        steps = [t.group for t in self.declared().tributaries]
        outside = item.get("outside_groups") or {}
        return {
            "shared": shown["shared"],
            "waiting": shown["waiting"],
            "widest": next((s for s in reversed(steps) if s in shown["shared"]), None),
            "groups": [{"group_id": g, "waiting": bool(s.get("pending")), **outside.get(g, {})}
                       for g, s in sorted(sc.shares_of(item).items())],
            "edits_decided_at": self.held_at(item),
            "sent_back": item.get("sent_back"),
            "taken_out": item.get("taken_out"),
        }

    def to_reader(self, shown: dict, caller: Caller) -> dict:
        """*shown* as somebody outside its owner group has it: of the created groups it is
        shared with, only those they are in or approve for."""
        repository = self.repository()
        theirs = {*check.groups_held(caller, repository),
                  *(d.scope for d in check.desks(caller, repository) if d.tributary == TENANT_GROUPS)}
        status = shown["status"]
        return {**shown, "status": {
            **status, "groups": [g for g in status["groups"] if g["group_id"] in theirs]}}

    # ---- writing ------------------------------------------------------------------------

    def write(self, store, item: dict, *, was: int, **shares) -> dict:
        try:
            return store.put(self.repo, self.object_type, item, expect=was, **shares)
        except sc.Changed as exc:
            raise sc.refused(exc) from exc

    def move(self, store, caller: Caller, item: dict, decision, number: int, act: str, *,
             at: StepBody | None = None, to_group: str | None = None, reason: str | None = None,
             share: moves.GroupShare | None = None, unshare: str | None = None, **extra) -> dict:
        """Write the moved object (if nothing else moved it first), put its held edits on
        the desk that decides them now, and record the act. *at* is what it moved through;
        *share* and *unshare* are the created group it is now, or no longer, shared with."""
        track = {"tributary": at.group if at else None, "reason": reason,
                 "to_group": to_group or (at.to_group if at else None) or None}
        saved = self.write(store, {**item, **extra, "access_number": number},
                           was=int(item["access_number"]), share=share, unshare=unshare)
        for s in store.rehome_suggestions(self.repo, self.object_type, saved, self.held_at(saved)):
            # Nothing decides it any more (the object left every step needing approval): it
            # goes back to whoever made it, as sent back.
            saved = self.write(store, returned(saved, s, caller, "no step decides edits any more"),
                               was=number)
        store.append(tr.record(act, self.ref(item["object_id"]), caller, rule="allowed",
                               number=number, group=decision.group, scope=decision.scope, **track))
        return self.describe(saved)

    # ---- proposing ------------------------------------------------------------------------

    def may_propose_to(self, caller: Caller, item: dict) -> list[str]:
        """Where the caller may propose the object, once they can read it: the steps that lead
        to a group they are in, and the groups its tenant created that they are in."""
        repository, declared, tenant = self.repository(), self.declared(), item.get("owner_tenant_id")
        mine = check.receiving_groups(caller, repository, declared)
        return [
            *(s.group for s in declared.steps()
              if sc.scope_at(declared, s.group, tenant, item.get("owner_organization_id"))
              in mine.get(s.group, {})),
            *(g for g in sorted(check.groups_held(caller, repository))
              if tenant and groups.kind_of(g, tenant) == "created"),
        ]

    def _moved(self, item: dict, at: StepBody, move: Callable[..., int]) -> dict:
        """The object's access number after *move* at a step, and, for a created group, the
        change to its shares instead: a step's move is in the number, a group's is not."""
        number, share = int(item["access_number"]), sc.shares_of(item).get(at.to_group)
        try:
            if at.group != TENANT_GROUPS:
                return {"number": move(number, self.declared(), at.group)}
            if share is None or (move in (moves.approve, moves.decline) and not share["pending"]):
                raise moves.MoveRefused(
                    moves.NOT_SHARED if share is None else moves.NOT_PENDING,
                    f"the object is not {'shared with' if share is None else 'waiting for'} "
                    f"{at.to_group!r}")
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        if move is moves.approve:
            return {"number": number,
                    "share": moves.GroupShare(at.to_group, int(share["rights"]), False)}
        return {"number": number, "unshare": at.to_group}

    def _proposed(self, store, item: dict, caller: Caller,
                  group_id: str) -> tuple[moves.GroupShare, dict]:
        """The share with *group_id*, and what it is called where it is another tenant's.
        Where whoever shares need not be in the group, Porth says whether it is there, whether
        another tenant's is open, and which repository it is for. One for none yet is the
        glossary's, as the caller's own are (:func:`shared_content.caller_of`)."""
        if group_id in sc.shares_of(item):
            raise moves.MoveRefused(
                moves.ALREADY_SHARED, f"the object is already shared with {group_id!r}, or waits for it")
        owner = item.get("owner_tenant_id")
        kind = groups.kind_of(group_id, owner)
        found = (sc.receiving_group(store.env, owner, group_id)
                 if self.owner_shares and kind in ("created", None) else None)
        if self.owner_shares and kind == "created" and found is None:
            raise HTTPException(status_code=409, detail={
                "reason": NO_SUCH_GROUP, "detail": "that group is no longer there; choose another"})
        feature = ((found.repository_id or sc.repository("glossary").id) if found
                   else caller.repository_of(group_id))
        share = moves.share_with_group(
            self.declared(), owner, item.get("owner_group"), group_id, repository=self.repository(),
            for_repository=feature, open_to_tenants=found is not None)
        return share, ({group_id: {"name": found.name,
                                   "tenant_name": found.tenant_name or found.tenant_id}}
                       if found and found.tenant_id != owner else {})

    def propose(self, store, caller: Caller, object_id: str, at: StepBody) -> dict:
        """Anybody in a group proposes to it an object they can read. Where only its owner
        shares one, they do, to any group it can go to. A copy is not shared on, and a tenant
        in no organisation has none to propose to."""
        item, decision = self.require(store, caller, "share" if self.owner_shares else "view",
                                      object_id)
        number, share, called = int(item["access_number"]), None, {}
        if not layout.has(layout.read(number, layout.OBJECT_ACCESS.name), layout.FLAG_SHARE):
            raise HTTPException(status_code=403, detail={
                "reason": check.ACTION_DISABLED_ON_OBJECT, "detail": "a copy is not shared on"})
        try:
            if at.group == TENANT_GROUPS:
                share, called = self._proposed(store, item, caller, at.to_group)
            else:
                number = moves.share(number, self.declared(), at.group,
                                     owner_has_organisation=bool(item.get("owner_organization_id")))
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        if (not self.owner_shares
                and (at.to_group or at.group) not in self.may_propose_to(caller, item)):
            raise HTTPException(status_code=403, detail={
                "reason": NOT_IN_GROUP, "detail": "only somebody in a group may propose to it"})
        waiting = self.waits_at(item)
        proposals = {p: self.proposed_at(item, p) for p in waiting}
        return self.move(store, caller, item, replace(decision, scope=None), number, "share",
                         at=at, share=share, sent_back=None,
                         proposals={**proposals, at.to_group or at.group: sc.now()},
                         outside_groups={**(item.get("outside_groups") or {}), **called},
                         hands=sc.hands(item, "share", sc.hand_of(caller)))

    # ---- the owner group ------------------------------------------------------------------

    def unshare(self, store, caller: Caller, object_id: str, at: StepBody) -> dict:
        """The owner group withdraws a proposal still waiting, or removes access from a step
        or a created group. Everywhere else the object is stays as it was."""
        item, decision = self.require(store, caller, "unshare", object_id)
        return self.move(store, caller, item, decision, act="unshare", at=at,
                         **self._moved(item, at, moves.unshare))

    def change_owner(self, store, caller: Caller, object_id: str, group_id: str) -> dict:
        """The owner group hands the object to another group of its tenant, or to the whole
        tenant. It never leaves the tenant, nor goes to a group the caller is in that is for
        another repository (PORTH-789)."""
        item, decision = self.require(store, caller, "change-owner", object_id)
        try:
            group = moves.change_owner(item.get("owner_tenant_id"), group_id, self.repository(),
                                       caller.repository_of(group_id))
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        # Its new owner has every right on it: a share with that group is no more.
        return self.move(store, caller, item, decision, int(item["access_number"]), "change-owner",
                         to_group=group, unshare=group, owner_group=group)

    def edit(self, store, caller: Caller, item: dict, fields: dict) -> tuple[dict, bool]:
        """The owner group's edit: live before any step needing approval, held after one,
        refused while the object waits. Returns what to answer, and whether it was held."""
        self.refuse_while_waiting(item)
        step = self.held_at(item)
        if step is not None:
            return {"held": True, "step": step,
                    "suggestion": self.hold(store, caller, item, fields, step)}, True
        edited = {**self.with_edit(item, fields, caller.user_id),
                  "hands": sc.hands(item, "edit", sc.hand_of(caller))}
        return self.describe(self.write(store, edited, was=int(item["access_number"]))), False

    def hold(self, store, caller: Caller, item: dict, fields: dict, step: str) -> dict:
        suggestion = {**fields, "id": sc.new_id(caller.tenant_id).split(":")[1],
                      "by_user": caller.user_id, "by_tenant": caller.tenant_id, "at": sc.now()}
        return store.put_suggestion(self.repo, self.object_type, item, suggestion, step)

    # ---- the approver groups ----------------------------------------------------------------

    def desk(self, store, caller: Caller) -> list[dict]:
        """What waits for the caller's approver groups: objects proposed at a step they
        approve, and edits held for them. One index query per desk; each entry checked."""
        repository, out, edits = self.repository(), [], set()

        def may(action: str, item: dict, step: str | None = None, scope: str | None = None) -> bool:
            return bool(check.check(caller, repository, self.object_type, action,
                                    sc.facts_of(item), tributary=step, to_group=scope))

        def proposal(item: dict | None, d: check.Desk) -> None:
            if (item and may("approve", item, d.tributary, d.scope)
                    and not sc.had_a_hand(item, caller)):
                place = d.scope if d.tributary == TENANT_GROUPS else d.tributary
                out.append({"kind": "proposal", "step": d.tributary, "scope": d.scope,
                            "group": d.group, "proposed_at": self.proposed_at(item, place),
                            self.noun: self.describe(item)})

        def change(row: dict, step: str, scope: str, group: str) -> None:
            # Held for several created groups, one edit is on the desk of each.
            if row["id"] in edits:
                return
            item = store.get(self.repo, self.object_type, row["object_id"])
            if item and may("decide-edit", item) and author(row) != sc.hand_of(caller):
                edits.add(row["id"])
                held = {k: v for k, v in row.items() if k not in ("desk", "desks")}
                # It can be sent back now, and accepted once the object waits nowhere.
                out.append({"kind": "change", "step": step, "scope": scope, "group": group,
                            "suggestion": held, "waits": bool(self.waits_at(item)),
                            self.noun: self.describe(item)})

        for d in check.desks(caller, repository):
            for row in store.waiting(self.repo, d.object_type, d.tributary, d.scope):
                kind = row.pop("sk")
                if kind == sc.OBJECT:  # proposed before each step had a row of its own
                    proposal(row, d)
                elif kind.startswith(("WAITING#", "GROUP#")):
                    proposal(store.get(self.repo, self.object_type, row["object_id"]), d)
                elif kind.startswith("SUGGESTION#"):
                    change(row, d.tributary, d.scope, d.group)
        if repository.id in caller.owns_roots:
            # The root's desk: what readers suggest for root objects, for its owner group.
            for row in store.waiting(self.repo, self.object_type, sc.ROOT_DESK, "*"):
                if row.pop("sk").startswith("SUGGESTION#"):
                    change(row, sc.ROOT_DESK, "*", groups.root_owner(repository.id))
        return out

    def proposal(self, store, caller: Caller, object_id: str, action: str, at: StepBody):
        """The object waiting there and Porth's decision, once the caller's group may
        approve or decline it, the caller had no hand in it, and it is what they read."""
        item, decision = self.require(store, caller, action, object_id, at)
        if at.seen and at.seen != self.proposed_at(item, at.to_group or at.group):
            raise sc.refused(sc.Changed(object_id))
        if sc.had_a_hand(item, caller):
            raise sc.refuse_own("created, proposed or edited this since it was last approved")
        return item, decision

    def approve(self, store, caller: Caller, item: dict, decision, at: StepBody) -> dict:
        """What waits there now reaches that step's group, or that created group."""
        moved = self._moved(item, at, moves.approve)
        # Whoever had a hand in it still may not decide what else of it waits.
        waiting = {*self.waits_at(item)} - {at.group, at.to_group}
        return self.move(store, caller, item, decision, act="approve", at=at,
                         approved_at=sc.now(), sent_back=None, taken_out=None,
                         hands=sc.hands(item, "" if waiting else "approve"), **moved)

    def decline(self, store, caller: Caller, object_id: str, at: ReasonedStepBody) -> dict:
        """Sent back, with a reason its owner group reads. It stops waiting there and keeps
        the reach it had."""
        item, decision = self.proposal(store, caller, object_id, "decline", at)
        return self.move(store, caller, item, decision, act="decline", at=at,
                         reason=at.reason or None, sent_back=self._said(caller, at),
                         **self._moved(item, at, moves.decline))

    def take_out(self, store, caller: Caller, object_id: str, at: ReasonedStepBody) -> dict:
        """Out of its step, or out of that created group. Its owner tenant is told."""
        item, decision = self.require(store, caller, "take-out", object_id, at)
        out = self.move(store, caller, item, decision, act="take-out", at=at,
                        reason=at.reason or None, taken_out=self._said(caller, at),
                        **self._moved(item, at, moves.take_out))
        notifier = sc.notifier()
        if notifier:
            tr.notify_owner_taken_out(self.ref(object_id), at.group, caller, notifier,
                                      reason=at.reason or None)
        return out

    @staticmethod
    def _said(caller: Caller, at: ReasonedStepBody) -> dict:
        return {"step": at.group, "to_group": at.to_group or None, "reason": at.reason,
                "by_user": caller.user_id, "by_tenant": caller.tenant_id, "at": sc.now()}

    def _deciding(self, store, caller: Caller, object_id: str, suggestion_id: str):
        """The held edit, once Porth's check lets the caller's group decide it and EMS's
        rule lets the caller: whoever made it never decides it (PORTH-786)."""
        item, decision = self.require(store, caller, "decide-edit", object_id)
        _, held = store.read(self.repo, self.object_type, object_id)
        found = next((s for s in held if s["id"] == suggestion_id), None)
        if found is None:
            raise HTTPException(status_code=404, detail={"reason": "no_such_suggestion", "detail": ""})
        if author(found) == sc.hand_of(caller):
            raise sc.refuse_own("made this edit")
        return item, decision, found

    def _decided(self, store, caller: Caller, saved: dict, decision, suggestion: dict,
                 act: str, reason: str | None = None) -> dict:
        store.delete_suggestion(self.repo, self.object_type, saved["object_id"], suggestion)
        store.append(tr.record(act, self.ref(saved["object_id"]), caller, rule="allowed",
                               number=int(saved["access_number"]), group=decision.group,
                               tributary=decision.tributary, scope=decision.scope, reason=reason))
        return self.describe(saved)

    def accept(self, store, caller: Caller, object_id: str, suggestion_id: str) -> dict:
        """The object takes the held edit's content, unless it waits somewhere else too."""
        item, decision, s = self._deciding(store, caller, object_id, suggestion_id)
        self.refuse_while_waiting(item)
        saved = self.write(store, {**self.with_edit(item, s, s["by_user"]),
                                   "hands": sc.hands(item, "accept-edit", author(s))},
                           was=int(item["access_number"]))
        return self._decided(store, caller, saved, decision, s, "accept-edit")

    def reject(self, store, caller: Caller, object_id: str, suggestion_id: str, reason: str) -> dict:
        """The held edit goes back, with a reason whoever made it reads."""
        item, decision, s = self._deciding(store, caller, object_id, suggestion_id)
        saved = self.write(store, returned(item, s, caller, reason), was=int(item["access_number"]))
        return self._decided(store, caller, saved, decision, s, "reject-edit", reason or None)
