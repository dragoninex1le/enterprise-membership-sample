#!/usr/bin/env bash
# PORTH-657 — resolve a Porth release version to the template URL to install from.
#
# Reads s3://$PORTH_RELEASE_BUCKET/porth/<version>/manifest.json (written last by the
# Components "Porth release" workflow, so its presence means the version is released),
# checks it describes the version asked for, and writes `template_url` and
# `porth_install_version` to $GITHUB_OUTPUT (and PORTH_INSTALL_VERSION to $GITHUB_ENV).
#
# PORTH-656: the porth-install this install runs is the one the release was cut
# with (manifest components["porth-install"]), not a pin in this repo. A pin kept
# EMS on porth-install 0.3.0 for the install steps and 0.4.4 for `check` while
# Porth shipped 0.4.11, so every migration and check added since never ran here.
# The manifest's version is exact, so pip cannot backtrack to an older one (the
# reason the pin existed).
#
# PORTH-748 — and EMS's own pins must be the release's. EMS's functions pinned
# porth-common 0.0.28 from 2026-11-22 while Porth shipped 0.0.49, so nothing EMS
# proved in that time ran the porth-common Porth was releasing. So the manifest's
# porth-common must satisfy the pin in lambdas/requirements.txt and
# supplier_portal/requirements.txt, and its porth-install must equal
# deploy/porth/porth-install-version (what the app deploy runs). Where the
# manifest names them, every estyn-settings and estyn-shopify-auth pin in EMS's
# requirements must equal the release's (the versions Porth runs), and
# frontend/package.json must pin the release's @estyn/porth-admin exactly. With
# PIN_LAG=fail (porth-install.yml) a lag stops the install; otherwise it is a
# warning (the workflows that act on the release already installed).
#
# Usage: resolve-porth-release.sh <version>
# Env:   PORTH_RELEASE_BUCKET (default porth-releases-084847995635), AWS_REGION,
#        PIN_LAG (fail | warn, default warn)
set -euo pipefail

VERSION="${1:?usage: resolve-porth-release.sh <version>}"
BUCKET="${PORTH_RELEASE_BUCKET:-porth-releases-084847995635}"
REGION="${AWS_REGION:-us-east-1}"
KEY="porth/${VERSION}/manifest.json"
MANIFEST="$(mktemp)"
trap 'rm -f "$MANIFEST"' EXIT

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::porth_version '$VERSION' is not MAJOR.MINOR.PATCH"
  exit 1
fi

if ! ERR="$(aws s3 cp "s3://${BUCKET}/${KEY}" "$MANIFEST" --region "$REGION" --only-show-errors 2>&1)"; then
  echo "::error::Could not read s3://${BUCKET}/${KEY}: ${ERR}"
  echo "::error::Either Porth ${VERSION} has not been released (no manifest), or this role lacks s3:GetObject on arn:aws:s3:::${BUCKET}/porth/*. Ask the Porth team which."
  exit 1
fi

read -r M_VERSION TEMPLATE_URL IMAGE GIT_SHA PORTH_INSTALL PORTH_COMMON < <(python3 - "$MANIFEST" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
c = m.get("components") or {}
print(m["version"], m["template_url"], m["image"], m["git_sha"],
      c.get("porth-install") or "-", c.get("porth-common") or "-")
PY
)

if [ "$M_VERSION" != "$VERSION" ]; then
  echo "::error::Manifest at ${KEY} says version ${M_VERSION}, not ${VERSION}. Refusing to install."
  exit 1
fi
case "$TEMPLATE_URL" in
  "https://${BUCKET}.s3.${REGION}.amazonaws.com/porth/${VERSION}/template.yaml") ;;
  *) echo "::error::Manifest template_url ${TEMPLATE_URL} is not this release's template. Refusing to install."; exit 1 ;;
esac

