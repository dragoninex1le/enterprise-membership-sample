"""Porth 0.4.50 — the sign-in values the install pipeline derives, for `settings apply --auth`.

Only the stack's shape. The identity provider's values are kept as EMS's settings table
holds them, and root_url / environments / tenant_origins are worked out by `settings
apply` itself (until 0.4.50, `porth-install auth-config` on the /porth/auth blob, which
this builder overwrote — PORTH-656 carried those keys across the gap).
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
_spec = importlib.util.spec_from_file_location(
    "build_auth_blob", ROOT / "deploy/porth/scripts/build_auth_blob.py"
)
build_auth_blob = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build_auth_blob)

ENV = {"PORTH_DNS_ZONE": "ems.estynsoftware.cloud.", "PORTH_SESSIONS_TABLE": "porth-sessions-dev"}


def test_the_stack_shape_is_derived():
    values = build_auth_blob.build(ENV)
    assert values["cookie_domain"] == ".ems.estynsoftware.cloud"
    assert "dns_zone" not in values, "Porth does not read it; settings apply refuses it"
    assert values["sessions_table"] == "porth-sessions-dev"
    assert values["platform_tenant_id"] == "platform"


def test_the_identity_provider_and_the_managed_keys_are_left_to_the_table():
    values = build_auth_blob.build(ENV)
    assert not set(build_auth_blob.IDP_KEYS) & set(values)
    assert not set(build_auth_blob.MANAGED_KEYS) & set(values)
    assert "session_kms_key_id" not in values, "it is infra.session_kms_key_arn"


def test_the_values_name_no_shared_host():
    """PORTH-655: the shared porth-api.{zone} host is retired."""
    assert "custom_domain" not in build_auth_blob.build(ENV)


@pytest.mark.parametrize("missing", ["PORTH_DNS_ZONE", "PORTH_SESSIONS_TABLE"])
def test_a_missing_input_stops_the_install(missing):
    with pytest.raises(SystemExit):
        build_auth_blob.build({k: v for k, v in ENV.items() if k != missing})


def test_every_value_is_one_porth_reads():
    """`settings apply --auth` refuses a key Porth does not read. Every key here is in
    porth-install's AUTH_KEYS (porth_install/settings.py); the first 0.4.50 install
    failed on dns_zone, which the old /porth/auth blob carried and nothing read."""
    known = {"cookie_domain", "spa_origins", "platform_tenant_id",
             "platform_login_prompt", "environment", "sessions_table"}
    assert set(build_auth_blob.build(ENV)) == known


def test_the_key_addresses_are_the_pools():
    """deploy/porth/settings.json is what `settings apply --values` writes as component
    porth-infra; the pool's ARNs are recorded in ems-install-once's shared_keys.tf.

    The file is flat ({item: value}), as porth-install reads --values. The second
    0.4.50 install failed on an "@install" wrapper: "names items Porth does not
    declare: @install"."""
    import re

    values = json.loads((ROOT / "deploy/porth/settings.json").read_text())
    assert "@install" not in values
    assert all(item.startswith("infra.") for item in values)
    pool = (ROOT / "infra/terraform/ems-install-once/shared_keys.tf").read_text()
    for item, name in [("infra.session_kms_key_arn", "session"),
                       ("infra.context_signing_key_arn", "context_signing"),
                       ("infra.tenant_settings_key_arn", "tenant_settings"),
                       ("infra.delegated_mint_request_key_arn", "delegated_mint_request")]:
        match = re.search(rf'^\s*{name}\s*=\s*"([^"]+)"', pool, re.M)
        assert match, name
        assert values[item] == match.group(1), item
