#!/usr/bin/env bash
# Put everything Porth reads into EMS's settings table, before the stack update
# (Porth >= 0.4.50, which reads nothing from Parameter Store or Secrets Manager).
#
# The table and its empty key secret are EMS's (infra/terraform/ems-install-once,
# settings.tf). Each command runs as a dry run first (the plan is the audit trail),
# then for real:
#
#   1. `settings apply`: the sign-in values (component porth) and the key and
#      certificate addresses (component porth-infra). The sign-in values are the
#      table's, plus what this pipeline derives (deploy/porth/scripts/build_auth_blob.py)
#      and the origin policy worked out from --root-url and --environments (until
#      0.4.50 the /porth/auth blob and `porth-install auth-config`). The key
#      addresses are deploy/porth/settings.json (the development key pool);
#      `porth-install deploy` passes them to the stack. The first run also creates
#      the auth proxy's login-state key, sealed (until 0.4.50 a secret of the stack's).
#   2. `service import`: each service document still only in Parameter Store
#      (/porth/{Environment}/services/*) is copied, once. EMS's own functions read
#      the Parameter Store copies until they move to the porth-common that reads
#      settings; ems-install-once keeps writing them until then.
#   3. `delegated-mint register`: the mint's document, from porth-infra's key.
#   4. `tenant-settings import-data-keys`: each tenant's data key, from Secrets
#      Manager into the tenant-settings table, where 0.4.50 reads it.
#
# Env: EFF_PORTH_VERSION, EFF_ENV_NAME, EFF_FIXED_ENV, PORTH_INSTALL_VERSION,
#      ESTYN_SETTINGS_TABLE, ESTYN_SETTINGS_SECRET, PORTH_DNS_ZONE,
#      PORTH_SPA_ORIGINS_RAW, PORTH_ROOT_URL_RESOLVED, PORTH_AUTH_ENVIRONMENTS_RAW,
#      CA_OWNER, AWS_REGION.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"

if ! "$here/porth-version-at-least.sh" 0.4.50 "${EFF_PORTH_VERSION:?}"; then
  echo "::error::Porth ${EFF_PORTH_VERSION} reads /porth/auth and the key addresses from Parameter Store;"
  echo "::error::this workflow installs 0.4.50 or later. An older release needs this workflow from before it."
  exit 1
fi

: "${PORTH_INSTALL_VERSION:?}" "${ESTYN_SETTINGS_TABLE:?}" "${ESTYN_SETTINGS_SECRET:?}"
: "${EFF_ENV_NAME:?}" "${CA_OWNER:?}" "${AWS_REGION:?}"
if [ -z "${PORTH_ROOT_URL_RESOLVED:-}" ]; then
  echo "::error::PORTH_ROOT_URL is unset. EMS serves tenant hosts, so sign-in needs it."
  exit 1
fi

"$here/porth-install-pip.sh" "$PORTH_INSTALL_VERSION"

auth_file="${RUNNER_TEMP:-/tmp}/porth-auth-values.json"
PORTH_SESSIONS_TABLE="porth-sessions-${EFF_ENV_NAME}" \
EFF_FIXED_ENVIRONMENT="${EFF_FIXED_ENV:-}" \
  python3 "$root/deploy/porth/scripts/build_auth_blob.py" > "$auth_file"

apply_args=(
  --table "$ESTYN_SETTINGS_TABLE" --secret "$ESTYN_SETTINGS_SECRET"
  --auth "$auth_file"
  --root-url "$PORTH_ROOT_URL_RESOLVED"
  --environments "${PORTH_AUTH_ENVIRONMENTS_RAW:-}"
  --tenant-host-certificates
  --values "$root/deploy/porth/settings.json"
)

echo "── settings: plan ──"
porth-install settings apply "${apply_args[@]}"
echo "── settings: apply ──"
porth-install settings apply "${apply_args[@]}" --apply

echo "── service documents from Parameter Store: plan ──"
porth-install service import --settings-table "$ESTYN_SETTINGS_TABLE" --environment "$EFF_ENV_NAME"
echo "── service documents from Parameter Store: apply ──"
porth-install service import --settings-table "$ESTYN_SETTINGS_TABLE" --environment "$EFF_ENV_NAME" --apply

echo "── the delegated mint's document: plan ──"
porth-install delegated-mint register --settings-table "$ESTYN_SETTINGS_TABLE" \
  --environment "$EFF_ENV_NAME" --dry-run
echo "── the delegated mint's document: apply ──"
porth-install delegated-mint register --settings-table "$ESTYN_SETTINGS_TABLE" \
  --environment "$EFF_ENV_NAME"

echo "── tenants' data keys from Secrets Manager: plan ──"
porth-install tenant-settings import-data-keys --branch "$EFF_ENV_NAME"
echo "── tenants' data keys from Secrets Manager: apply ──"
porth-install tenant-settings import-data-keys --branch "$EFF_ENV_NAME" --apply
