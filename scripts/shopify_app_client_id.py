#!/usr/bin/env python3
"""The client id of an environment's Shopify app, for deploy-sample-app.yml (PORTH-698).

    python3 scripts/shopify_app_client_id.py <slot>

Prints the client_id in shopify_app/shopify.app.<slot>.toml, or nothing when the
environment has no app yet: template.yml then deploys none of it.

Refuses (exit 1) an app deploy/porth/shopify-auth.json does not list for the environment.
Porth's install writes the app's settings from that file, so the page would find none, and
Porth could sign nobody in with what it saved.
"""

from __future__ import annotations

import json
import pathlib
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parents[1]


def client_id(slot: str, root: pathlib.Path = ROOT) -> str:
    app = root / "shopify_app" / f"shopify.app.{slot}.toml"
    named = tomllib.loads(app.read_text())["client_id"].strip() if app.exists() else ""
    if not named:
        return ""
    apps = root / "deploy" / "porth" / "shopify-auth.json"
    if named not in (json.loads(apps.read_text()).get(slot) or {} if apps.exists() else {}):
        raise SystemExit(f"{app.name} names the app {named}, which deploy/porth/shopify-auth.json "
                         f"does not list for {slot}. Add it there, and run porth-install.yml.")
    return named


if __name__ == "__main__":
    print(client_id(sys.argv[1]))
