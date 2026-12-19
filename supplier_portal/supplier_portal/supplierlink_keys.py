"""SupplierLink's signing keys, in EMS's settings table (component ``ems-supplierlink``).

One P-256 pair per environment:

=====================================  ===========  ======================================
Item                                   Scope        What it is
=====================================  ===========  ======================================
``supplierlink.public_key``            environment  PEM the supplier portal checks
                                                    SupplierLink's assertions with
``supplierlink.simulator_private_key`` environment  PEM the SupplierLink simulator signs
                                                    with, sealed
=====================================  ===========  ======================================

EMS's install (porth-install.yml) writes them, for every declared environment: the first
time it makes the pair, and after that it keeps it. An environment that already has both
items is left alone unless ``--rotate`` is given. Nothing is written without ``--apply``.

Readers:

* the supplier portal (``web.supplierlink_key``) reads the public key;
* the simulator (``supplierlink_sim``) reads the private key, the only reader of the
  sealed item. The live proof (``scripts/supplier_proof.py``) asks the simulator to
  sign rather than read the key, so the proof's role never holds the table's key secret,
  which opens every sealed value in the table.

They used to be in Parameter Store, written by Terraform (``ems-install-once``).

Run (from ``supplier_portal/``, with porth-install installed)::

    python -m supplier_portal.supplierlink_keys --table ems-settings \\
        --secret ems-settings/key --environments porth-dau,porth-sample [--rotate] [--apply]

``--environments`` also takes the install's JSON list (``["porth-dau", "porth-sample"]``).
"""

from __future__ import annotations

import argparse
import sys
from typing import Any

COMPONENT = "ems-supplierlink"
PUBLIC_KEY = "supplierlink.public_key"
PRIVATE_KEY = "supplierlink.simulator_private_key"

#: The permissions porth-install writes Porth's own settings under.
READ = "platform.settings.read"
WRITE = "platform.settings.write"
INSTALL = "@install"


def declaration() -> dict[str, Any]:
    """The component's estyn-settings declaration. The private key has no read
    permission: it is never shown outside the runtime."""
    return {
        "component": COMPONENT,
        "items": [
            {
                "name": PUBLIC_KEY,
                "description": "SupplierLink's assertion-signing public key (P-256 PEM). "
                               "The supplier portal accepts only assertions it verifies.",
                "scope": "environment",
                "read_permission": READ,
                "write_permission": WRITE,
            },
            {
                "name": PRIVATE_KEY,
                "description": "The SupplierLink simulator's signing key (P-256 PEM, "
                               "PKCS#8), the pair of supplierlink.public_key. Sealed.",
                "scope": "environment",
                "encrypted": True,
                "write_permission": WRITE,
            },
        ],
    }


def new_pair() -> tuple[str, str]:
    """(public PEM, private PEM) of a new P-256 key."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = ec.generate_private_key(ec.SECP256R1())
    private = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption()).decode()
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()
    return public, private


def has_pair(rows: list[dict[str, Any]], environment: str) -> bool:
    """Whether *environment* already has both items, the private key sealed."""
    have = {row["item"]: row for row in rows if row.get("environment") == environment}
    public = have.get(PUBLIC_KEY)
    private = have.get(PRIVATE_KEY)
    return bool(public and public.get("value") and private and private.get("sealed"))


def values(environment: str, public: str, private: str) -> dict[str, dict[str, str]]:
    """The values to write: *environment*'s pair, and an empty install-wide value of each,
    so an environment that was given none has none."""
    return {INSTALL: {PUBLIC_KEY: "", PRIVATE_KEY: ""},
            environment: {PUBLIC_KEY: public, PRIVATE_KEY: private}}


def environments_from(given: str) -> list[str]:
    """A comma-separated list, or a JSON array of names."""
    import json

    text = given.strip()
    names = json.loads(text) if text.startswith("[") else text.split(",")
    out = [str(name).strip() for name in names if str(name).strip()]
    if not out:
        raise ValueError("--environments names none")
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m supplier_portal.supplierlink_keys",
        description="Write SupplierLink's signing keys to EMS's settings table "
                    "(dry run unless --apply).")
    parser.add_argument("--table", required=True, help="EMS's settings table")
    parser.add_argument("--secret", required=True, help="the table's key secret")
    parser.add_argument("--environments", required=True,
                        help="porth-dau,porth-sample or a JSON array of names")
    parser.add_argument("--freshness-seconds", type=int, default=60)
    parser.add_argument("--rotate", action="store_true",
                        help="replace the pair the environment already has")
    parser.add_argument("--apply", action="store_true", help="write (default: dry run)")
    args = parser.parse_args(argv)

    import estyn_settings
    from porth_install.settings_rows import rows

    try:
        environments = environments_from(args.environments)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    store = estyn_settings.Store.dynamodb(args.table)
    # The install role never holds the key secret, so what is there is read from the rows:
    # a sealed value shows as present, without its value.
    existing = rows(COMPONENT, table=args.table)
    wanted = [env for env in environments if args.rotate or not has_pair(existing, env)]
    for env in environments:
        if env not in wanted:
            print(f"{env}: SupplierLink's keys are already in {args.table}; kept "
                  f"(--rotate replaces them)")
    if not wanted:
        return 0
    if args.apply:
        # Never replaces the key: the table and secret `settings apply` set up.
        estyn_settings.ensure_table(
            store, estyn_settings.Keys.secrets_manager(), secret_name=args.secret,
            freshness_check_seconds=args.freshness_seconds, actor="ems-install")
    for env in wanted:
        # One environment a plan: the others' rows are not in it, so it leaves them be.
        planned = estyn_settings.plan(store, declaration(), values(env, *new_pair()),
                                      actor="ems-install")
        print(f"{env}: {'a replacement' if args.rotate else 'a new'} pair for {COMPONENT}")
        if planned.errors:
            print("refused: " + "; ".join(planned.errors), file=sys.stderr)
            return 1
        if args.apply:
            print(f"applied: {estyn_settings.apply(store, planned)}")
    if not args.apply:
        print("(dry run: nothing written; pass --apply)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
