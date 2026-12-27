"""EMS's own groups of tenants (PORTH-789): what they are, and keeping them up to date.

Porth has no built-in "everyone" or "the whole organisation" group. It lets an application
keep groups that hold whole tenants, so nobody maintains a list of people; which groups
make sense is the application's to say, and :func:`groups_of` is where EMS says it:

* **Everyone**: every tenant;
* **Everyone in {organisation}**: that organisation's tenants;
* **{organisation}: production tenants** (staging, development, sandbox): that
  organisation's tenants of one type. The type is the one Porth records when a tenant is
  made; Porth attaches no meaning to it.

The platform's own tenant is the operators', so it is in Everyone and in no organisation's
group. An administrator can choose any of these as an approver group (Approver groups),
and nobody edits them. They own nothing.

One Lambda runs the rule: for one tenant when Porth says that tenant changed, and for
every tenant on a schedule, which fills them the first time and repairs a missed event.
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
EVERYONE = "everyone"


def organisation_key(organization_id: str, tier: str | None = None) -> str:
    """The key of an organisation's group, or of its tenants of one type. The Approver
    groups page reads these back (frontend/src/lib/tenantGroups.ts)."""
    return f"organisation.{organization_id}" + (f".{tier}" if tier else "")


def groups_of(tenant: TenantFacts) -> list[AppGroup]:
    """The rule: the groups one tenant is in."""
    found = [AppGroup(key=EVERYONE, name="Everyone")]
    if tenant.is_platform or not tenant.organization_id:
        return found
    where = tenant.organization_name or tenant.organization_id
    found.append(AppGroup(key=organisation_key(tenant.organization_id), name=f"Everyone in {where}"))
    if tenant.tier:
        found.append(AppGroup(key=organisation_key(tenant.organization_id, tenant.tier),
                              name=f"{where}: {tenant.tier} tenants"))
    return found


def keeper() -> AppGroups:
    return AppGroups(NAMESPACE, groups_of, environment=os.environ["EMS_ENVIRONMENT_SLOT"],
                     function_name=os.environ["PORTH_APP_GROUPS_FUNCTION"])


def handler(event: dict, context: Any = None, keep: AppGroups | None = None) -> dict:
    """A tenant event from Porth's bus, or the schedule. A failure is raised, so the event
    is delivered again."""
    keep = keep or keeper()
    detail_type = event.get("detail-type", "")
    if detail_type.startswith("tenant."):
        done = keep.on_event(detail_type, event.get("detail") or {})
        outcome = done.outcome if done else "ignored"
        log.info("ems.tenant_groups.tenant event=%s tenant=%s outcome=%s", detail_type,
                 (event.get("detail") or {}).get("tenant_id"), outcome)
        return {"outcome": outcome}
    done = keep.refresh()
    log.info("ems.tenant_groups.refreshed tenants=%d changed=%d unsettled=%d removed=%d "
             "still_approving=%d", done.tenants, done.changed, len(done.unsettled),
             len(done.tidied.groups_removed), len(done.tidied.still_approving))
    return {"tenants": done.tenants, "changed": done.changed}
