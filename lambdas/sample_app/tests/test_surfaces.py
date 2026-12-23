"""EMS's surfaces: its ways in, and what each is for (PORTH-698, Porth >= 0.4.43).

deploy/sample-app/permissions.json puts each permission on the surfaces it can be used
from. A permission missing from the surface its routes are reached through is a 403 for
everyone, whatever their roles, so the surfaces are held here to what the app serves:
the web's routes, the MCP tools and the supplier portal.

The admin area's name is written down again in the admin page's form. Drifting apart would
mean nobody can sign in.
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import re
from types import SimpleNamespace

import pytest

from sample_app.accounts_mcp.tools import PERMISSION

ROOT = pathlib.Path(__file__).resolve().parents[3]
DECLARED = json.loads((ROOT / "deploy" / "sample-app" / "permissions.json").read_text())
SURFACES = {s["key"]: s for s in DECLARED["surfaces"]}
KEYS = {p["key"] for p in DECLARED["permissions"]}
SUPPLIER_ROUTES = ROOT / "lambdas" / "sample_app" / "routers" / "suppliers.py"
STOREFRONT_ROUTES = ROOT / "lambdas" / "sample_app" / "routers" / "storefront.py"


def _on(surface: str) -> set[str]:
    return set(SURFACES[surface]["permissions"])


# ── What is on each ──────────────────────────────────────────────────────────


def test_every_permission_is_on_a_surface_and_every_surface_names_declared_ones():
    on_one = set().union(*(_on(key) for key in SURFACES))
    assert on_one == KEYS


def test_the_tools_surface_is_what_the_tools_need():
    assert _on("mcp") == {p for p in PERMISSION.values() if p}


def test_the_supplier_surface_is_what_the_supplier_routes_need():
    needed = set(re.findall(r'require_permission\("([^"]+)"\)', SUPPLIER_ROUTES.read_text()))
    assert _on("supplier") == needed
    roles = json.loads((ROOT / "deploy" / "sample-app" / "roles.json").read_text())["roles"]
    assert _on("supplier") == set(roles["supplier"])


def test_the_online_surface_is_what_the_storefront_routes_need():
    """PORTH-748: an anonymous storefront visitor, through Porth's storefront tokens."""
    needed = set(re.findall(r'require_permission\("([^"]+)"\)', STOREFRONT_ROUTES.read_text()))
    assert _on("online") == needed == {"storefront.read"}


def test_the_web_admin_has_everything_but_the_suppliers_and_the_storefronts_own():
    assert _on("admin") == KEYS - _on("supplier") - _on("online")


@pytest.mark.parametrize("surface, connector", [("supplier", "supplierlink"),
                                                ("online", "shopify-storefront")])
def test_each_connector_surface_takes_one_connector_ems_enables(surface, connector):
    files = (ROOT / "deploy" / "porth" / "delegated").glob("*.json")
    enabled = {c for f in files for c in json.loads(f.read_text()).get("connectors", {})}
    assert [h["connector"] for h in SURFACES[surface]["hatches"]] == [connector]
    assert connector in enabled
    held = [s for s in SURFACES.values()
            if any(h.get("connector") == connector for h in s["hatches"])]
    assert len(held) == 1, "a connector lands on one surface"


# ── One name for the admin area ──────────────────────────────────────────────


def test_the_admin_area_is_named_alike_everywhere():
    admin = [s["key"] for s in DECLARED["surfaces"] if s.get("admin_area")]
    assert admin == ["admin"]
    name = f"{DECLARED['namespace']}:{admin[0]}"
    form = (ROOT / "frontend" / "src" / "components" / "IdpFields.tsx").read_text()
    assert f"WEB_ADMIN_SURFACE = '{name}'" in form


def test_the_form_offers_only_providers_the_web_admin_takes():
    form = (ROOT / "frontend" / "src" / "components" / "IdpFields.tsx").read_text()
    offered = set(re.findall(r"\{ id: '([a-z0-9]+)', label:", form))
    takes = {h["protocol"] for h in SURFACES["admin"]["hatches"]}
    assert offered and offered <= takes


