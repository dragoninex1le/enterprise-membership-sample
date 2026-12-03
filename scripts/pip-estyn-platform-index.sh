#!/usr/bin/env bash
# Add estyn-platform-py to pip's indexes, beside the porth-py one that
# `aws codeartifact login --tool pip` sets.
#
# lambdas/requirements.txt needs both: porth-common is in porth-py, and
# estyn-settings (which porth-common reads Porth's settings through) is in
# estyn-platform-py. Written to pip's config, so `sam build` uses it too.
#
# The ::add-mask:: line must reach the runner on the step's own stdout, before
# the token is used (see porth-install-pip.sh).
#
# Env: CA_OWNER (default 084847995635), AWS_REGION (default us-east-1).
set -euo pipefail

owner="${CA_OWNER:-084847995635}"
region="${AWS_REGION:-us-east-1}"

token=$(aws codeartifact get-authorization-token --domain estyn-platform \
  --domain-owner "$owner" --region "$region" --query authorizationToken --output text)
echo "::add-mask::$token"
endpoint=$(aws codeartifact get-repository-endpoint --domain estyn-platform \
  --domain-owner "$owner" --repository estyn-platform-py --format pypi \
  --region "$region" --query repositoryEndpoint --output text)

pip config set global.extra-index-url \
  "https://aws:${token}@${endpoint#https://}simple/" >/dev/null
echo "pip also reads estyn-platform-py"
