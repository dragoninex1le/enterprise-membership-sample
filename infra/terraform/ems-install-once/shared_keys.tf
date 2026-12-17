# The development key pool: one set of keys in components (084847995635), used by every
# development environment instead of a set in each account. The keys and who may use them
# are in dragoninex1le/Components, infra/terraform/dev-key-pool.
#
# shared_key_arns is set to the pool's keys, created in components on 2026-12-15: applying
# this moves EMS onto them. Null keeps this account's own keys. keep_own_keys is false:
# EMS moved and was proven on the pool on 2026-12-15, so applying this schedules EMS's own
# keys for deletion and there is no going back. Steps: README.md, "Moving onto the
# development key pool".

variable "shared_key_arns" {
  description = <<-EOT
    The pool's full key ARNs, from dev-key-pool's `key_arns` output. Null: this account
    creates its own. `services` has one entry per signing_keys pair ("ffug/request").
  EOT
  type = object({
    porth = object({
      session                = string
      context_signing        = string
      delegated_mint_request = string
      tenant_settings        = string
    })
    services = map(string)
  })

  # dev-key-pool's key_arns output, 2026-12-15. ffug is EMS's first service.
  default = {
    porth = {
      session                = "arn:aws:kms:us-east-1:084847995635:key/9a225eec-ee67-402a-bcdb-250209655fbb"
      context_signing        = "arn:aws:kms:us-east-1:084847995635:key/70544b25-ebf7-4dd6-a1a4-19d63227235e"
      delegated_mint_request = "arn:aws:kms:us-east-1:084847995635:key/4a75c67b-eeb8-4883-b51d-8246bb14a7dc"
      tenant_settings        = "arn:aws:kms:us-east-1:084847995635:key/cb613136-9497-4dbc-a90d-9a1aaec576c8"
    }
    services = {
      "ffug/request"  = "arn:aws:kms:us-east-1:084847995635:key/ecd63b20-161c-42ff-bb0e-2fcc5c1d9d7e" # service-1-request
      "ffug/response" = "arn:aws:kms:us-east-1:084847995635:key/373e4d9d-b242-4fad-aef7-7f5b7b2c59dc" # service-1-response
    }
  }

  validation {
    condition = var.shared_key_arns == null ? true : (
      toset(keys(var.shared_key_arns.services)) ==
      toset([for k in var.signing_keys : "${k.service_id}/${k.direction}"])
    )
    error_message = "services needs exactly one entry per signing_keys pair, e.g. \"ffug/request\"."
  }
  validation {
    condition = var.shared_key_arns == null ? true : (
      length(distinct(concat(values(var.shared_key_arns.porth), values(var.shared_key_arns.services)))) ==
      length(var.shared_key_arns.services) + 4
    )
    error_message = "Every purpose needs its own key: sharing is between environments only."
  }
}

variable "use_shared_keys" {
  description = <<-EOT
    False goes back to this account's own keys with the pool's ARNs left in
    shared_key_arns, which re-wrapping the tenants' data keys still needs. Only while
    keep_own_keys is true: after that there is nothing to go back to.
  EOT
  type        = bool
  default     = true
}

variable "keep_own_keys" {
  description = <<-EOT
    Read only while the pool is in use. True keeps this account's own keys beside the
    pool's. False schedules all of them for deletion: only after the pool is proven and
    the tenants' data keys are re-wrapped.
  EOT
  type        = bool
  # False since 2026-12-15: both slots signed in, minted and called ffug on the pool, and
  # CloudTrail showed no use of EMS's own keys after the switch.
  default = false
}

locals {
  shared           = var.shared_key_arns != null && var.use_shared_keys
  own_signing_keys = !local.shared || var.keep_own_keys ? local.signing_keys : {}

  # The keys in use, whoever holds them.
  signing_key_arns = {
    for k in keys(local.signing_keys) :
    k => local.shared ? var.shared_key_arns.services[k] : aws_kms_key.service_signing[k].arn
  }

  # While an own key is kept beside the pool's it stays in the service document without an
  # alias, so it signs nothing new and a token signed just before the switch still verifies.
  retired_signing_keys = local.shared ? local.own_signing_keys : {}
}

data "aws_kms_public_key" "retired_service_signing" {
  for_each = local.retired_signing_keys

  key_id = aws_kms_key.service_signing[each.key].arn
}

# What porth-install-role needs to move Porth's data onto a different key: wrap every
# tenant's data key again, which opens it with the old key, and sign everyone out of the
# browser.
resource "aws_iam_role_policy" "porth_install_key_change" {
  count = var.shared_key_arns != null && var.porth_install_role_name != "" ? 1 : 0

  name = "porth-install-key-change"
  role = var.porth_install_role_name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "FindTenantDataKeys"
        Effect   = "Allow"
        Action   = "secretsmanager:ListSecrets" # takes no resource
        Resource = "*"
      },
      {
        Sid      = "RewrapTenantDataKeys"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
        Resource = "arn:aws:secretsmanager:${var.aws_region}:${data.aws_caller_identity.current.account_id}:secret:porth/*/tenant-data-key/*"
      },
      {
        Sid    = "TenantSettingsKeys"
        Effect = "Allow"
        Action = ["kms:Decrypt", "kms:GetPublicKey"]
        Resource = distinct(compact([
          module.porth_install_once.tenant_settings_key_arn,
          module.porth_install_once.own_tenant_settings_key_arn,
          var.shared_key_arns.porth.tenant_settings,
        ]))
      },
      {
        Sid      = "ClearBrowserSessions"
        Effect   = "Allow"
        Action   = ["dynamodb:Scan", "dynamodb:DeleteItem"]
        Resource = "arn:aws:dynamodb:${var.aws_region}:${data.aws_caller_identity.current.account_id}:table/porth-sessions-${var.porth_branch}"
      },
    ]
  })
}

# Porth 0.4.50 reads nothing from Parameter Store or Secrets Manager, and
# porth-install.yml moves what it read into the settings table before the stack update
# (scripts/porth-settings-apply.sh). What porth-install-role needs for that, beyond the
# settings grants in settings.tf:
#   - `service import` copies each /porth/{branch}/services/* document, once;
#   - `delegated-mint register` reads the pool's mint key (DescribeKey, GetPublicKey) to
#     write the mint's document, which porth-install-once's Terraform wrote until then;
#     `settings apply` checks each key address with DescribeKey;
#   - `settings apply --tenant-host-certificates` finds each slot's certificate by name.
# The pool's key policy already admits this account for DescribeKey and GetPublicKey
# (Components infra/terraform/dev-key-pool); this is the identity half.
resource "aws_iam_role_policy" "porth_install_settings_move" {
  count = var.shared_key_arns != null && var.porth_install_role_name != "" ? 1 : 0

  name = "porth-install-settings-move"
  role = var.porth_install_role_name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ServiceDocumentsFromParameterStore"
        Effect   = "Allow"
        Action   = "ssm:GetParametersByPath"
        Resource = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/porth/${var.porth_branch}/services"
      },
      {
        Sid      = "ServiceDocumentsFromParameterStoreValues"
        Effect   = "Allow"
        Action   = "ssm:GetParameters"
        Resource = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/porth/${var.porth_branch}/services/*"
      },
      {
        Sid      = "PoolKeyAddresses"
        Effect   = "Allow"
        Action   = ["kms:DescribeKey", "kms:GetPublicKey"]
        Resource = values(var.shared_key_arns.porth)
      },
      {
        Sid      = "TenantHostCertificates"
        Effect   = "Allow"
        Action   = "acm:ListCertificates" # takes no resource
        Resource = "*"
      },
    ]
  })
}
