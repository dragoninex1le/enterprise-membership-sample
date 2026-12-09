"""The slot map, and the one-slot data session (R8: one adapter per target, slot chosen per call).

The map is the target's own list of its slots, held in the target's own configuration. prawf names
a slot; the target resolves it. Adding a slot is a map entry — no IAM change, no redeploy of prawf.

**Isolation between slots is IAM, not routing.** This Lambda's own role holds no DynamoDB access at
all. Every data call runs on credentials from `data_session`, which assumes the data role with an
inline session policy that admits only partition keys under `ENV#{env_scope}#`. A bug that routed a
write to the wrong slot would be denied by AWS, not by this code getting the routing right.

Two things this module refuses to get wrong:

* **Slot names are checked before they become a glob.** The session policy is `StringLike`, so a
  slot named `*` would admit every slot. Names must match PORTH-627's EnvironmentSlot pattern, and a
  caller's slot must equal a map key exactly — it is looked up, never interpolated.
* **The delimiter is part of the pattern.** `ENV#porth-dau#*` does not match `ENV#porth-dau-probe#…`,
  which is the prefix-extension row PORTH-627's Stage C probes for.
"""
from __future__ import annotations

import json
import os
import re

import aws
from envelope import ContractError

#: PORTH-627's EnvironmentSlot AllowedPattern. It is also what keeps a name glob-free.
_SLOT_NAME = re.compile(r"^[a-z][a-z0-9-]*$")
#: common.schema.json `identifier`.
_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
ENVIRONMENT_CLASSES = ("disposable", "protected")

READ_ACTIONS = ("dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:DescribeTable")
#: PRF-12: the first write verb. Single-item writes only - every one of them carries a partition
#: key, so LeadingKeys holds it to the slot. Batch and transactional writes are not granted: Porth's
#: create path uses neither, and each would be one more shape to reason about.
WRITE_ACTIONS = ("dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem")
#: Porth's repositories publish an event for every write and raise if they cannot (porth-common
#: 0.0.9 `_put_event`), so a seed that may not publish would write a row and then fail. The role
#: policy names Porth's bus; the session only has to not take it away.
EVENT_ACTIONS = ("events:PutEvents",)

#: `ForAllValues` over an absent key evaluates TRUE, and a Scan carries no LeadingKeys — so a Scan
#: would pass a LeadingKeys-conditioned Allow and read every slot. Never granted through that Allow,
#: and PartiQL is denied outright.
NEVER = ("dynamodb:PartiQLSelect", "dynamodb:ExecuteStatement",
         "dynamodb:BatchExecuteStatement", "dynamodb:ExecuteTransaction")
#: PRF-20 (Richard, 2026-11-05): bootstrap captures, and reset restores, every row of the slot in
#: Porth's tables, so Scan is granted on those tables and on nothing else - not an index, not the
#: audit table. IAM cannot hold a Scan to one slot: DynamoDB may read other slots' rows, but the
#: scan's filter (snapshot.scan_slot) drops them before anything is returned, and no write can reach
#: them - writes stay LeadingKeys-bound.
SCAN = "dynamodb:Scan"
#: The snapshot bucket: the session reaches its own slot's prefix and no other.
SNAPSHOT_ACTIONS = ("s3:GetObject", "s3:PutObject", "s3:DeleteObject")
#: Porth's tables whose rows bootstrap captures - snapshot.TABLES, by environment variable.
#: Multi-IdP (2026-12-08): an IdP's client secret is a sealed tenant setting. Sealing reads - or, for a
#: tenant's first, creates - the tenant's data key in Secrets Manager and unwraps it with the install's
#: tenant-settings key. The settings rows themselves are DynamoDB, held to the slot by OneSlotOnly.
DATA_KEY_ACTIONS = ("secretsmanager:GetSecretValue", "secretsmanager:CreateSecret", "secretsmanager:TagResource")
UNWRAP_ACTIONS = ("kms:Decrypt", "kms:GetPublicKey")
SNAPSHOT_TABLES = ("PORTH_TENANTS_TABLE", "PORTH_ROLES_TABLE", "PORTH_PERMISSIONS_TABLE",
                   "PORTH_CLAIM_MAPPING_CONFIGS_TABLE", "PORTH_USERS_TABLE", "PORTH_ORG_UNITS_TABLE",
                   "PORTH_TENANT_SETTINGS_TABLE")


