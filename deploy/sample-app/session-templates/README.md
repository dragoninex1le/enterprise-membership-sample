# EMS's own session-policy templates

A service's Director narrows its data access per request: it assumes the service's
data identity (`PORTH_SERVICE_DATA_IDENTITY`) with an inline session policy rendered
from a template (`PORTH_SERVICE_DATA_SCOPE` names it). Since porth-common 0.0.48 the
template is a settings item, `session_templates.{name}`, in EMS's settings table.
Until then it was a Parameter Store parameter in EMS's stack
(`/porth/{branch}/auth-session-policy/{name}`).

`deploy-sample-app.yml` writes every file here before the stack update:

```
porth-install session-templates apply --dir deploy/sample-app/session-templates \
  --component ems-session-templates-{slot} --settings-table ems-settings \
  --set SLOT={slot} --set SAMPLE_APP_TABLE_ARN=... --set FFUG_TABLE_ARN=...
```

- **One component per slot.** `apply` writes a component whole and removes what it
  does not name, and both slots share the table, so each slot has its own.
- **The file's name is the template's name**, with `{{SLOT}}` filled. The function's
  `PORTH_SERVICE_DATA_SCOPE` in `template.yml` must be the same name;
  `lambdas/ffug/tests/test_session_templates.py` keeps them in step.
- **`$env` and `$tenant` are not placeholders of this command.** porth-common fills
  them per request from the verified envelope. `{{...}}` is filled at deploy.

| File | Narrows | For |
|---|---|---|
| `ffug-tenant-scoped-{{SLOT}}.json` | ffug's table (`ems-ffug-{slot}`) | ffug and its worker (PORTH-600) |
| `sample-app-tenant-scoped-{{SLOT}}.json` | the sample app's table (`ems-sample-app-{slot}`) | the callback ingress, a caller on the internal plane (PORTH-621) |

## Why ffug has its own rule (PORTH-600)

ffug once narrowed with Porth's `tenant-scoped-default`. That rule says `Resource "*"`
on purpose, because Porth intersects it with its own tenant role, so borrowed here the
only fence between ffug and Porth's tables was `FfugTenantRole`. And a release of Porth
changed ffug's narrowing in a repository whose tests did not run. ffug's rule names
ffug's table: the session policy pins the tenant (and the table), the role pins the
table (and any tenant), and neither alone is the whole rule. The sample app's is the
same rule on its own table.

## Both key shapes, and no Scan

- `ENV#$env#TENANT#$tenant` **and** `ENV#$env#TENANT#$tenant#*`. The projection row's
  key has no trailing separator, so the `#*` pattern alone cannot read it, and that
  fails like an unprovisioned tenant (PORTH-593). Never collapse them to
  `ENV#$env#TENANT#$tenant*`: a prefix match lets `acme` reach `acme-staging`.
- No `dynamodb:Scan`, here or in the roles. A Scan names no key, so
  `dynamodb:LeadingKeys` is absent and `ForAllValues` passes vacuously: every tenant's
  rows.