if [[ ! "$PORTH_INSTALL" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::Manifest at ${KEY} names no porth-install version (components[\"porth-install\"]). Refusing to guess one."
  exit 1
fi

# EMS's pins against the release (PORTH-748).
root="$(cd "$(dirname "$0")/.." && pwd)"
if ! LAG="$(python3 - "$root" "$PORTH_COMMON" "$PORTH_INSTALL" "$MANIFEST" <<'PY'
import json, operator, pathlib, re, sys

root, common, install = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
components = json.load(open(sys.argv[4])).get("components") or {}
semver = re.compile(r"\d+\.\d+\.\d+")
version = lambda v: tuple(int(p) for p in v.split("."))
ops = {">=": operator.ge, "<=": operator.le, ">": operator.gt, "<": operator.lt,
       "==": operator.eq, "!=": operator.ne}
lag = []
if not semver.fullmatch(common):
    lag.append("the release manifest names no porth-common version")
else:
    for name in ("lambdas/requirements.txt", "supplier_portal/requirements.txt"):
        pins = [line.strip() for line in (root / name).read_text().splitlines()
                if re.match(r"porth-common\s*[<>=!]", line.strip())]
        if len(pins) != 1:
            lag.append(f"{name} pins porth-common {len(pins)} times, not once")
            continue
        clauses = [re.fullmatch(r"\s*(>=|<=|==|!=|>|<)\s*(\d+\.\d+\.\d+)\s*", c)
                   for c in pins[0][len("porth-common"):].split("#")[0].split(",")]
        if not all(clauses):
            lag.append(f"{name}: cannot read the pin {pins[0]!r}")
        elif not all(ops[c[1]](version(common), version(c[2])) for c in clauses):
            lag.append(f"{name} pins {pins[0]!r}, which does not admit the release's "
                       f"porth-common {common}")
pinned = (root / "deploy/porth/porth-install-version").read_text().strip()
if pinned != install:
    lag.append(f"deploy/porth/porth-install-version is {pinned}; the release's "
               f"porth-install is {install}")
# The packages Porth runs beside porth-common: every EMS pin equals the release.
# (No apostrophe in a comment here: bash 3.2 reads it as a quote inside $(...).)
# A release cut before the manifest named one is not checked for it.
for package in ("estyn-settings", "estyn-shopify-auth"):
    want = components.get(package)
    if not want:
        continue
    for req in sorted(root.glob("*/requirements.txt")):
        for line in req.read_text().splitlines():
            line = line.split("#")[0].strip()
            if not re.match(rf"{package}\s*[<>=!~]", line):
                continue
            if line.replace(" ", "") != f"{package}=={want}":
                lag.append(f"{req.relative_to(root)} pins {line!r}; Porth runs "
                           f"{package}=={want}")
admin = components.get("@estyn/porth-admin")
if admin:
    have = (json.load(open(root / "frontend/package.json")).get("dependencies") or {}
            ).get("@estyn/porth-admin")
    if have != admin:
        lag.append(f"frontend/package.json pins @estyn/porth-admin {have!r}; the "
                   f"release pins {admin}, exactly")
print("\n".join(lag))
sys.exit(1 if lag else 0)
PY
)"; then
  level=warning
  [ "${PIN_LAG:-warn}" = "fail" ] && level=error
  while IFS= read -r line; do
    [ -n "$line" ] && echo "::${level}::${line}"
  done <<< "$LAG"
  echo "::${level}::EMS must move to the release's versions in the same work that installs it"
  echo "::${level}::(requirements, frontend/package.json, deploy/porth/porth-install-version),"
  echo "::${level}::deployed to porth-dau and proven there. Nothing proved before that ran this release."
  [ "$level" = "error" ] && exit 1
else
  echo "✅ EMS's pins admit porth-common ${PORTH_COMMON}, name porth-install ${PORTH_INSTALL}, and match the release's other packages"
fi

echo "✅ Porth ${VERSION}: ${TEMPLATE_URL}"
echo "   porth-install ${PORTH_INSTALL} (from the release manifest)"
echo "   porth-common ${PORTH_COMMON} (from the release manifest)"
echo "   image ${IMAGE}, Components commit ${GIT_SHA}"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "template_url=${TEMPLATE_URL}" >> "$GITHUB_OUTPUT"
  echo "porth_install_version=${PORTH_INSTALL}" >> "$GITHUB_OUTPUT"
fi
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "PORTH_INSTALL_VERSION=${PORTH_INSTALL}" >> "$GITHUB_ENV"
fi
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "- **Porth release:** ${VERSION} (\`${TEMPLATE_URL}\`)"
    echo "- **Image:** \`${IMAGE}\`"
    echo "- **porth-install:** ${PORTH_INSTALL} (from the release manifest)"
    echo "- **porth-common:** ${PORTH_COMMON} (from the release manifest)"
    echo "- **Components commit:** \`${GIT_SHA}\`"
  } >> "$GITHUB_STEP_SUMMARY"
fi
