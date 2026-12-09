#!/usr/bin/env bash
# The adapter's pip extra indexes, written to $GITHUB_ENV as one PIP_EXTRA_INDEX_URL.
#
# Usage: codeartifact-extra-index.sh DOMAIN/REPOSITORY [DOMAIN/REPOSITORY ...]
# Env:   CA_OWNER (the account that owns the domains), AWS_REGION, GITHUB_ENV.
#
# One variable for every repository: a second `PIP_EXTRA_INDEX_URL=` line would replace the first,
# and `codeartifact login` would rewrite pip's one index-url. pip reads the variable as a
# space-separated list. porth-py holds porth-common; estyn-platform-py holds estyn-settings.
set -euo pipefail
: "${CA_OWNER:?}" "${AWS_REGION:?}" "${GITHUB_ENV:?}"

urls=()
for pair in "$@"; do
  domain=${pair%%/*}
  repository=${pair#*/}
  token=$(aws codeartifact get-authorization-token --domain "$domain" --domain-owner "$CA_OWNER" \
    --region "$AWS_REGION" --query authorizationToken --output text)
  echo "::add-mask::$token"
  endpoint=$(aws codeartifact get-repository-endpoint --domain "$domain" --domain-owner "$CA_OWNER" \
    --repository "$repository" --format pypi --region "$AWS_REGION" --query repositoryEndpoint --output text)
  urls+=("${endpoint/https:\/\//https://aws:$token@}simple/")
done
echo "PIP_EXTRA_INDEX_URL=${urls[*]}" >> "$GITHUB_ENV"
