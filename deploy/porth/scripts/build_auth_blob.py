#!/usr/bin/env python3
"""Build the sign-in values this pipeline derives, for `porth-install settings apply --auth`.

Porth 0.4.50: the sign-in values are settings items (auth.*) in EMS's settings table,
and `settings apply` writes them. This builds only the part that describes the stack's
shape, from the install's variables and the stack:

    PORTH_DNS_ZONE          e.g. ems.estynsoftware.cloud
    PORTH_SPA_ORIGINS_RAW   legacy origin list
    EFF_FIXED_ENVIRONMENT   the ADR-Z8 slot ('' on EMS: it serves several)
    PORTH_SESSIONS_TABLE    porth-sessions-{Environment}

Writes the values as JSON on stdout. Anything diagnostic goes to stderr, so the caller
can capture stdout directly.

What it does NOT decide:

* the identity provider (issuer, jwks_uri, interactive_client_id, audience, protocol,
  end_session_endpoint). Those are already in the table, and `settings apply` keeps
  what the table holds for any key not given here. Until 0.4.50 this builder read
  them from the hand-written /porth/config/testbed manifest on every install, and
  wrote the whole blob to /porth/auth for `settings apply` to copy;
* root_url, environments and tenant_origins, which `settings apply --root-url
  --environments` works out (until 0.4.50 `porth-install auth-config`);
* the browser-session key, which is infra.session_kms_key_arn (deploy/porth/settings.json).

It used to live inside a ``python3 -c '...'`` in the workflow (PORTH-598): an
apostrophe in a comment ended the shell string and broke the deploy (PORTH-589).
"""
from __future__ import annotations

import json
import os
import sys


#: Worked out by `settings apply` itself; never decided here.
MANAGED_KEYS = ("root_url", "environments", "tenant_origins")

#: The identity provider's values: kept as the table holds them.
IDP_KEYS = ("issuer", "jwks_uri", "interactive_client_id", "audience", "protocol",
            "end_session_endpoint")


def build(env: dict) -> dict:
    zone = env.get("PORTH_DNS_ZONE", "").rstrip(".")
    if not zone:
        raise SystemExit("::error::PORTH_DNS_ZONE is empty — the cookie domain derives from it")
    sessions_table = env.get("PORTH_SESSIONS_TABLE", "")
    if not sessions_table:
        raise SystemExit("::error::PORTH_SESSIONS_TABLE is empty — sign-in keeps its "
                         "sessions there")

    return {
        # No custom_domain: the shared porth-api.{zone} host is retired (PORTH-655);
        # every request arrives on a tenant API host, which names its own callback
        # and issuer.
        # No dns_zone either: the /porth/auth blob carried it, but nothing in Porth read
        # it, and `settings apply --auth` refuses a key Porth does not read.
        "cookie_domain": f".{zone}",
        "spa_origins": env.get("PORTH_SPA_ORIGINS_RAW", ""),
        "platform_tenant_id": "platform",
        # PORTH-654: a platform-console login always asks for credentials, so a
        # session from another slot or tenant is never reused for the console.
        "platform_login_prompt": "login",
        "environment": env.get("EFF_FIXED_ENVIRONMENT", ""),
        "sessions_table": sessions_table,
    }


def main() -> int:
    values = build(os.environ)
    print(f"sessions table {values['sessions_table']}, cookie domain {values['cookie_domain']}",
          file=sys.stderr)
    print(json.dumps(values))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
