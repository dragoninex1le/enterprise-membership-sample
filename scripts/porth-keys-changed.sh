#!/usr/bin/env bash
# After Porth's KMS keys change: move its data onto the new ones (Porth >= 0.4.47).
#
# Run by porth-install.yml's keys_changed box, right after the stack update.
#   1. Every tenant's data key is wrapped with the install's current tenant-settings key.
#      Until then no sealed tenant setting opens, an identity provider's client secret
#      included. Tenants already done are skipped.
#   2. Every browser session is deleted, so people sign in again. One sealed with the old
#      session key would fail when its tokens need refreshing.
#
# The grants are ems-install-once's (shared_keys.tf, porth_install_key_change).
#
# Env: EFF_PORTH_VERSION, EFF_ENV_NAME, PORTH_INSTALL_VERSION, CA_OWNER, AWS_REGION.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

if ! "$here/porth-version-at-least.sh" 0.4.47 "${EFF_PORTH_VERSION:?}"; then
  echo "::error::keys_changed needs Porth 0.4.47 or later; ${EFF_PORTH_VERSION} has no rewrap or sessions clear."
  exit 1
fi

"$here/porth-install-pip.sh" "${PORTH_INSTALL_VERSION:?}"

echo "── tenants' data keys: plan ──"
# The install key is porth-infra's infra.tenant_settings_key_arn (Porth 0.4.50).
porth-install tenant-settings rewrap --branch "${EFF_ENV_NAME:?}" \
  --settings-table "${ESTYN_SETTINGS_TABLE:?}"
echo "── tenants' data keys: apply ──"
porth-install tenant-settings rewrap --branch "$EFF_ENV_NAME" \
  --settings-table "$ESTYN_SETTINGS_TABLE" --apply

echo "── browser sessions ──"
porth-install sessions clear --branch "$EFF_ENV_NAME" --apply
