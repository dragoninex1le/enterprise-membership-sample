"""What the platform tenant signs in through, as a file for `porth-install tenants apply`.

Porth keeps identity providers in a table of their own from 0.5.10 (PORTH-669), and only its
own code writes there. The values are Porth's auth.* settings, which the auth proxy signs in
with too: from one place, so the two can't disagree. scripts/porth-platform-sign-in.sh runs
this and then `tenants apply`, which writes only what is missing or different.

A platform tenant whose main provider is a shared one is left alone, and gets no file: a
platform admin keeps that one, under Shared providers. `porth-install check` says if it isn't
the one in the settings.

    python3 scripts/platform_sign_in.py --environment porth-dau \\
        --tenants-table porth-tenants-dev --surface sample-app:admin --out platform.json

Needs porth-install >= 0.4.52, and ESTYN_SETTINGS_PROVIDER/_TABLE.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any

#: The auth.* settings a provider is made of, by their names in its configuration.
SETTINGS = {"issuer": "issuer", "jwks_uri": "jwks_uri", "interactive_client_id": "client_id",
            "audience": "audience"}


def declaration(auth: dict[str, Any], surface: str, *, current: Any = None) -> dict[str, Any]:
    """The platform's part of the file: *auth*'s provider on *surface*, under the id and the
    name of *current*, the one it signs in through now."""
    missing = [name for name in ("issuer", "jwks_uri", "interactive_client_id") if not auth.get(name)]
    if missing:
        raise ValueError(f"Porth's settings have no {', '.join('auth.' + m for m in missing)}")
    protocol = auth.get("protocol") or "oidc"
    config = {field: auth[name] for name, field in SETTINGS.items() if auth.get(name)}
    idp = {
        "idp_id": current.idp_id if current else protocol,
        "display_name": current.display_name if current else "Platform sign-in",
        "primary": True,
        "config": {**config, "protocol": protocol, "surface": surface},
    }
    if current and current.description:
        idp["description"] = current.description
    platform: dict[str, Any] = {"idps": [idp]}
    if auth.get("audience"):
        # The post-login Action names its claims after the audience (PORTH-479).
        platform["claim_mapping"] = {
            "schema_version": "2.0", "default_roles": [],
            "fields": [{"name": "roles", "source": f"{auth['audience'].rstrip('/')}/roles",
                        "type": "collection", "required": False, "ops": [{"op": "resolve_roles"}]}],
        }
    return {"platform": platform}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--environment", required=True)
    parser.add_argument("--tenants-table", required=True)
    parser.add_argument("--surface", required=True)
    parser.add_argument("--out", required=True, help="written only when there is something to apply")
    args = parser.parse_args(argv)

    import boto3
    from porth_common import settings
    from porth_common.providers.aws.repositories.tenant_idp_repo import TenantIdpRepository
    from porth_install.settings import current_auth

    client = boto3.client("dynamodb")
    repo = TenantIdpRepository(args.tenants_table, connect=lambda: client,
                               environment=args.environment)
    current = next((i for i in repo.list(settings.platform_tenant_id()) if i.primary), None)
    if current is not None and current.shared:
        print(f"{args.environment}: platform operators sign in through {current.display_name!r}, "
              f"a shared provider. A platform admin keeps it, so it is left as it is.")
        return 0
    try:
        declared = declaration(current_auth(os.environ.get("ESTYN_SETTINGS_TABLE")), args.surface,
                               current=current)
    except ValueError as exc:
        print(f"::error::{args.environment}: no platform sign-in provider to write: {exc}. "
              f"They are written by porth-install.yml's settings step.")
        return 1
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(declared, fh, indent=2)
    print(json.dumps(declared, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
