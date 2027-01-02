"""People's own expenses, shared out group by group (PORTH-722), behind the sharing authorizer.

The use case of an object that belongs to one person. Every route is here, on the sharing API,
because an expense may be shared with a group of another tenant.

1. **Somebody makes an expense.** It needs ``expenses.write``, the one permission expenses
   have. It belongs to the group Porth has for that person alone, so only they see it. If they
   leave, an administrator adds somebody else to that group, who then has every expense of theirs.
2. **They share it with a group**: one an administrator of their tenant created for expenses, or
   one another tenant created and opened to others. They need not be in it. It waits there for
   that group's own approver group, and can wait for several at once. While it waits anywhere it
   can't be changed.
3. **Approved**, the people in that group read it. Nothing else of theirs comes with it, and a
   reader is not told who else has it. From then on its owner's edits wait for the approver
   group of any group that has it, and readers keep the approved version. Sent back, its owner
   reads why.

Only its owner shares one (:attr:`sample_app.approvals.Approvals.owner_shares`): a group that
reads an expense does not pass it on. Who may do anything is Porth's check, on every request.
"""

from __future__ import annotations

from dataclasses import asdict, replace
from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from porth_common.shared_content import check, layout
from porth_common.shared_content import track as tr
from porth_common.shared_content.check import Caller

from .. import shared_content as sc
from ..approvals import Approvals, ReasonedStepBody, StepBody, author
from .session import SharingDirector, context

REPO, TYPE = "expenses", "expense"
#: What an edit changes.
FIELDS = ("title", "amount", "currency", "spent_on", "category", "notes")
#: The owner's own business: not shown to a group that reads the expense or approves it.
_OWNERS_ONLY = ("hands", "returned", "sent_back", "taken_out")

router = APIRouter(prefix="/shared/expenses", tags=["expenses"])


