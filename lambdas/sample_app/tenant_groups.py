"""EMS's own groups (PORTH-789): who is in them, and keeping them up to date.

Creating these groups is EMS's job. Porth stores them, puts them in a person's session and
shares an item into them; it creates none. :func:`groups_of` is where EMS says which there
are. Each feature, invoice templates and the glossary, has its own:

* **{feature}: everyone**: every tenant;
* **{feature}: everyone in {organisation}**: that organisation's tenants.

Each feature's whole-tenant group is not made here: permissions.json names it
(`whole_tenant`), and everyone in the tenant is in it because they are in the tenant.

They fill themselves: everyone in a tenant is in its groups, people who join later
included, so nobody maintains a list. An invoice template or a glossary term is *shared
into* its feature's groups, through the steps deploy/sample-app/permissions.json declares:
each step names the group it leads to (`into`). They own nothing
and approve nothing: who approves what comes into each is a separate, small group of named
people, set on the Approver groups page.

The platform's own tenant is the operators', so it is in each feature's everyone group and
in no organisation's.

One Lambda runs the rule: for one tenant when Porth says that tenant changed, and for
every tenant as soon as a deploy of this stack finishes, which fills them the first time,
and on a schedule, which repairs a missed event.
It holds no data: Porth's function does the writing, and being allowed to invoke that
function is the only thing this one can do.
"""

from __future__ import annotations

import logging
import os
from typing import Any

from porth_common.app_groups import AppGroup, AppGroups, TenantFacts

log = logging.getLogger(__name__)

#: EMS's namespace, as in deploy/sample-app/permissions.json.
NAMESPACE = "sample-app"
#: The features with groups of their own: what their groups' keys begin with, as in the same
#: file's `into`, and what people call them.
FEATURES = {"templates": "Invoice templates", "glossary": "Glossary"}


def groups_of(tenant: TenantFacts) -> list[AppGroup]:
    """The rule: the groups one tenant is in."""
    found = []
    for feature, name in FEATURES.items():
        found.append(AppGroup.at(f"{feature}-everyone", f"{name}: everyone"))
        if tenant.organization_id and not tenant.is_platform:
            where = tenant.organization_name or tenant.organization_id
            found.append(AppGroup.at(f"{feature}-organisation", f"{name}: everyone in {where}",
                                     organisation=tenant.organization_id))
    return found


def keeper() -> AppGroups:
    return AppGroups(NAMESPACE, groups_of, environment=os.environ["EMS_ENVIRONMENT_SLOT"],
                     function_name=os.environ["PORTH_APP_GROUPS_FUNCTION"])


def handler(event: dict, context: Any = None, keep: AppGroups | None = None) -> dict:
    """A tenant event from Porth's bus; anything else (the end of a deploy, the schedule)
    is every tenant. A failure is raised, so the event is delivered again."""
    keep = keep or keeper()
    detail_type = event.get("detail-type", "")
    if detail_type.startswith("tenant."):
        done = keep.on_event(detail_type, event.get("detail") or {})
        outcome = done.outcome if done else "ignored"
        log.info("ems.tenant_groups.tenant event=%s tenant=%s outcome=%s", detail_type,
                 (event.get("detail") or {}).get("tenant_id"), outcome)
        return {"outcome": outcome}
    done = keep.refresh()
    log.info("ems.tenant_groups.refreshed tenants=%d changed=%d unsettled=%d removed=%d",
             done.tenants, done.changed, len(done.unsettled), len(done.tidied.groups_removed))
    return {"tenants": done.tenants, "changed": done.changed}
