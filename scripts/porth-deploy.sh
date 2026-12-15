#!/usr/bin/env bash
# Install or upgrade the Porth stack with `porth-install deploy` (PORTH-657).
#
# This replaces the hand-written change set this workflow used to run. porth-install
# (the version the release's manifest names) does, in order, and stops at the first
# thing it cannot prove safe:
#   - checks the release's manifest and the template's SHA-256;
#   - looks at the stack: upgrades a stable one, installs an absent one, recovers
#     UPDATE_ROLLBACK_FAILED in place past resources it verifies are gone, and
#     refuses failed-create states (deleting a Porth stack is a one-way door);
#   - looks up every Lambda function and alias the stack records — one deleted
#     outside CloudFormation stops the run before any change set, and with
#     RECREATE_MISSING=true is put back under its own name first;
#   - refuses a change set that removes or replaces a table, key, bucket or secret;
#   - executes it and waits, printing the run's failed events on failure.
#
# Env: EFF_PORTH_VERSION, EFF_STACK_NAME, EFF_ENV_NAME, EFF_FIXED_ENV, EFF_LOG_LEVEL,
#      EFF_BROWSER_CACHE_TTL, ESTYN_SETTINGS_TABLE, PORTH_INSTALL_VERSION, AWS_REGION;
#      optional PORTH_DNS_ZONE, CFN_EXECUTION_ROLE_ARN, AUTHORIZER_PROVISIONED_CONCURRENCY,
#      RECREATE_MISSING (true|false).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

if ! "$here/porth-version-at-least.sh" 0.4.34 "${EFF_PORTH_VERSION:?}"; then
  echo "::error::Porth ${EFF_PORTH_VERSION} predates porth-install deploy (Porth 0.4.34, porth-install 0.4.24)."
  echo "::error::Install 0.4.34 or later; an older release needs this workflow from before PORTH-657's deploy."
  exit 1
fi

"$here/porth-install-pip.sh" "${PORTH_INSTALL_VERSION:?}"

# Every parameter on every run: one not passed takes the template's default.
params=(
  --parameter "Environment=${EFF_ENV_NAME:?}"
  # Empty on EMS: it serves several environments (PORTH-627). Presence is the mode.
  --parameter "FixedEnvironment=${EFF_FIXED_ENV:-}"
  # One level for all of them (PORTH-585); EMS runs DEBUG.
  --parameter "AuthorizerLogLevel=${EFF_LOG_LEVEL:?}"
  --parameter "ApiLogLevel=${EFF_LOG_LEVEL}"
  --parameter "BrowserGatewayCacheTtl=${EFF_BROWSER_CACHE_TTL:?}"
  --parameter "SettingsTableName=${ESTYN_SETTINGS_TABLE:?}"
  --parameter "AuthorizerProvisionedConcurrency=${AUTHORIZER_PROVISIONED_CONCURRENCY:-0}"
)
# No shared host (PORTH-655): no ApiDomainName/AcmCertificateArn. The authorizer
# derives tenant origins from the DNS zone.
if [ -n "${PORTH_DNS_ZONE:-}" ]; then
  params+=( --parameter "DnsZone=${PORTH_DNS_ZONE}" )
fi
# Porth 0.4.36: tenant settings, once the install-once Terraform has written the
# key's parameter. Before that the template leaves tenant settings out.
#
# Passed with its version (name:N): the stack reads it through a dynamic reference, and
# CloudFormation may not notice a new value behind the same text, which would leave Porth
# on the old key.
tenant_settings_param="/porth/${EFF_ENV_NAME}/infra/tenant-settings-key-arn"
if "$here/porth-version-at-least.sh" 0.4.36 "$EFF_PORTH_VERSION" \
   && tenant_settings_version=$(aws ssm get-parameter --name "$tenant_settings_param" \
        --query Parameter.Version --output text 2>/dev/null); then
  params+=( --parameter "TenantSettingsKeyArnFromSsm=${tenant_settings_param}:${tenant_settings_version}" )
else
  echo "tenant settings: not configured (no ${tenant_settings_param}, or Porth < 0.4.36)"
fi
# Porth 0.4.42: sign in with Shopify. The auth proxy alone reads the settings
# key secret, to open the sealed Shopify client secret. The secret is EMS's
# (ems-install-once) under the AWS-managed key, so no SettingsKeyKmsKeyArn.
if "$here/porth-version-at-least.sh" 0.4.42 "$EFF_PORTH_VERSION"; then
  params+=( --parameter "SettingsKeySecretName=${ESTYN_SETTINGS_SECRET:?}" )
fi
# GitHubRepoOwner is never passed: CreateDeployRole stays false (PORTH-471).

role=()
if [ -n "${CFN_EXECUTION_ROLE_ARN:-}" ]; then
  role=( --execution-role-arn "$CFN_EXECUTION_ROLE_ARN" )
fi
recreate=()
if [ "${RECREATE_MISSING:-false}" = "true" ]; then
  recreate=( --recreate-missing )
fi

porth-install deploy \
  --version "$EFF_PORTH_VERSION" \
  --stack-name "${EFF_STACK_NAME:?}" \
  "${role[@]}" "${recreate[@]}" "${params[@]}" \
  --apply
