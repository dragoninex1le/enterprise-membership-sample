"""The Shopify app's place in EMS: its roles, its address, its access and its own file.

Each check is a way it could deploy and quietly not work, or let someone in it should not:

* a role offered that a tenant doesn't have -> a person is tied to it and gets nothing;
* the page served from a path the mapping doesn't have -> its script and calls are 404s;
* the page and Porth's sign-in on two different apps -> nobody can read what was saved;
* the page allowed to call Shopify itself -> anyone who can open it gives themselves a role;
* the function able to read the whole settings table -> it can open every tenant's secret.
"""

from __future__ import annotations

import importlib.util
import json
import pathlib
import re
import tomllib

import pytest
import yaml
from conftest import HOST, SLOT

ROOT = pathlib.Path(__file__).resolve().parents[2]
PAGE = ROOT / "shopify_app" / "shopify_app" / "page"
APP_FILES = sorted((ROOT / "shopify_app").glob("shopify.app.*.toml"))
KEY = "shopify-app"


@pytest.fixture(scope="module")
def template() -> dict:
    class Loader(yaml.SafeLoader):
        pass

    def intrinsic(loader, tag, node):
        if isinstance(node, yaml.ScalarNode):
            return {tag: loader.construct_scalar(node)}
        if isinstance(node, yaml.SequenceNode):
            return {tag: loader.construct_sequence(node, deep=True)}
        return {tag: loader.construct_mapping(node, deep=True)}

    Loader.add_multi_constructor("!", intrinsic)
    return yaml.load((ROOT / "template.yml").read_text(), Loader=Loader)


@pytest.fixture(scope="module")
def ours(template) -> dict:
    return {name: r for name, r in template["Resources"].items() if "ShopifyApp" in name}


# --- the roles ------------------------------------------------------------------------


def test_no_role_is_offered_that_only_a_tenants_admin_makes():
    """EMS lists its other roles in roles.json, and nothing deploys them. On 2026-12-13 the
    page offered ``controller``, the tenant had none, and its holder could open nothing."""
    from shopify_app.ems_roles import OFFERED

    assert set(OFFERED) == {"tenant-admin"}


# --- its address ----------------------------------------------------------------------


def test_the_page_is_served_where_it_and_shopify_look_for_it(ours):
    mapping = ours["TenantApiShopifyAppMapping"]["Properties"]
    assert mapping["DomainName"] == {"Ref": "TenantApiDomain"} and mapping["ApiMappingKey"] == KEY
    for page in ("index.html", "elsewhere.html"):
        assert f'<base href="/{KEY}/">' in (PAGE / page).read_text()
    host = ours["ShopifyAppFunction"]["Properties"]["Environment"]["Variables"]["SHOPIFY_APP_HOST"]
    assert host == {"Sub": "shopify.api.${CloudFrontApexAlias}"}
    assert HOST == f"shopify.api.{SLOT}.ems.estynsoftware.cloud"


def test_api_gateway_hands_it_the_path_without_the_key(installed, store):
    """As it does for the supplier portal (supplier_portal/mapping_key.py, found live)."""
    import asyncio

    from shopify_app import lambda_entry

    asyncio.set_event_loop(asyncio.new_event_loop())
    for raw_path in ("/", ""):
        answer = lambda_entry.handler({
            "version": "2.0", "routeKey": "$default", "rawPath": raw_path,
            "rawQueryString": "shop=ems-test.myshopify.com", "headers": {"host": HOST},
            "requestContext": {"http": {"method": "GET", "path": raw_path, "protocol": "HTTP/1.1",
                                        "sourceIp": "203.0.113.9", "userAgent": "t"},
                               "domainName": HOST, "stage": "$default", "requestId": "r"},
            "isBase64Encoded": False}, None)
        assert answer["statusCode"] == 200 and "Users and roles" in answer["body"]


def test_every_call_reaches_the_function_which_checks_it(ours):
    route = ours["ShopifyAppRoute"]["Properties"]
    assert (route["RouteKey"], route["AuthorizationType"]) == ("$default", "NONE")
    # A mapping_key stage variable would put the prefix in Porth's policy index, which
    # covers what Porth's authorizers see. They never see this.
    assert "StageVariables" not in ours["ShopifyAppStage"]["Properties"]


# --- without an app -------------------------------------------------------------------


def test_an_environment_without_an_app_deploys_none_of_it(template, ours):
    assert {r["Condition"] for r in ours.values()} == {"HasShopifyApp"} and len(ours) == 8
    assert template["Parameters"]["ShopifyAppClientId"]["Default"] == ""
    assert {"Not": [{"Equals": [{"Ref": "ShopifyAppClientId"}, ""]}]} in template["Conditions"]["HasShopifyApp"]["And"]


# --- its access -----------------------------------------------------------------------


def test_it_reads_shopifys_settings_and_no_other_components(ours):
    role = ours["ShopifyAppRole"]["Properties"]
    assert role["ManagedPolicyArns"] == ["arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"]
    [policy] = role["Policies"]
    by_action = {}
    for s in policy["PolicyDocument"]["Statement"]:
        for action in [s["Action"]] if isinstance(s["Action"], str) else s["Action"]:
            by_action[action] = s
    assert set(by_action) == {"dynamodb:Query", "dynamodb:GetItem", "dynamodb:BatchGetItem",
                              "secretsmanager:GetSecretValue"}
    query, rows = by_action["dynamodb:Query"], by_action["dynamodb:BatchGetItem"]
    assert query["Resource"]["Sub"].endswith("table/${EstynSettingsTable}/index/by-component")
    assert query["Condition"]["ForAllValues:StringEquals"] == {"dynamodb:LeadingKeys": ["estyn-shopify-auth"]}
    assert rows["Condition"]["ForAllValues:StringLike"] == {"dynamodb:LeadingKeys": ["@table", "@meta#*"]}
    for s in (query, rows):  # ForAllValues alone also passes a request with no key
        assert s["Condition"]["Null"] == {"dynamodb:LeadingKeys": "false"}


