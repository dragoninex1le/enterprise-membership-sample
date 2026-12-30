"""Approval by approver groups, the same for every EMS repository that needs it: the
glossary (PORTH-779) and invoice templates (PORTH-790).

Which steps need approval is declared in deploy/sample-app/permissions.json. An owner
group proposes an object at a step; it waits there for that step's approver group, set in
Porth's administration, which approves it or sends it back with a reason. Once a step that
needs approval shares an object, edits to it are held for the approver group of the widest
such step, and readers keep the approved version. That approver group may also take the
object back out of its step, and out of every step after it.

Porth's check decides which groups may do each of these. EMS adds one rule about people
(PORTH-786): nobody decides what they had a hand in.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from fastapi import HTTPException

from porth_common.models import group as groups
from porth_common.shared_content import check, moves
from porth_common.shared_content import track as tr
from porth_common.shared_content.check import Caller

from . import shared_content as sc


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

    def repository(self):
        return sc.repository(self.repo)

    def declared(self):
        return self.repository().object_type(self.object_type)

    def ref(self, object_id: str):
        return sc.ref(self.repo, self.object_type, object_id)

    def require(self, store, caller: Caller, action: str, object_id: str, step: str | None = None):
        return sc.require(store, caller, self.repo, self.object_type, action, object_id, tributary=step)

    # ---- where an object stands ---------------------------------------------------------

    def held_at(self, item: dict) -> str | None:
        """The step whose approver group decides edits to the object; None while edits go
        live (always, on a root object: its owner group's edits go live)."""
        return moves.edit_held_at(int(item["access_number"]), self.declared(),
                                  root=sc.owner_of(item["object_id"]) is None)

    def standing(self, item: dict, shown: dict) -> dict:
        """Where the object is on its way through the steps. *shown* is
        :func:`shared_content.describe` of it."""
        steps = [t.group for t in self.declared().tributaries]
        return {
            "shared": shown["shared"],
            "waiting": shown["waiting"],
            "widest": next((s for s in reversed(steps) if s in shown["shared"]), None),
            "edits_decided_at": self.held_at(item),
            "sent_back": item.get("sent_back"),
            "taken_out": item.get("taken_out"),
        }

    # ---- writing ------------------------------------------------------------------------

    def write(self, store, item: dict, *, was: int) -> dict:
        try:
            return store.put(self.repo, self.object_type, item, expect=was)
        except sc.Changed as exc:
            raise sc.refused(exc) from exc

    def move(self, store, caller: Caller, item: dict, decision, number: int, act: str, **extra) -> dict:
        """Write the moved object (if nothing else moved it first), put its held edits on
        the desk that decides them now, and record the act."""
        track = {k: extra.pop(k) for k in ("tributary", "reason") if k in extra}
        saved = self.write(store, {**item, **extra, "access_number": number},
                           was=int(item["access_number"]))
        for s in store.rehome_suggestions(self.repo, self.object_type, saved, self.held_at(saved)):
            # Nothing decides it any more (the object left every step needing approval): it
            # goes back to whoever made it, as sent back.
            saved = self.write(store, returned(saved, s, caller, "no step decides edits any more"),
                               was=number)
        store.append(tr.record(act, self.ref(item["object_id"]), caller, rule="allowed",
                               number=number, group=decision.group, scope=decision.scope, **track))
        return self.describe(saved)

    # ---- the owner group ------------------------------------------------------------------

    def propose(self, store, caller: Caller, object_id: str, step: str) -> dict:
        """The owner group proposes the object at the next step. Out of order is refused; a
        tenant in no organisation skips the organisation step."""
        item, decision = self.require(store, caller, "share", object_id)
        try:
            number = moves.share(int(item["access_number"]), self.declared(), step,
                                 owner_has_organisation=bool(item.get("owner_organization_id")))
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        return self.move(store, caller, item, decision, number, "share", tributary=step,
                         sent_back=None, proposed_at=sc.now(),
                         hands=sc.hands(item, "share", sc.hand_of(caller)))

    def unshare(self, store, caller: Caller, object_id: str, step: str) -> dict:
        """The owner group withdraws a proposal still waiting, or removes access from a step
        and every step after it."""
        item, decision = self.require(store, caller, "unshare", object_id)
        try:
            number = moves.unshare(int(item["access_number"]), self.declared(), step)
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        return self.move(store, caller, item, decision, number, "unshare", tributary=step)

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
        number = int(item["access_number"])
        saved = self.write(store, {**item, "owner_group": group}, was=number)
        store.append(tr.record("change-owner", self.ref(object_id), caller, rule="allowed",
                               number=number, group=decision.group, to_group=group))
        return self.describe(saved)

    def edit(self, store, caller: Caller, item: dict, fields: dict) -> tuple[dict, bool]:
        """The owner group's edit: live before any step needing approval, held after one.
        Returns what to answer, and whether it was held."""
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
        repository, out = self.repository(), []

        def may(action: str, item: dict, step: str | None = None) -> bool:
            return bool(check.check(caller, repository, self.object_type, action,
                                    sc.facts_of(item), tributary=step))

        def change(row: dict, step: str, scope: str, group: str) -> None:
            item = store.get(self.repo, self.object_type, row["object_id"])
            if item and may("decide-edit", item) and author(row) != sc.hand_of(caller):
                out.append({"kind": "change", "step": step, "scope": scope, "group": group,
                            "suggestion": row, self.noun: self.describe(item)})

        for d in check.desks(caller, repository):
            for row in store.waiting(self.repo, d.object_type, d.tributary, d.scope):
                kind = row.pop("sk")
                if kind == sc.OBJECT:
                    if may("approve", row, d.tributary) and not sc.had_a_hand(row, caller):
                        out.append({"kind": "proposal", "step": d.tributary, "scope": d.scope,
                                    "group": d.group, self.noun: self.describe(row)})
                elif kind.startswith("SUGGESTION#"):
                    change(row, d.tributary, d.scope, d.group)
        if repository.id in caller.owns_roots:
            # The root's desk: what readers suggest for root objects, for its owner group.
            for row in store.waiting(self.repo, self.object_type, sc.ROOT_DESK, "*"):
                if row.pop("sk").startswith("SUGGESTION#"):
                    change(row, sc.ROOT_DESK, "*", groups.root_owner(repository.id))
        return out

    def proposal(self, store, caller: Caller, object_id: str, action: str, step: str):
        """The object waiting at *step* and Porth's decision, once the caller's group may
        approve or decline it and the caller had no hand in it."""
        item, decision = self.require(store, caller, action, object_id, step)
        if sc.had_a_hand(item, caller):
            raise sc.refuse_own("created, proposed or edited this since it was last approved")
        return item, decision

    def approve(self, store, caller: Caller, item: dict, decision, step: str) -> dict:
        """What waits at *step* now reaches that step's group."""
        try:
            number = moves.approve(int(item["access_number"]), self.declared(), step)
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        return self.move(store, caller, item, decision, number, "approve", tributary=step,
                         approved_at=sc.now(), sent_back=None, taken_out=None,
                         hands=sc.hands(item, "approve"))

    def decline(self, store, caller: Caller, object_id: str, step: str, reason: str) -> dict:
        """Sent back, with a reason its owner group reads. It stops waiting there and keeps
        the reach it had."""
        item, decision = self.proposal(store, caller, object_id, "decline", step)
        try:
            number = moves.decline(int(item["access_number"]), self.declared(), step)
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        return self.move(store, caller, item, decision, number, "decline", tributary=step,
                         reason=reason or None, sent_back=self._said(caller, step, reason))

    def take_out(self, store, caller: Caller, object_id: str, step: str, reason: str) -> dict:
        """Out of its step, and every step after it. Its owner tenant is told."""
        item, decision = self.require(store, caller, "take-out", object_id, step)
        try:
            number = moves.take_out(int(item["access_number"]), self.declared(), step)
        except moves.MoveRefused as exc:
            raise sc.refused(exc) from exc
        out = self.move(store, caller, item, decision, number, "take-out", tributary=step,
                        reason=reason or None, taken_out=self._said(caller, step, reason))
        notifier = sc.notifier()
        if notifier:
            tr.notify_owner_taken_out(self.ref(object_id), step, caller, notifier,
                                      reason=reason or None)
        return out

    @staticmethod
    def _said(caller: Caller, step: str, reason: str) -> dict:
        return {"step": step, "reason": reason, "by_user": caller.user_id,
                "by_tenant": caller.tenant_id, "at": sc.now()}

    def _deciding(self, store, caller: Caller, object_id: str, suggestion_id: str):
        """The held edit, once Porth's check lets the caller's group decide it and EMS's
        rule lets the caller: whoever made it never decides it (PORTH-786)."""
        item, decision = self.require(store, caller, "decide-edit", object_id)
        _, _, held = store.read(self.repo, self.object_type, object_id)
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
        """The object takes the held edit's content."""
        item, decision, s = self._deciding(store, caller, object_id, suggestion_id)
        saved = self.write(store, {**self.with_edit(item, s, s["by_user"]),
                                   "hands": sc.hands(item, "accept-edit", author(s))},
                           was=int(item["access_number"]))
        return self._decided(store, caller, saved, decision, s, "accept-edit")

    def reject(self, store, caller: Caller, object_id: str, suggestion_id: str, reason: str) -> dict:
        """The held edit goes back, with a reason whoever made it reads."""
        item, decision, s = self._deciding(store, caller, object_id, suggestion_id)
        saved = self.write(store, returned(item, s, caller, reason), was=int(item["access_number"]))
        return self._decided(store, caller, saved, decision, s, "reject-edit", reason or None)