class SlotMapError(Exception):
    """The target's own configuration is wrong. Loud, never a default."""


def parse(raw: str) -> dict[str, dict]:
    try:
        doc = json.loads(raw)
    except json.JSONDecodeError as e:
        raise SlotMapError(f"slot map is not JSON: {e}") from e
    slots = doc.get("slots") if isinstance(doc, dict) else None
    if not isinstance(slots, dict) or not slots:
        raise SlotMapError('slot map must be {"slots": {"<slot>": {...}}} with at least one slot')

    out: dict[str, dict] = {}
    for name, cfg in slots.items():
        if not isinstance(name, str) or not _SLOT_NAME.fullmatch(name):
            raise SlotMapError(f"slot name {name!r} must match {_SLOT_NAME.pattern}")
        if not isinstance(cfg, dict):
            raise SlotMapError(f"slot {name!r}: configuration must be an object")
        env_id = cfg.get("environment_id")
        if not isinstance(env_id, str) or not _IDENTIFIER.fullmatch(env_id):
            raise SlotMapError(f"slot {name!r}: environment_id must be an identifier")
        klass = cfg.get("environment_class")
        if klass not in ENVIRONMENT_CLASSES:
            raise SlotMapError(f"slot {name!r}: environment_class must be one of {ENVIRONMENT_CLASSES}")
        # Under PORTH-627 the slot IS the env_scope. The override exists for the one case where it
        # is not — a residue scope such as `prod` — and it goes into a glob, so it is checked too.
        scope = cfg.get("env_scope", name)
        if not isinstance(scope, str) or not _SLOT_NAME.fullmatch(scope):
            raise SlotMapError(f"slot {name!r}: env_scope must match {_SLOT_NAME.pattern}")
        out[name] = {"environment_id": env_id, "environment_class": klass, "env_scope": scope}
    return out


def load() -> dict[str, dict]:
    """Read the map from the target's own configuration, every call. It is one GetParameter, and
    a map that changes takes effect at once rather than whenever a container happens to recycle."""
    name = os.environ["SLOT_MAP_PARAMETER"]
    raw = aws.client("ssm").get_parameter(Name=name)["Parameter"]["Value"]
    return parse(raw)


def resolve(slot_map: dict[str, dict], requested: object, version: object = None) -> tuple[str, dict]:
    """Turn the caller's slot into one of the target's. There is no default slot.

    Omission resolves only when the target serves exactly one slot. Otherwise a silent default is
    precisely the failure TAM §2.2 exists to catch: tests passing against a different environment
    from the one intended.

    Reason codes: contract 1.1's `slot_required` and `unknown_slot`; a 1.0 answer has neither, so
    it says `scope_violation`.
    """
    is_1_1 = bool(getattr(version, "is_1_1", False))
    if requested is None:
        if len(slot_map) == 1:
            name = next(iter(slot_map))
            return name, slot_map[name]
        raise ContractError(
            "refused", "slot_required" if is_1_1 else "scope_violation",
            f"this target serves {len(slot_map)} slots ({', '.join(sorted(slot_map))}); "
            "the call must name one. There is no default slot.",
        )
    if not isinstance(requested, str) or requested not in slot_map:
        raise ContractError(
            "refused", "unknown_slot" if is_1_1 else "scope_violation",
            f"slot {requested!r} is not one this target serves ({', '.join(sorted(slot_map))})",
        )
    return requested, slot_map[requested]


def tenants_table_arn() -> str:
    """Porth's tenants table, in the account the data role lives in."""
    account = os.environ["DATA_ROLE_ARN"].split(":")[4]
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    return f"arn:aws:dynamodb:{region}:{account}:table/{os.environ['PORTH_TENANTS_TABLE']}"


def table_arn(variable: str) -> str:
    return tenants_table_arn().rsplit("/", 1)[0] + f"/{os.environ[variable]}"


