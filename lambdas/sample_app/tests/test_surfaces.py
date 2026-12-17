"""EMS's surfaces: its ways in, and what each is for (PORTH-698, Porth >= 0.4.43).

deploy/sample-app/permissions.json puts each permission on the surfaces it can be used
from. A permission missing from the surface its routes are reached through is a 403 for
everyone, whatever their roles, so the surfaces are held here to what the app serves:
the web's routes, the MCP tools and the supplier portal.

The admin area's name is written down again in the platform bootstrap and in the admin
page's form. Drifting apart would mean nobody can sign in.
"""
from __future__ import annotations

import ast
import importlib.util
import json
import pathlib
import re
import subprocess
import sys
from dataclasses import dataclass, field, replace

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
    bootstrap = (ROOT / ".github" / "workflows" / "porth-bootstrap.yml").read_text()
    assert f'"surface": "{name}"' in bootstrap
    form = (ROOT / "frontend" / "src" / "components" / "IdpFields.tsx").read_text()
    assert f"WEB_ADMIN_SURFACE = '{name}'" in form


def test_the_form_offers_only_providers_the_web_admin_takes():
    form = (ROOT / "frontend" / "src" / "components" / "IdpFields.tsx").read_text()
    offered = set(re.findall(r"\{ id: '([a-z0-9]+)', label:", form))
    takes = {h["protocol"] for h in SURFACES["admin"]["hatches"]}
    assert offered and offered <= takes


# ── scripts/sign_ins_on_surface.py ───────────────────────────────────────────


def _script():
    spec = importlib.util.spec_from_file_location(
        "sign_ins_on_surface", ROOT / "scripts" / "sign_ins_on_surface.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Refused(Exception):
    pass


@dataclass
class _Row:
    """As much of Porth's models as the script uses."""

    config: "_Row | None" = None
    idp_id: str = ""
    tenant_id: str = ""
    surface: str | None = None

    def model_copy(self, *, update):
        return replace(self, **update)


@dataclass
class _Repo:
    rows: dict[str, list[_Row]]
    refuses: set[str] = field(default_factory=set)
    put_: list[tuple[str, str, str]] = field(default_factory=list)
    checked: int = 0

    def written(self, tenant_id):
        return self.rows[tenant_id]

    def check(self, idp):
        self.checked += 1
        if idp.idp_id in self.refuses:
            raise Refused("the surface does not accept it")

    def put(self, idp, *, actor, enforce_unique):
        self.check(idp)
        self.put_.append((idp.tenant_id, idp.idp_id, idp.config.surface))


def _idp(tenant: str, idp_id: str, surface: str | None = None) -> _Row:
    return _Row(config=_Row(surface=surface), idp_id=idp_id, tenant_id=tenant)


def _run(repo: _Repo, **kw) -> tuple[int, list[str]]:
    said: list[str] = []
    blocked = _script().put_on_surface(
        list(repo.rows), repo, "sample-app:admin", platform="platform", refused=Refused,
        say=said.append, **kw)
    return blocked, said


def test_a_sign_in_with_no_surface_goes_on_it_and_one_that_has_one_stays():
    repo = _Repo({"platform": [_idp("platform", "auth0")],
                  "acme": [_idp("acme", "auth0", "sample-app:mcp"), _idp("acme", "shopify")],
                  "new": []})
    assert _run(repo)[0] == 0
    assert repo.put_ == [("acme", "shopify", "sample-app:admin"),
                         ("platform", "auth0", "sample-app:admin")]


def test_a_dry_run_asks_and_writes_nothing():
    repo = _Repo({"acme": [_idp("acme", "auth0")]})
    _, said = _run(repo, dry_run=True)
    assert repo.checked == 1 and repo.put_ == []
    assert any("would go on sample-app:admin" in line for line in said)


@pytest.mark.parametrize("tenant,stops", [("acme", 0), ("platform", 1)])
def test_a_refused_sign_in_is_reported_and_only_the_platforms_stops_the_run(tenant, stops):
    repo = _Repo({tenant: [_idp(tenant, "google"), _idp(tenant, "keycloak")]}, refuses={"google"})
    blocked, said = _run(repo)
    assert blocked == stops
    assert [p[1] for p in repo.put_] == ["keycloak"], "the others still go on it"
    assert any(line.startswith("::warning::") and "google" in line for line in said)


def test_the_scripts_porth_imports_load_in_a_process_of_their_own():
    """Porth's event publisher and its repositories import each other, and only load
    repositories first. The other way round stopped the first install of 0.4.43, and a
    test that has already loaded them can't tell."""
    tree = ast.parse((ROOT / "scripts" / "sign_ins_on_surface.py").read_text())
    nodes = [node for node in ast.walk(tree)
             if isinstance(node, ast.ImportFrom) and node.module.startswith("porth_common")]
    nodes.sort(key=lambda node: node.lineno)
    modules = [node.module.removeprefix("porth_common.providers.aws.") for node in nodes]
    assert modules.index("repositories.tenant_idp_repo") < modules.index("events.publisher")

    # And for real, where the installed porth-common has what the script asks for.
    if not importlib.util.find_spec("porth_common.surfaces"):
        pytest.skip("this porth-common has no surfaces")
    ran = subprocess.run([sys.executable, "-c", "\n".join(map(ast.unparse, nodes))], capture_output=True, text=True)
    assert ran.returncode == 0, ran.stderr


# ── The pipelines ────────────────────────────────────────────────────────────


def test_the_install_readies_the_surfaces_before_porth_and_after_the_bootstrap():
    install = (ROOT / ".github" / "workflows" / "porth-install.yml").read_text()
    assert install.index("scripts/porth-surfaces.sh") < install.index("scripts/porth-deploy.sh\n")
    reconcile = (ROOT / ".github" / "workflows" / "porth-reconcile.yml").read_text()
    assert "run: scripts/porth-surfaces.sh" in reconcile


def test_the_app_registers_with_a_porth_install_that_takes_surfaces():
    # Every porth-install step in the app deploy runs this one version, which
    # porth-install.yml checks against the release it installs.
    pin = (ROOT / "deploy" / "porth" / "porth-install-version").read_text().strip()
    assert tuple(map(int, pin.split("."))) >= (0, 4, 33)
    deploy = (ROOT / ".github" / "workflows" / "deploy-sample-app.yml").read_text()
    assert not re.search(r"PORTH_INSTALL(_INFRA)?_VERSION: '", deploy), (
        "a step pins its own porth-install again, apart from the installed release's")
