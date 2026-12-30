#!/usr/bin/env bash
# Register EMS's surfaces in every declared environment, and put the sign-ins that
# name none on the admin one (Porth >= 0.4.43, PORTH-698).
#
# From 0.4.43 nobody signs in to an environment with no surfaces, nor through an
# identity provider that names none. Both environments share this one Porth, so both
# are made ready here, whichever branch the app in each was deployed from.
#
# The app's own deploy registers the same file for its environment
# (deploy-sample-app.yml). This does too because an install can't wait for that: the
# platform's operators sign in as soon as Porth is up.
#
# Runs twice, like porth-settings-apply.sh: before the stack update, so the new Porth
# finds them, and after the platform bootstrap, for an environment that had no tables
# or no platform tenant the first time. The second is otherwise a no-op.
#
#   PORTH_INSTALL_VERSION   from the release manifest (resolve-porth-release.sh)
#   ENV_NAME                the Porth stack's Environment (table-name suffix)
#   ENV_SCOPES              the declared environments: a JSON array, or comma-separated
#   ESTYN_SETTINGS_PROVIDER ESTYN_SETTINGS_TABLE   EMS's settings table
#   CA_OWNER AWS_REGION     (optional; porth-install-pip.sh defaults them)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
DECLARATION="$here/../deploy/sample-app/permissions.json"

: "${PORTH_INSTALL_VERSION:?resolve-porth-release.sh did not set PORTH_INSTALL_VERSION}"
: "${ENV_NAME:?ENV_NAME is empty — cannot resolve the table names}"
: "${ENV_SCOPES:?ENV_SCOPES is empty — no declared environments}"

# `tenants attach-providers` came with porth-install 0.4.46 (Porth 0.5.3).
if ! "$here/porth-version-at-least.sh" 0.4.46 "$PORTH_INSTALL_VERSION"; then
  echo "::error::porth-install ${PORTH_INSTALL_VERSION} can't put sign-ins on a surface. Install Porth 0.5.3 or later."
  exit 1
fi

"$here/porth-install-pip.sh" "$PORTH_INSTALL_VERSION"

SURFACE=$(jq -er '"\(.namespace):\(.surfaces[] | select(.admin_area) | .key)"' "$DECLARATION")

for SCOPE in $(tr -d '[]" ' <<<"$ENV_SCOPES" | tr ',' ' '); do
  TABLES=(--environment "$SCOPE" --tenants-table "porth-tenants-${ENV_NAME}"
          --permissions-table "porth-permissions-${ENV_NAME}")
  echo "── ${SCOPE}: register the app's permissions and surfaces ──"
  porth-install register-permissions --file "$DECLARATION" "${TABLES[@]}" \
    --roles-table "porth-roles-${ENV_NAME}" --tenants all \
    --audit-table "porth-audit-log-${ENV_NAME}" --event-bus "porth-events-${ENV_NAME}"

  echo "── ${SCOPE}: sign-ins with no surface go on ${SURFACE} ──"
  ATTACH=(porth-install tenants attach-providers --surface "$SURFACE" "${TABLES[@]}"
          --audit-table "porth-audit-log-${ENV_NAME}" --event-bus "porth-events-${ENV_NAME}")
  "${ATTACH[@]}" --dry-run
  "${ATTACH[@]}"
done
