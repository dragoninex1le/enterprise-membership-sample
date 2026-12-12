"""Put each tenant's sign-ins that name no surface on one (Porth >= 0.4.43, PORTH-711).

From Porth 0.4.43 an identity provider signs people in to one surface, and one that
names none signs nobody in. The tenants that were here before have none. EMS had one
way in, its web admin, so that is the surface they go on.

Adds, and never moves: a sign-in that names a surface is left as it is. Written with
Porth's own repository, so Porth's rules decide. A sign-in the surface doesn't accept
(a Google one, say) is reported and left; the platform tenant's fails the run, because
then no operator could sign in.

A tenant that `porth-install migrate-keys` hasn't given its rows yet is left for the
next run, which follows the migration.

    python3 scripts/sign_ins_on_surface.py --environment porth-dau \\
        --tenants-table porth-tenants-dev --permissions-table porth-permissions-dev \\
        --surface sample-app:admin [--dry-run]

Needs porth-install >= 0.4.33 installed, and ESTYN_SETTINGS_PROVIDER/_TABLE.
"""
from __future__ import annotations

import argparse
import sys
from typing import Any, Callable

ACTOR = "ems porth-install"


def put_on_surface(
    tenants: list[str], repo: Any, surface: str, *, platform: str,
    refused: type[Exception], dry_run: bool = False, say: Callable[[str], None] = print,
) -> int:
    """Attach every written sign-in with no surface. Returns how many the platform tenant lacks."""
    blocked = 0
    for tenant_id in sorted(tenants):
        rows = repo.written(tenant_id)
        if not rows:
            say(f"  {tenant_id}: no sign-in of its own yet")
        for idp in rows:
            if idp.config.surface:
                say(f"  {tenant_id}/{idp.idp_id}: on {idp.config.surface}")
                continue
            config = idp.config.model_copy(update={"surface": surface})
            attached = idp.model_copy(update={"config": config})
            try:
                if dry_run:
                    repo.check(attached)
                else:
                    # Never refused for sharing an issuer, client and organization with
                    # another tenant: that was so before, and isn't this run's business.
                    repo.put(attached, actor=ACTOR, enforce_unique=False)
            except refused as exc:
                say(f"::warning::{tenant_id}/{idp.idp_id}: stays on no surface, so it signs "
                    f"nobody in: {exc}")
                blocked += tenant_id == platform
                continue
            say(f"  {tenant_id}/{idp.idp_id}: {'would go' if dry_run else 'now'} on {surface}")
    return blocked


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--environment", required=True)
    parser.add_argument("--tenants-table", required=True)
    parser.add_argument("--permissions-table", required=True)
    parser.add_argument("--surface", required=True)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    import boto3
    from porth_common import settings
    from porth_common.providers.aws.document_table import DocumentTable
    from porth_common.providers.aws.repositories.tenant_idp_repo import (
        IdpRefusedError,
        TenantIdpRepository,
    )
    from porth_install.install_check import tenants_reader

    # After the repositories: the two import each other, and in porth-common 0.0.42
    # a process that loads this one first fails with an ImportError.
    from porth_common.providers.aws.events.publisher import Unannounced  # isort: skip

    client = boto3.client("dynamodb")
    rows = tenants_reader(DocumentTable(client, args.tenants_table))(args.environment)
    repo = TenantIdpRepository(
        args.tenants_table, connect=lambda: client, environment=args.environment,
        event_publisher=Unannounced(), permissions_table=args.permissions_table,
    )
    print(f"{args.environment}: {len(rows)} tenant(s)")
    blocked = put_on_surface(
        [row["tenant_id"] for row in rows if row.get("status") != "deleted"], repo, args.surface,
        platform=settings.platform_tenant_id(), refused=IdpRefusedError, dry_run=args.dry_run,
    )
    if blocked:
        print(f"::error::{args.environment}: the platform tenant's sign-in is on no surface, so "
              f"no operator could sign in. Stopped.")
    return 1 if blocked else 0


if __name__ == "__main__":
    sys.exit(main())