# ── What platform operators sign in through (scripts/platform_sign_in.py) ─────


def _platform_sign_in():
    spec = importlib.util.spec_from_file_location(
        "platform_sign_in", ROOT / "scripts" / "platform_sign_in.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


AUTH = {"issuer": "https://ems.eu.auth0.com/", "jwks_uri": "https://ems.eu.auth0.com/jwks",
        "interactive_client_id": "app1", "audience": "https://porth.ems.example/", "protocol": "auth0",
        "root_url": "not a provider's"}


def test_the_platforms_provider_is_what_the_settings_say_on_the_web_admin():
    platform = _platform_sign_in().declaration(AUTH, "sample-app:admin")["platform"]
    assert platform["idps"] == [{
        "idp_id": "auth0", "display_name": "Platform sign-in", "primary": True,
        "config": {"issuer": AUTH["issuer"], "jwks_uri": AUTH["jwks_uri"], "client_id": "app1",
                   "audience": AUTH["audience"], "protocol": "auth0", "surface": "sample-app:admin"}}]
    # The login Action's claim, named after the audience.
    assert [f["source"] for f in platform["claim_mapping"]["fields"]] == ["https://porth.ems.example/roles"]


def test_a_provider_the_platform_has_keeps_its_id_and_name():
    current = SimpleNamespace(idp_id="main", display_name="Estyn", description="Staff")
    [idp] = _platform_sign_in().declaration(AUTH, "sample-app:admin", current=current)["platform"]["idps"]
    assert (idp["idp_id"], idp["display_name"], idp["description"]) == ("main", "Estyn", "Staff")


def test_settings_with_no_provider_are_refused_by_name():
    with pytest.raises(ValueError, match="auth.jwks_uri, auth.interactive_client_id"):
        _platform_sign_in().declaration({"issuer": "https://ems.eu.auth0.com/"}, "sample-app:admin")


# ── The pipelines ────────────────────────────────────────────────────────────


def test_the_install_readies_the_surfaces_before_porth_and_after_the_bootstrap():
    install = (ROOT / ".github" / "workflows" / "porth-install.yml").read_text()
    assert install.index("scripts/porth-surfaces.sh") < install.index("scripts/porth-deploy.sh\n")
    reconcile = (ROOT / ".github" / "workflows" / "porth-reconcile.yml").read_text()
    # What the platform signs in through is saved on a surface, so after them.
    assert (reconcile.index("run: scripts/porth-surfaces.sh")
            < reconcile.index("run: scripts/porth-platform-sign-in.sh"))


def test_providers_are_copied_before_anything_writes_one_and_finished_right_after_porth():
    install = (ROOT / ".github" / "workflows" / "porth-install.yml").read_text()
    steps = ["scripts/porth-idps.sh copy", "scripts/porth-surfaces.sh", "scripts/porth-deploy.sh\n",
             "scripts/porth-idps.sh finish", "scripts/porth-keys-changed.sh"]
    found = [install.index(f"run: {step}") for step in steps]
    assert found == sorted(found)


def test_a_reset_empties_the_providers_table_too():
    reset = (ROOT / ".github" / "workflows" / "reset-env.yml").read_text()
    assert '"tenant-idps"' in reset


def test_the_app_registers_with_a_porth_install_that_takes_surfaces():
    # Every porth-install step in the app deploy runs this one version, which
    # porth-install.yml checks against the release it installs.
    pin = (ROOT / "deploy" / "porth" / "porth-install-version").read_text().strip()
    assert tuple(map(int, pin.split("."))) >= (0, 4, 33)
    deploy = (ROOT / ".github" / "workflows" / "deploy-sample-app.yml").read_text()
    assert not re.search(r"PORTH_INSTALL(_INFRA)?_VERSION: '", deploy), (
        "a step pins its own porth-install again, apart from the installed release's")