# --- the app's own file ---------------------------------------------------------------


@pytest.mark.parametrize("path", APP_FILES, ids=lambda p: p.name)
def test_shopifys_file_is_this_page_and_this_sign_in(path):
    slot, app = path.name.split(".")[2], tomllib.loads(path.read_text())
    assert app["application_url"] == f"https://shopify.api.{slot}.ems.estynsoftware.cloud/{KEY}/"
    assert app["embedded"] is True
    assert app["access"]["admin"] == {"embedded_app_direct_api_access": False}
    assert app["auth"]["redirect_urls"] == [
        f"https://shopify.api.{slot}.ems.estynsoftware.cloud/porth/auth/callback"]


# Every section Shopify's CLI was checked to accept (5.2.7). It refuses the whole release on
# one it doesn't know ("Unsupported section(s) in app configuration"), and the deploy then
# fails after everything else went out. A new one is checked against the CLI before it is
# added here.
CLI_SECTIONS = {"client_id", "name", "application_url", "embedded", "auth", "access_scopes",
                "access", "webhooks", "app_proxy"}


@pytest.mark.parametrize("path", APP_FILES, ids=lambda p: p.name)
def test_shopifys_file_has_only_sections_its_cli_accepts(path):
    assert set(tomllib.loads(path.read_text())) <= CLI_SECTIONS


DEPLOY = ROOT / ".github" / "workflows" / "deploy-sample-app.yml"


def test_the_deploy_releases_the_app_and_never_removes_from_it():
    """PORTH-748: the deploy sends Shopify this environment's file and extensions. It may add
    and change; it never removes, because removing an extension or a setting also removes the
    store data tied to it. That stays a hand step."""
    steps = yaml.safe_load(DEPLOY.read_text())["jobs"]["deploy"]["steps"]
    release = next(s for s in steps if s.get("name", "").startswith("Release the Shopify app"))
    assert release["working-directory"] == "shopify_app"
    assert '--config "$ENVIRONMENT_SLOT"' in release["run"]
    assert "--allow-updates" in release["run"]
    assert "--allow-deletes" not in DEPLOY.read_text()
    assert steps.index(release) == len(steps) - 1


STOREFRONT_TEST = ROOT / "shopify_app" / "extensions" / "porth-storefront-test"


@pytest.mark.parametrize("path", APP_FILES, ids=lambda p: p.name)
def test_the_storefront_test_reaches_porth_through_this_apps_proxy(path):
    """PORTH-748: Shopify signs with THIS app's secret, so Porth's address names this app;
    the panel calls the proxy where the app says it is; and the store must grant the app a
    proxy at all."""
    slot, app = path.name.split(".")[2], tomllib.loads(path.read_text())
    proxy = app["app_proxy"]
    assert proxy["url"] == f"https://shopify.api.{slot}.ems.estynsoftware.cloud/porth/storefront/{app['client_id']}"
    assert "write_app_proxy" in app["access_scopes"]["scopes"].split(",")
    block = (STOREFRONT_TEST / "blocks" / "porth-storefront-test.liquid").read_text()
    assert f'data-proxy="/{proxy["prefix"]}/{proxy["subpath"]}"' in block
    schema = json.loads(block.split("{% schema %}")[1].split("{% endschema %}")[0])
    assert schema["target"] == "body"
    assert len(schema["name"]) < 25
    assert (STOREFRONT_TEST / "assets" / schema["javascript"]).is_file()


def _client_id(root: pathlib.Path, slot: str) -> str:
    at = ROOT / "scripts" / "shopify_app_client_id.py"
    spec = importlib.util.spec_from_file_location("shopify_app_client_id", at)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.client_id(slot, root)


def test_this_repositorys_apps_are_ones_porth_is_given():
    for path in APP_FILES:
        _client_id(ROOT, path.name.split(".")[2])


@pytest.mark.parametrize("app, apps, answer", [
    (None, None, ""), ("", None, ""), ("abc", {"porth-dau": {"abc": {}}}, "abc"),
    ("abc", None, SystemExit), ("abc", {}, SystemExit), ("abc", {"porth-sample": {"abc": {}}}, SystemExit),
])
def test_the_deploy_uses_an_app_only_when_porth_is_given_it_too(tmp_path, app, apps, answer):
    (tmp_path / "shopify_app").mkdir()
    (tmp_path / "deploy" / "porth").mkdir(parents=True)
    if app is not None:
        (tmp_path / "shopify_app" / "shopify.app.porth-dau.toml").write_text(f'client_id = "{app}"\n')
    if apps is not None:
        (tmp_path / "deploy" / "porth" / "shopify-auth.json").write_text(json.dumps(apps))
    if answer is SystemExit:
        with pytest.raises(SystemExit, match="shopify-auth.json"):
            _client_id(tmp_path, "porth-dau")
    else:
        assert _client_id(tmp_path, "porth-dau") == answer


def test_the_page_puts_nothing_in_as_markup_and_leaves_shopify_to_the_function():
    script = (PAGE / "app.js").read_text()
    for never in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "shopify:admin"):
        assert never not in script
    assert script.count("fetch(") == 1 and set(re.findall(r'"(api/[^"]*)"', script)) == {"api/roles", "api/me"}
