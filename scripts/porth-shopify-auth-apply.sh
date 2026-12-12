#!/usr/bin/env bash
# Write sign in with Shopify's settings (Porth >= 0.4.43, porth-install >= 0.4.33).
#
# Component estyn-shopify-auth, in the same table and with the same key secret as
# Porth's own settings. deploy/porth/shopify-auth.json names each environment's
# Shopify apps by client id, with the scopes each asks for at sign-in and the
# variable its client secret is in (never the secret):
#
#   {"porth-dau": {"<client id>": {"scopes": "read_products",
#                                  "secret_env": "SHOPIFY_CLIENT_SECRET_PORTH_DAU"}}}
#
# The variable is a secret of the porth-install GitHub environment, and what it holds is
# written sealed. With no file, Shopify sign-in is not configured and this does nothing.
#
# shopify_app/, the People and roles page, reads the same settings.
#
# Env: EFF_PORTH_VERSION, PORTH_INSTALL_VERSION, ESTYN_SETTINGS_TABLE,
#      ESTYN_SETTINGS_SECRET, CA_OWNER, AWS_REGION, SHOPIFY_CLIENT_SECRET_<SLOT>.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
values="$here/../deploy/porth/shopify-auth.json"

if ! "$here/porth-version-at-least.sh" 0.4.43 "${EFF_PORTH_VERSION:?}"; then
  echo "Porth ${EFF_PORTH_VERSION} predates Shopify apps by client id; nothing to write."
  exit 0
fi
if [ ! -f "$values" ]; then
  echo "No deploy/porth/shopify-auth.json: sign in with Shopify is not configured."
  exit 0
fi

: "${PORTH_INSTALL_VERSION:?}" "${ESTYN_SETTINGS_TABLE:?}" "${ESTYN_SETTINGS_SECRET:?}"
: "${CA_OWNER:?}" "${AWS_REGION:?}"

"$here/porth-install-pip.sh" "$PORTH_INSTALL_VERSION"

echo "── plan ──"
porth-install shopify-auth apply \
  --table "$ESTYN_SETTINGS_TABLE" --secret "$ESTYN_SETTINGS_SECRET" --values "$values"

echo "── apply ──"
porth-install shopify-auth apply \
  --table "$ESTYN_SETTINGS_TABLE" --secret "$ESTYN_SETTINGS_SECRET" --values "$values" --apply
