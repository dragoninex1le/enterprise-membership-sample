#!/usr/bin/env bash
# PORTH-696. The origin (scheme + host) of $SUPPLIERLINK_SIM_URL, set by sim-url.sh, for the
# EMS UI's CSP connect-src. Prints nothing when the simulator is not on the slot.
set -euo pipefail
url="${SUPPLIERLINK_SIM_URL:-}"
[ -z "$url" ] && exit 0
printf '%s' "$url" | sed -E 's#^(https://[^/]+).*$#\1#'
