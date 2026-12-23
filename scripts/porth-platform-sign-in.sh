#!/usr/bin/env bash
# Give every declared environment's platform tenant its identity provider (Porth >= 0.5.10,
# PORTH-669), from Porth's auth.* settings, with `porth-install tenants apply`.
#
# Until 0.5.10 porth-bootstrap.yml wrote it onto the platform tenant's own record. Providers
# have a table of their own now, which only Porth's code writes, and this needs CodeArtifact,
# which the bootstrap's role doesn't read. So it runs after the bootstrap, under the install
# role, and after the surfaces are registered: a provider is saved on one.
#
#   PORTH_INSTALL_VERSION ENV_NAME ENV_SCOPES       as porth-surfaces.sh
#   ESTYN_SETTINGS_PROVIDER ESTYN_SETTINGS_TABLE    EMS's settings table
#   CA_OWNER AWS_REGION                             (optional)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
DECLARATION="$here/../deploy/sample-app/permissions.json"

: "${PORTH_INSTALL_VERSION:?resolve-porth-release.sh did not set PORTH_INSTALL_VERSION}"
: "${ENV_NAME:?ENV_NAME is empty — cannot resolve the table names}"
: "${ENV_SCOPES:?ENV_SCOPES is empty — no declared environments}"

# porth-install 0.4.52 is the one Porth 0.5.10 is released with.
if ! "$here/porth-version-at-least.sh" 0.4.52 "$PORTH_INSTALL_VERSION"; then
  echo "porth-install ${PORTH_INSTALL_VERSION}: this Porth has no providers' table; the platform tenant keeps the provider it has."
  exit 0
fi

"$here/porth-install-pip.sh" "$PORTH_INSTALL_VERSION"

SURFACE=$(jq -er '"\(.namespace):\(.surfaces[] | select(.admin_area) | .key)"' "$DECLARATION")

for SCOPE in $(tr -d '[]" ' <<<"$ENV_SCOPES" | tr ',' ' '); do
  echo "── ${SCOPE}: what platform operators sign in through ──"
  FILE="$(mktemp)"
  python3 "$here/platform_sign_in.py" --environment "$SCOPE" \
    --tenants-table "porth-tenants-${ENV_NAME}" --surface "$SURFACE" --out "$FILE"
  [ -s "$FILE" ] || continue
  APPLY=(porth-install tenants apply --file "$FILE" --environment "$SCOPE"
         --tenants-table "porth-tenants-${ENV_NAME}" --roles-table "porth-roles-${ENV_NAME}"
         --permissions-table "porth-permissions-${ENV_NAME}"
         --claim-mapping-configs-table "porth-claim-mapping-configs-${ENV_NAME}"
         --audit-table "porth-audit-log-${ENV_NAME}" --event-bus "porth-events-${ENV_NAME}")
  "${APPLY[@]}" --dry-run
  "${APPLY[@]}"
done
