#!/usr/bin/env bash
# Write the API mapping map the Porth authorizers read (Porth >= 0.4.36).
#
# The authorizers stopped calling API Gateway for mapping keys: `porth-install
# routes refresh` builds (api id, stage) -> mapping key from every custom domain
# and writes it to the settings table. Run it after Porth's stack update and after
# every app deploy, since either can add or move a mapping. A dry run first, then
# --apply; the dry run's output is the audit trail.
#
# Env: EFF_PORTH_VERSION, PORTH_INSTALL_VERSION, ESTYN_SETTINGS_TABLE, CA_OWNER,
#      AWS_REGION.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

if ! "$here/porth-version-at-least.sh" 0.4.36 "${EFF_PORTH_VERSION:?}"; then
  echo "Porth ${EFF_PORTH_VERSION} reads mappings from API Gateway itself; nothing to write."
  exit 0
fi

: "${PORTH_INSTALL_VERSION:?}" "${ESTYN_SETTINGS_TABLE:?}" "${CA_OWNER:?}" "${AWS_REGION:?}"

"$here/porth-install-pip.sh" "$PORTH_INSTALL_VERSION"

echo "── plan ──"
porth-install routes refresh --table "$ESTYN_SETTINGS_TABLE" --region "$AWS_REGION"
echo "── apply ──"
porth-install routes refresh --table "$ESTYN_SETTINGS_TABLE" --region "$AWS_REGION" --apply
echo "── check ──"
porth-install routes check --table "$ESTYN_SETTINGS_TABLE" --region "$AWS_REGION"
