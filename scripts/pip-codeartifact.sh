#!/usr/bin/env bash
# Point pip at both CodeArtifact repositories EMS's functions install from.
#
#   scripts/pip-codeartifact.sh
#
# porth-py is the main index: porth-common, and PyPI, which it proxies.
# estyn-platform-py is the extra one: estyn-shopify-auth and estyn-settings
# (shopify_app/). `sam build` runs pip itself, so this writes pip's own
# configuration rather than passing options.
#
# Env: CA_OWNER (default 084847995635), AWS_REGION (default us-east-1).
set -euo pipefail

owner="${CA_OWNER:-084847995635}"
region="${AWS_REGION:-us-east-1}"

aws codeartifact login --tool pip --domain porth --domain-owner "$owner" \
  --repository porth-py --region "$region"

# Masked on this script's own stdout before anything can print it.
token=$(aws codeartifact get-authorization-token --domain estyn-platform \
  --domain-owner "$owner" --region "$region" --query authorizationToken --output text)
echo "::add-mask::$token"
endpoint=$(aws codeartifact get-repository-endpoint --domain estyn-platform \
  --domain-owner "$owner" --repository estyn-platform-py --format pypi \
  --region "$region" --query repositoryEndpoint --output text)
pip config set global.extra-index-url "https://aws:${token}@${endpoint#https://}simple/"
echo "pip reads porth-py and estyn-platform-py"