class ExpenseBody(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    #: In the currency's hundredths (cents, pence): a whole number, so nothing is rounded.
    amount: int = Field(gt=0, le=100_000_000_00)
    currency: Literal["USD", "EUR", "GBP"] = "USD"
    spent_on: date
    category: Literal["travel", "meals", "accommodation", "supplies", "other"] = "other"
    notes: str = Field("", max_length=2000)


class ReasonBody(BaseModel):
    reason: str = Field("", max_length=2000)


def _repo():
    return sc.repository(REPO)


def _with_edit(item: dict, edit: dict, user: str) -> dict:
    return {**item, **{k: edit[k] for k in FIELDS if k in edit}, "edited_by": user}


def describe(item: dict) -> dict:
    """An expense with where it stands, as its owner has it."""
    out = sc.describe(REPO, TYPE, item)
    out["status"] = APPROVALS.standing(item, out)
    return out


APPROVALS = Approvals(REPO, TYPE, "expense", describe, _with_edit, owner_shares=True)


def for_reader(shown: dict, caller: Caller) -> dict:
    """*shown* (:func:`describe`) as a group it is shared with, or its approver group, has it."""
    out = APPROVALS.to_reader(shown, caller)
    out["status"] = {**out["status"], "sent_back": None, "taken_out": None}
    return {k: v for k, v in out.items() if k not in _OWNERS_ONLY}


def for_owner(item: dict, held: list[dict], caller: Caller) -> dict:
    """An expense as its owner has it, with the edits held for approval. ``yours`` is false on
    a colleague's, which an administrator gave the caller. They are told why something was sent
    back and not by whom: who approves for another tenant's group is that tenant's to say."""
    out = describe(item)
    said = {k: {**v, "by_user": None} for k in ("sent_back", "taken_out") if (v := out["status"][k])}
    shown = {k: v for k, v in out.items() if k not in ("sent_back", "taken_out")}
    return {**shown, "status": {**out["status"], **said},
            "returned": [{**r, "declined_by": None} for r in item.get("returned") or ()],
            "yours": item.get("owner_group") in check.personal_groups(caller)[:1],
            "held": [{**s, "mine": author(s) == sc.hand_of(caller)} for s in held]}


def _as_has(store, item: dict, caller: Caller) -> dict:
    """The expense as the caller has it: its owner, or somebody it reached."""
    if not store.owns(caller, item):
        return for_reader(describe(item), caller)
    held = (store.read(REPO, TYPE, item["object_id"])[1]
            if APPROVALS.held_at(item) is not None else [])
    return for_owner(item, held, caller)


def _again(store, object_id: str, caller: Caller) -> dict:
    """The expense as the caller has it after an act on it."""
    return _as_has(store, store.get(REPO, TYPE, object_id), caller)


def _named(d: SharingDirector) -> str:
    """What to call the caller where somebody in another tenant may read it: never an address."""
    name = getattr(d, "user_display_name", "") or getattr(d, "user_email", "") or ""
    return name.partition("@")[0]


def _newest(found: list[dict]) -> list[dict]:
    return sorted(found, key=lambda e: (e.get("spent_on", ""), e.get("created_at", "")), reverse=True)


# ---- reading -----------------------------------------------------------------------------


@router.get("")
def shared_expenses(ctx=Depends(context)) -> list[dict]:
    """Every expense shared with a group the reader is in, that is not their own. One waiting
    for the reader's approver group is on the desk, not here."""
    store, caller, _ = ctx
    reader = replace(caller, approves=frozenset())
    return _newest([for_reader(describe(i), caller)
                    for i in store.shared_with_caller(REPO, TYPE, caller)
                    if not store.owns(caller, i)
                    and check.check(reader, _repo(), TYPE, "view", sc.facts_of(i))])


@router.get("/mine")
def my_expenses(ctx=Depends(context)) -> list[dict]:
    """The caller's own expenses, and those of a colleague whose group an administrator added
    them to."""
    store, caller, _ = ctx
    return _newest([_as_has(store, i, caller) for i in store.mine(REPO, TYPE, caller)])


@router.get("/me")
def me(ctx=Depends(context)) -> dict:
    """Whether the caller may make an expense, and the groups they approve expenses into."""
    _, caller, _ = ctx
    return {"tenant_id": caller.tenant_id, "user_id": caller.user_id,
            "may_write": bool(check.may_create(caller, _repo(), TYPE)),
            "desks": [asdict(d) for d in check.desks(caller, _repo())]}


@router.get("/desk")
def desk(ctx=Depends(context)) -> list[dict]:
    """What waits for the caller's approver groups: expenses shared with a group they approve
    for, and edits held for them."""
    store, caller, _ = ctx
    found = [{**e, "expense": for_reader(e["expense"], caller)} for e in APPROVALS.desk(store, caller)]
    return sorted(found, key=lambda e: e.get("proposed_at") or e["suggestion"]["at"])


@router.get("/{object_id}")
def read_expense(object_id: str, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    item, _ = sc.require(store, caller, REPO, TYPE, "view", object_id)
    return _as_has(store, item, caller)


# ---- the owner's side ----------------------------------------------------------------------


@router.post("", status_code=201)
def create_expense(body: ExpenseBody, ctx=Depends(context)) -> dict:
    """An expense that only its maker sees until they share it."""
    store, caller, d = ctx
    decision = check.may_create(caller, _repo(), TYPE)
    if not decision:
        raise HTTPException(status_code=403, detail={"reason": decision.reason, "detail": decision.detail})
    item = {**body.model_dump(mode="json"), "object_id": sc.new_id(caller.tenant_id),
            "owner_tenant_id": caller.tenant_id, "owner_organization_id": caller.organization_id,
            "owner_group": decision.group, "created_by": caller.user_id, "created_by_name": _named(d),
            "created_at": sc.now(),
            "access_number": layout.build(object_access=layout.ALL_FLAGS & ~layout.flags("take-up"))}
    item["hands"] = sc.hands(item, "create", sc.hand_of(caller))
    try:
        return for_owner(store.put(REPO, TYPE, item, expect=None), [], caller)
    except sc.Changed as exc:
        raise sc.refused(exc) from exc


@router.put("/{object_id}")
def edit_expense(object_id: str, body: ExpenseBody, response: Response, ctx=Depends(context)) -> dict:
    """Live until a group has the expense. From then on it is held for that group's approver
    group (202). Refused (409) while the expense waits for one."""
    store, caller, d = ctx
    item, _ = sc.require(store, caller, REPO, TYPE, "edit", object_id)
    _, held = APPROVALS.edit(store, caller, item, {**body.model_dump(mode="json"), "by_name": _named(d)})
    if held:
        response.status_code = 202
    return {**_again(store, object_id, caller), "edit_held": held}


@router.post("/{object_id}/share")
def share(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    """The owner shares the expense with one group, in which they need not be. It waits for
    that group's approver group."""
    store, caller, _ = ctx
    APPROVALS.propose(store, caller, object_id, body)
    return _again(store, object_id, caller)


@router.post("/{object_id}/unshare")
def unshare(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    """The owner withdraws an expense still waiting for a group, or takes it back from one."""
    store, caller, _ = ctx
    APPROVALS.unshare(store, caller, object_id, body)
    return _again(store, object_id, caller)


# response_model=None, response_class=Response: see sample_app.sharing.glossary.delete_term.
@router.delete("/{object_id}", status_code=204, response_model=None, response_class=Response)
def delete_expense(object_id: str, ctx=Depends(context)) -> None:
    """The owner deletes an expense no group has and none is to approve."""
    store, caller, _ = ctx
    item, decision = sc.require(store, caller, REPO, TYPE, "delete", object_id)
    if sc.shares_of(item):
        raise HTTPException(status_code=409, detail={
            "reason": "still_shared", "detail": "a group has it, or is to approve it; take it back first"})
    store.append(tr.record("delete", sc.ref(REPO, TYPE, object_id), caller, rule="allowed",
                           number=int(item["access_number"]), group=decision.group))
    store.delete(REPO, TYPE, object_id)


# ---- approver groups -----------------------------------------------------------------------


@router.post("/{object_id}/approve")
def approve(object_id: str, body: StepBody, ctx=Depends(context)) -> dict:
    """The people in the group it waits for now read it."""
    store, caller, _ = ctx
    item, decision = APPROVALS.proposal(store, caller, object_id, "approve", body)
    return for_reader(APPROVALS.approve(store, caller, item, decision, body), caller)


@router.post("/{object_id}/decline")
def decline(object_id: str, body: ReasonedStepBody, ctx=Depends(context)) -> dict:
    """Sent back, with a reason its owner reads."""
    store, caller, _ = ctx
    return for_reader(APPROVALS.decline(store, caller, object_id, body), caller)


@router.post("/{object_id}/take-out")
def take_out(object_id: str, body: ReasonedStepBody, ctx=Depends(context)) -> dict:
    """An approver group takes an approved expense back out of its group."""
    store, caller, _ = ctx
    return for_reader(APPROVALS.take_out(store, caller, object_id, body), caller)


@router.post("/{object_id}/suggestions/{suggestion_id}/accept")
def accept_edit(object_id: str, suggestion_id: str, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return for_reader(APPROVALS.accept(store, caller, object_id, suggestion_id), caller)


@router.post("/{object_id}/suggestions/{suggestion_id}/reject")
def reject_edit(object_id: str, suggestion_id: str, body: ReasonBody, ctx=Depends(context)) -> dict:
    store, caller, _ = ctx
    return for_reader(APPROVALS.reject(store, caller, object_id, suggestion_id, body.reason), caller)