def sessions_table_arn() -> str:
    """Porth's sessions table, whose keys carry no environment, so LeadingKeys cannot hold it to a slot."""
    return table_arn("PORTH_SESSIONS_TABLE")


def snapshot_tables() -> list[str]:
    return [table_arn(v) for v in SNAPSHOT_TABLES]


def session_policy(env_scope: str) -> str:
    """The inline policy that narrows the data role to one slot for one call."""
    if not _SLOT_NAME.fullmatch(env_scope):
        # Unreachable through `parse`, and kept anyway: this string becomes an IAM glob.
        raise ValueError(f"refusing to build a key pattern from {env_scope!r}")
    return json.dumps({
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "OneSlotOnly",
                "Effect": "Allow",
                "Action": list(READ_ACTIONS + WRITE_ACTIONS),
                "Resource": "*",
                "Condition": {
                    "ForAllValues:StringLike": {"dynamodb:LeadingKeys": [f"ENV#{env_scope}#*"]},
                },
            },
            {"Sid": "PorthEvents", "Effect": "Allow", "Action": list(EVENT_ACTIONS), "Resource": "*"},
            # A session policy only narrows: Scan is allowed on these tables and on no other. The
            # role's own ScanNothingElse denies the rest as well.
            {"Sid": "ScanTheSlotsTables", "Effect": "Allow", "Action": [SCAN], "Resource": snapshot_tables()},
            # reset of porth-session clears the table. The one thing this session reaches beyond its
            # slot, and only to find rows and delete them - it can't read a row's token, or write one.
            {"Sid": "ClearTheSessionsTable", "Effect": "Allow", "Action": [SCAN, "dynamodb:DeleteItem", "dynamodb:DescribeTable"], "Resource": sessions_table_arn()},
            {"Sid": "OwnSnapshots", "Effect": "Allow", "Action": list(SNAPSHOT_ACTIONS),
             "Resource": f"arn:aws:s3:::{os.environ['PRAWF_SNAPSHOT_BUCKET']}/{env_scope}/*"},
            {"Sid": "NeverPartiQL", "Effect": "Deny", "Action": list(NEVER), "Resource": "*"},
            *_tenant_settings_statements(env_scope),
        ],
    }, separators=(",", ":"))


def _tenant_settings_statements(env_scope: str) -> list[dict]:
    """The slot's tenants' data keys - porth/{branch}/tenant-data-key/{slot}/{tenant} - and the install key
    that unwraps them. None when the install has no tenant settings (no key ARN in the environment)."""
    branch, key_arn = os.environ.get("PORTH_BRANCH", ""), os.environ.get("PORTH_TENANT_SETTINGS_KEY_ARN", "")
    if not (branch and key_arn):
        return []
    if not _SLOT_NAME.fullmatch(branch):
        raise ValueError(f"refusing to build a secret pattern from {branch!r}")
    return [
        {"Sid": "TheSlotsDataKeys", "Effect": "Allow", "Action": list(DATA_KEY_ACTIONS),
         "Resource": f"arn:aws:secretsmanager:*:*:secret:porth/{branch}/tenant-data-key/{env_scope}/*"},
        {"Sid": "UnwrapWithTheInstallKey", "Effect": "Allow", "Action": list(UNWRAP_ACTIONS), "Resource": key_arn},
    ]


def data_credentials(env_scope: str) -> dict:
    """Credentials that reach one slot's rows and nothing else, as boto3 keyword arguments."""
    creds = aws.client("sts").assume_role(
        RoleArn=os.environ["DATA_ROLE_ARN"],
        RoleSessionName=f"prawf-{env_scope}"[:64],
        Policy=session_policy(env_scope),
        DurationSeconds=900,
    )["Credentials"]
    return {
        "aws_access_key_id": creds["AccessKeyId"],
        "aws_secret_access_key": creds["SecretAccessKey"],
        "aws_session_token": creds["SessionToken"],
    }


def data_session(env_scope: str):
    """A DynamoDB client whose credentials reach one slot's rows and nothing else."""
    return aws.client("dynamodb", **data_credentials(env_scope))
