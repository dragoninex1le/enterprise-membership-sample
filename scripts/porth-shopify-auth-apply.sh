#!/usr/bin/env bash
# Write sign in with Shopify's settings (Porth >= 0.4.42, porth-install >= 0.4.31).
#
# Component estyn-shopify-auth, in the same table and with the same key secret as
# Porth's own settings. deploy/porth/shopify-auth.json names each environment's
# Shopify app (client id and scopes; never the secret):
#
#   {"porth-dau": {"shopify.auth.client_id": "...", "shopify.auth.scopes": "read_products,..."}}
#
# Each environment's client secret comes from SHOPIFY_CLIENT_SECRET_<SLOT>
# (porth-dau → SHOPIFY_CLIENT_SECRET_PORTH_DAU), a secret of the porth-install
# GitHub environment, and is written sealed. With no file, Shopify sign-in is not
# configured and this does nothing.
#
# Env: EFF_PORTH_VERSION, PORTH_INSTALL_VERSION, ESTYN_SETTINGS_TABLE,
#      ESTYN_SETTINGS_SECRET, CA_OWNER, AWS_REGION, SHOPIFY_CLIENT_SECRET_<SLOT>.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
values="$here/../deploy/porth/shopify-auth.json"

if ! "$here/porth-version-at-least.sh" 0.4.42 "${EFF_PORTH_VERSION:?}"; then
  echo "Porth ${EFF_PORTH_VERSION} predates sign in with Shopify; nothing to write."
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
