"""EMS's side of the roles: which it offers, and who besides the owner may change them."""

from __future__ import annotations

from estyn_shopify_auth import PagePerson, RoleRecord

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


def may_change_roles(person: PagePerson, record: RoleRecord | None) -> bool:
    """Anyone already tied to ``tenant-admin``, as well as the store's owner."""
    return record is not None and TENANT_ADMIN in record.names_for(person.email)
