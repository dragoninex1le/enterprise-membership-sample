#!/usr/bin/env bash
# Move identity providers to their own table (Porth 0.5.10, PORTH-669): one step of three.
#
#   porth-idps.sh copy     before the stack update. Sign-in is untouched: the running Porth
#                          doesn't look at the new table.
#   porth-idps.sh finish   straight after it: what changed since, then every provider checked
#                          and the conversion closed. Nothing is read from the old rows again.
#
# Both do nothing on a later run. The third, `idps remove-old`, deletes the old rows and is a
# run somebody starts (porth-admin.yml, remove-old-identity-providers): until it, going back to
# 0.5.9 is still possible.
#
# Env: EFF_PORTH_VERSION, EFF_ENV_NAME, PORTH_INSTALL_VERSION; CA_OWNER, AWS_REGION (optional).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
STEP="${1:?copy or finish}"

if ! "$here/porth-version-at-least.sh" 0.5.10 "${EFF_PORTH_VERSION:?}"; then
  echo "Porth ${EFF_PORTH_VERSION} keeps identity providers with their tenants; nothing to move."
  exit 0
fi

"$here/porth-install-pip.sh" "${PORTH_INSTALL_VERSION:?}"

IDPS=(porth-install idps "$STEP" --tenants-table "porth-tenants-${EFF_ENV_NAME:?}")
"${IDPS[@]}" --dry-run
"${IDPS[@]}"
