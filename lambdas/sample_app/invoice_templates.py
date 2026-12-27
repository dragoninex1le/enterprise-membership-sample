"""Invoice templates as repository objects: what both APIs that serve them share (the
owner's side in ``routers/templates.py``, everyone else's in ``sharing/app.py``).

Both steps, the whole organisation and everyone, wait for that step's approver group
(PORTH-790). A template shared before they did stays shared; its next edit is held.
"""

from __future__ import annotations

from . import shared_content as sc
from .approvals import Approvals, author
from porth_common.shared_content.check import Caller

REPO, TYPE = "invoice-templates", "template"
#: What an edit changes, and what a copy takes. The logo is a picture, not one of these.
FIELDS = ("name", "header", "footer", "payment_terms", "accent_colour")
#: The owner tenant's own business: not shown to readers elsewhere.
_OWNERS_ONLY = ("hands", "returned", "sent_back", "taken_out")


def _with_edit(item: dict, edit: dict, user: str) -> dict:
    return {**item, **{k: edit[k] for k in FIELDS if k in edit}, "edited_by": user}


def describe(item: dict) -> dict:
    """A template with where it stands: to its owner tenant and to an approver group."""
    out = sc.describe(REPO, TYPE, item)
    out["status"] = APPROVALS.standing(item, out)
    return out


def for_reader(item: dict) -> dict:
    """A template as a reader in another tenant has it."""
    out = describe(item)
    out["status"] = {**out["status"], "sent_back": None, "taken_out": None}
    return {k: v for k, v in out.items() if k not in _OWNERS_ONLY}


def for_owner(store: sc.SharedContentStore, item: dict, caller: Caller) -> dict:
    """A template as its owner tenant has it, with the edits held for approval. Only a
    template whose edits are held can have any, so only that one is read again."""
    held = (store.read(REPO, TYPE, item["object_id"])[2]
            if APPROVALS.held_at(item) is not None else [])
    return {**describe(item), "held": [{**s, "mine": author(s) == sc.hand_of(caller)} for s in held]}


APPROVALS = Approvals(REPO, TYPE, "template", describe, _with_edit)
