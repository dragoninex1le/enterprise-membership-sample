# What porth-install-role needs to run `porth-install deploy` (PORTH-657, Porth >= 0.4.34).
#
# porth-install.yml installs Porth with `porth-install deploy`, which checks the stack
# before it changes it. In Components these grants are in the receiving-account template
# (infra/receiving-account-templates/porth-install-role.yaml). EMS's porth-install-role was
# not created from that template — no stack owns it — so they are attached here, beside
# the settings grants, instead.
#
# The role cannot add these itself: an install role able to widen its own policy would
# make the boundary meaningless. So this is applied by hand, like the rest of this module.

locals {
  porth_stack_arns = [
    "arn:aws:cloudformation:${var.aws_region}:${data.aws_caller_identity.current.account_id}:stack/porth-*/*",
    "arn:aws:cloudformation:${var.aws_region}:${data.aws_caller_identity.current.account_id}:stack/serverlessrepo-porth-*/*",
  ]
  porth_function_arns = [
    "arn:aws:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:function:porth-*",
    "arn:aws:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:function:porth-*:*",
  ]
}

resource "aws_iam_role_policy" "porth_install_deploy" {
  count = var.porth_install_role_name == "" ? 0 : 1

  name = "porth-install-deploy"
  role = var.porth_install_role_name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # A stack stuck in UPDATE_ROLLBACK_FAILED is recovered in place, skipping only
        # resources `deploy` has verified are gone.
        Sid    = "ContinueRollback"
        Effect = "Allow"
        # DetectStackResourceDrift (porth-install 0.4.25): recreate_missing reads the
        # configuration the stack records for a missing function from a drift check.
        Action   = ["cloudformation:ContinueUpdateRollback", "cloudformation:DetectStackResourceDrift"]
        Resource = local.porth_stack_arns
      },
      {
        # Every Lambda function and alias the stack records is looked up before any
        # change set: one deleted outside CloudFormation fails the update and then its
        # rollback.
        Sid      = "PorthLambdaInventory"
        Effect   = "Allow"
        Action   = ["lambda:GetFunction", "lambda:GetAlias", "lambda:ListTags", "lambda:GetFunctionConcurrency"]
        Resource = local.porth_function_arns
      },
      {
        # recreate_missing: a deleted function goes back under its own name with the
        # stack's own role and image; a deleted alias back on a fresh version.
        Sid      = "PorthLambdaRepair"
        Effect   = "Allow"
        Action   = ["lambda:CreateFunction", "lambda:PublishVersion", "lambda:CreateAlias", "lambda:PutFunctionConcurrency", "lambda:TagResource"]
        Resource = local.porth_function_arns
      },
      {
        Sid    = "PassFunctionRolesToLambdaOnly"
        Effect = "Allow"
        Action = "iam:PassRole"
        Resource = [
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/serverlessrepo-porth-*",
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/porth-*",
        ]
        Condition = {
          StringEquals = { "iam:PassedToService" = "lambda.amazonaws.com" }
        }
      },
      {
        # The stand-in runs the release image the stack already uses, from the
        # Components registry.
        Sid      = "PorthImagePull"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = "arn:aws:ecr:${var.aws_region}:${var.codeartifact_owner}:repository/porth"
      },
      {
        # Porth >= 0.4.36: `porth-install routes refresh` reads every custom domain
        # and its API mappings to write the map the authorizers read. Read-only:
        # GetDomainNames and GetApiMappings. (Components' receiving-account template
        # grants the install role apigateway:* on its own; this role was not made
        # from it.)
        Sid    = "ReadApiMappings"
        Effect = "Allow"
        Action = "apigateway:GET"
        Resource = [
          "arn:aws:apigateway:${var.aws_region}::/domainnames",
          "arn:aws:apigateway:${var.aws_region}::/domainnames/*",
        ]
      },
    ]
  })
}

# Porth >= 0.5.10 (PORTH-669): the install saves identity providers in a table of their
# own, and each save checks in its transaction that the tenant is there and that nobody
# changed the provider meanwhile. The role already reads and writes Porth's tables; it
# did not have this one action (checked against the live role, 2026-12-22).
resource "aws_iam_role_policy" "porth_install_idps" {
  count = var.porth_install_role_name == "" ? 0 : 1

  name = "porth-install-idps"
  role = var.porth_install_role_name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "CheckWhileSavingProviders"
        Effect = "Allow"
        Action = "dynamodb:ConditionCheckItem"
        Resource = [
          "arn:aws:dynamodb:${var.aws_region}:${data.aws_caller_identity.current.account_id}:table/porth-tenants-${var.porth_branch}",
          "arn:aws:dynamodb:${var.aws_region}:${data.aws_caller_identity.current.account_id}:table/porth-tenant-idps-${var.porth_branch}",
        ]
      },
    ]
  })
}
