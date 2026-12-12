"""EMS's side of the roles: which it offers, which a store may create for itself, and who
besides the owner may change them."""

from __future__ import annotations

from collections.abc import Iterable

from estyn_shopify_auth import PagePerson, RoleRecord, RoleRecordError

TENANT_ADMIN = "tenant-admin"

#: The roles on offer, by the name Porth knows each by (its source_key), with what the page
#: says about it. ``tenant-admin`` is Porth's; the rest are EMS's own, from
#: deploy/sample-app/roles.json. Not ``supplier``: a supplier's people come in through the
#: supplier network. tests/test_ems_roles.py keeps the two files in step.
OFFERED: dict[str, str] = {
    "viewer": "Sees invoices, bills and approvals. Changes nothing.",
    "ar-clerk": "Sees and edits invoices.",
    "ap-clerk": "Sees and edits bills.",
    "controller": "Sees invoices and bills, and approves them.",
    TENANT_ADMIN: "Runs EMS for this store, and can change this page.",
}


#: How many roles of its own a store may have, and how long a name may be.
MOST_OWN, LONGEST_NAME = 20, 60


def own_roles(names: Iterable[str]) -> list[str]:
    """The roles a store has created for itself, to save beside EMS's.

    Only a name is kept. Porth gives the person the tenant's role with exactly that name,
    so EMS decides what it can do, and a name EMS has no role for gives nothing. EMS takes
    two names that differ only in capitals as the same role, so they are the same here.

    Raises RoleRecordError, saying which name and why.
    """
    names = list(names)
    if len(names) > MOST_OWN:
        raise RoleRecordError(f"a store can have at most {MOST_OWN} roles of its own")
    taken = {name.casefold() for name in OFFERED}
    for n, name in enumerate(names, start=1):
        if not name or name != " ".join(name.split()) or not name.isprintable():
            raise RoleRecordError(f"new role {n} has no usable name")
        if len(name) > LONGEST_NAME:
            raise RoleRecordError(f"new role {n} has a name over {LONGEST_NAME} characters")
        if name.casefold() == "supplier":
            raise RoleRecordError("supplier is for suppliers, who sign in through the "
                                  "supplier network")
        if name.casefold() in taken:
            raise RoleRecordError(f"there is already a role called {name}")
        taken.add(name.casefold())
    return names


def may_change_roles(person: PagePerson, record: RoleRecord | None) -> bool:
    """Anyone already tied to ``tenant-admin``, as well as the store's owner."""
    return record is not None and TENANT_ADMIN in record.names_for(person.email)
