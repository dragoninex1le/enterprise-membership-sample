"""Invoice templates as repository objects: what both APIs that serve them share (the
owner's side in ``routers/templates.py``, everyone else's in ``sharing/app.py``).

A template is owned by a group of its tenant, as a glossary term is (PORTH-789). All three
steps, the whole tenant, the whole organisation and everyone, wait for that step's approver
group (PORTH-790), and so does a share with a group its tenant created. A template shared before a step did, or before there was a step for the
whole tenant, stays shared; its next edit is held.
"""

from __future__ import annotations

from . import shared_content as sc
from .approvals import Approvals, author
from porth_common.shared_content.check import Caller

REPO, TYPE = "invoice-templates", "template"
#: What an edit changes, and what a copy takes. The logo is a picture, not one of these.
FIELDS = ("name", "header", "footer", "payment_terms", "accent_colour")
#: The owner group's own business: not shown to readers.
_OWNERS_ONLY = ("hands", "returned", "sent_back", "taken_out")


def _with_edit(item: dict, edit: dict, user: str) -> dict:
    return {**item, **{k: edit[k] for k in FIELDS if k in edit}, "edited_by": user}


def describe(item: dict) -> dict:
    """A template with where it stands: to its owner group and to an approver group."""
    out = sc.describe(REPO, TYPE, item)
    out["status"] = APPROVALS.standing(item, out)
    return out


def for_reader(item: dict, caller: Caller) -> dict:
    """A template as someone it is shared with has it, in its own tenant or another."""
    out = APPROVALS.to_reader(describe(item), caller)
    out["status"] = {**out["status"], "sent_back": None, "taken_out": None}
    return {**{k: v for k, v in out.items() if k not in _OWNERS_ONLY},
            "propose_to": APPROVALS.may_propose_to(caller, item)}


def for_owner(store: sc.SharedContentStore, item: dict, caller: Caller) -> dict:
    """A template as its owner group has it, with the edits held for approval. Only a
    template whose edits are held can have any, so only that one is read again."""
    held = (store.read(REPO, TYPE, item["object_id"])[1]
            if APPROVALS.held_at(item) is not None else [])
    return {**describe(item), "propose_to": APPROVALS.may_propose_to(caller, item),
            "held": [{**s, "mine": author(s) == sc.hand_of(caller)} for s in held]}


APPROVALS = Approvals(REPO, TYPE, "template", describe, _with_edit)
