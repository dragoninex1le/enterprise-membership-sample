"""Read deploy/porth/delegated/connectors.json for porth-delegated-config.sh.

    delegated_connectors.py FILE                  `connector role,role` per connector:
                                                  enabled in every environment
    delegated_connectors.py FILE roles SLOT       `tenant role surface perm,perm description`
                                                  per role a tenant's mapping names
                                                  (porth-install tenant-role put)
    delegated_connectors.py FILE mappings SLOT    `tenant connector host=role host=role`
                                                  per tenant (delegated-mapping put)

A connector's optional `roles` are the Porth roles its mappings name, each on one
surface with exactly the permissions given; `tenants` maps slot -> tenant -> host role ->
Porth role. A mapped role must be within the connector's allowed_roles, or the mint
refuses it; a role the connector declares is made in every tenant that maps to it.
"""
import json
import re
import sys

NAME = re.compile(r"^[a-z0-9][a-z0-9-]*$")
HOST_ROLE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")


def fail(message):
    sys.exit(f"connectors.json: {message}")


with open(sys.argv[1], encoding="utf-8") as f:
    connectors = json.load(f)["connectors"]
mode = sys.argv[2] if len(sys.argv) > 2 else "connectors"
slot = sys.argv[3] if len(sys.argv) > 3 else ""

for connector, spec in sorted(connectors.items()):
    allowed = spec.get("allowed_roles") or []
    if not NAME.match(connector) or not allowed or not all(NAME.match(r) for r in allowed):
        fail(f"{connector!r} needs a lower-case name and at least one allowed role")
    roles = spec.get("roles") or {}
    for role, role_spec in roles.items():
        if role not in allowed:
            fail(f"{connector}: role {role!r} is outside its allowed_roles {allowed}")
        if not role_spec.get("surface") or not role_spec.get("permissions"):
            fail(f"{connector}: role {role!r} needs a surface and at least one permission")
    tenants = spec.get("tenants") or {}
    for where, by_tenant in tenants.items():
        for tenant, mapping in by_tenant.items():
            for host, role in mapping.items():
                if not HOST_ROLE.match(host) or role not in allowed:
                    fail(f"{connector}: {where}/{tenant} maps {host!r} to {role!r}, "
                         f"which is not one of its allowed_roles {allowed}")

    if mode == "connectors":
        print(connector, ",".join(allowed))
    elif mode == "roles":
        for tenant, mapping in sorted((tenants.get(slot) or {}).items()):
            for role in sorted(set(mapping.values()) & set(roles)):
                r = roles[role]
                print(tenant, role, r["surface"], ",".join(r["permissions"]),
                      r.get("description", ""))
    elif mode == "mappings":
        for tenant, mapping in sorted((tenants.get(slot) or {}).items()):
            print(tenant, connector, " ".join(f"{h}={r}" for h, r in sorted(mapping.items())))
    else:
        sys.exit(f"unknown mode {mode!r}: connectors, roles or mappings")
