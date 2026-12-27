# Porth's install-once infrastructure, held in THIS state.
#
# Porth ships `infra/terraform/porth-install-once` (Components) as a root module,
# and EMS used to apply it on its own, from a Components checkout, with a
# gitignored ems.tfvars. That left the one value that decides who may mint a
# delegated session — `delegated_mint_caller_role_arns` — on a laptop: not
# reviewed, not reproducible, and empty, so Porth refused every supplier session
# (KMS AccessDenied on Sign for ems-supplier-portal-porth-dau, 2026-11-08).
#
# So it is called here instead, as a child module, and its inputs are committed.
# Referenced at a pinned Components commit rather than copied: this repository is
# public and Components is not. Terraform ignores the module's own `backend` block
# when it is a child. Moving to a newer Porth install-once is a change of `ref`,
# reviewed like any other, and the plan shows exactly what it changes.
#
# Adopted once, on 2026-11-08: Porth's resources were moved out of their old state
# (porth-install-once/dev) into this one, under module.porth_install_once, from
# branch ems/porth-install-once-in-ems-state. That branch never reached main, so
# until this file came back every plan here read Porth's tables, keys and
# certificates as orphans to destroy. Keep this file while the state holds them.
locals {
  delegated_mint_callers = [
    for slot in lookup(var.delegated_mint_caller_slots, var.porth_branch, []) :
    "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/ems-supplier-portal-${slot}"
  ]
}

# Porth's resources are Porth's, tagged by Porth's module (Project=Porth,
# Module=porth-install-once). Without its own provider the module would inherit
# this one's default_tags and every Porth table, key and certificate would be
# re-tagged as EMS's on the first apply.
provider "aws" {
  alias  = "porth_install_once"
  region = var.aws_region
}

module "porth_install_once" {
  providers = { aws = aws.porth_install_once }

  # The Porth release EMS installs (deploy/porth/porth-install-version pairs with it).
  # porth-v0.4.47 added the development key pool (shared_key_arns). Since 0.4.50 Porth
  # reads settings, and the module no longer writes /porth/dev/infra/session-kms-key-arn,
  # context-signing-key-arn, delegated-mint-request-key-arn, tenant-host-certificate-arn/*
  # or /porth/dev/services/porth-delegated-mint: an apply from 0.4.47 removes those five,
  # which nothing in EMS reads. It keeps infra/tenant-settings-key-arn (prawf's adapter).
  # porth-v0.5.2: an application ends an assigned role (porth-common 0.1.0); the module is unchanged.
  # porth-v0.5.3: approval points along a repository's path (porth-common 0.1.1); the module is unchanged.
  # porth-v0.5.8: platform groups have members from any tenant (porth-common 0.1.5); the module is unchanged since 0.5.3, so no apply is needed.
  # porth-v0.5.10: adds the table porth-tenant-idps-dev (PORTH-669), applied on 2026-12-22 from the commit before the
  # tag, c975f0d; the module is the same in both, so no further apply is needed.
  # porth-v0.5.15: groups an application keeps (porth-common 0.1.13); the module is unchanged since 0.5.10, so no apply is needed.
  source = "git::https://github.com/dragoninex1le/Components.git//infra/terraform/porth-install-once?ref=porth-v0.5.10"

  # Porth's DEPLOYMENT axis, `dev` on EMS — the stack's Environment parameter. A
  # mismatch deploys cleanly and then cannot find its tables.
  environment = var.porth_branch

  # What ems.tfvars held, now reviewed. A testbed: disposable keys and tables.
  enable_deletion_protection = false
  kms_deletion_window_days   = 7
  alert_email                = ""

  # PORTH-656: one tenant-host certificate per slot.
  tenant_host_zone  = var.porth_tenant_host_zone
  tenant_host_slots = var.porth_tenant_host_slots

  # Who may mint a delegated principal (ADR-Z12). THE CONTROL: Porth's key policy
  # grants kms:Sign to these roles by name and to nobody else, whatever the
  # caller's own IAM says (template.yml SignMintRequests is only the caller's
  # half). Named as SLOTS; the role name is template.yml's own convention
  # (SupplierPortalRole: ems-supplier-portal-{EnvironmentSlot}), so the two cannot
  # drift apart. An environment the map does not name gets an empty list —
  # minting off, which is how Porth ships an install.
  #
  # Each role must exist before an apply: a key policy refuses an unknown
  # principal. If a stack ever REPLACES the role, the key policy is left holding
  # its old unique id, signing fails the same way, and the fix is to apply this
  # again.
  #
  # On the development key pool the pool's own list is the control (its
  # delegated-mint-request entry), and this grants only the invoke: a slot goes in
  # both.
  delegated_mint_caller_role_arns = local.delegated_mint_callers

  # shared_keys.tf: the development key pool.
  shared_key_arns = local.shared ? var.shared_key_arns.porth : null
  keep_own_keys   = var.keep_own_keys
}

output "porth_delegated_mint_callers" {
  description = "The roles Porth's key policy lets sign a delegated-mint request."
  value       = local.delegated_mint_callers
}
