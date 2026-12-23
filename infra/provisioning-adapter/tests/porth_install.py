"""EMS's Porth install on moto, for tests that need a slot as a deploy leaves it.

The install is scripts/bootstrap_platform_tenant.py - run for real, not copied - then what the pipeline
adds to the platform tenant: its tier and role type, and its IdP, which `porth-install tenants apply`
writes with porth-common's put_idp (Porth 0.5.10). The adapter knows none of what it writes: `bootstrap`
on `porth` captures it.
"""
import importlib.util
import json
import re
from datetime import datetime, timezone
from pathlib import Path

import boto3

from test_porth_tenant import AUTH, ORG_ID, SLOT, TABLES

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "bootstrap_platform_tenant.py"
NAMESPACE = f"{AUTH['audience']}/roles"
APP_GRANT = "ems.accounts-receivable.read"  # a consuming app's own grant on platform-admin (PORTH-609)


def install(monkeypatch, scope=SLOT):
    """EMS's Porth install: the shared script, then the platform tenant's tier, role type and IdP."""
    monkeypatch.setenv("PORTH_ENV_SCOPE", scope)
    monkeypatch.setenv("PORTH_ROLES_NAMESPACE", NAMESPACE)
    spec = importlib.util.spec_from_file_location(f"bootstrap_platform_tenant_{scope}", SCRIPT)
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    script.main()
    boto3.resource("dynamodb").Table(TABLES["tenants"]).update_item(
        Key={"PK": f"ENV#{scope}#TENANT#platform", "SK": "METADATA"},
        UpdateExpression="SET tenant_tier = :tier, role_type = :rt, updated_at = :ua",
        ExpressionAttributeValues={
            ":tier": "production", ":rt": "platform-admin",
            ":ua": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        },
    )
    platform_idp({"issuer": AUTH["issuer"], "jwks_uri": AUTH["jwks_uri"], "client_id": AUTH["interactive_client_id"],
                  "audience": AUTH["audience"], "protocol": AUTH["protocol"]}, scope)
    return script


def platform_idp(config, scope=SLOT):
    from porth_common.models.tenant_idp import IdpSpec
    from porth_common.providers.aws.repositories.tenant_idp_repo import TenantIdpRepository
    from porth_common.tenants.idps import put_idp
    resource = boto3.resource("dynamodb")
    repo = TenantIdpRepository(TABLES["tenants"], lambda: resource, environment=scope)
    return put_idp(repo, lambda tenant_id: None, "platform", "oidc", IdpSpec(display_name="Single sign-on", config=config),
                   actor="porth-install", primary=True, enforce_unique=False)


def role_id(scope=SLOT):
    roles = boto3.resource("dynamodb").Table(TABLES["roles"]).query(
        KeyConditionExpression="pk = :pk", ExpressionAttributeValues={":pk": f"ENV#{scope}#TENANT#platform"})["Items"]
    return next(r["id"] for r in roles if r.get("name") == "platform-admin")


def slot_rows(scope=SLOT, with_sessions=False):
    """Every row of a slot in Porth's tables, exactly as stored, as comparable JSON."""
    out = set()
    for kind, name in TABLES.items():
        if kind == "sessions" and not with_sessions:
            continue
        for item in boto3.client("dynamodb").scan(TableName=name)["Items"]:
            pk = (item.get("PK") or item.get("pk"))["S"]
            if pk.startswith(f"ENV#{scope}#"):
                out.add((kind, json.dumps(item, sort_keys=True, default=str)))
    return out
