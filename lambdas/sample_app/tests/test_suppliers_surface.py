"""The supplier portal's place in the template.

Each check is a way the portal could deploy and quietly not work:

* the session route behind an authorizer -> a supplier, who has no Porth token yet,
  can never get one;
* /suppliers/* without the bearer authorizer -> Porth never resolves the session and
  the app sees no Director;
* the portal's role not named -> Porth's Terraform cannot list it, and every session
  is refused at Porth's key policy;
* anyone else able to write buyer links -> a tenant context read back from them could
  have been put there by something other than the linking admin;
* the portal able to read SupplierLink's PRIVATE key -> EMS could forge assertions;
* no /suppliers session binding -> the routes run under Porth's role, not the app's.
"""
from __future__ import annotations

import json
import pathlib

import pytest

from sample_app.tests.test_bearer_surface import _template

ROOT = pathlib.Path(__file__).resolve().parents[3]


@pytest.fixture(scope="module")
def res() -> dict:
    return _template()["Resources"]


def _route(res, key):
    for r in res.values():
        p = r.get("Properties", {})
        if r["Type"] == "AWS::ApiGatewayV2::Route" and p["ApiId"] == {"Ref": "SampleAppSuppliersApi"} and p["RouteKey"] == key:
            return p
    raise KeyError(key)


def _target(res, route) -> dict:
    name = route["Target"]["Sub"].removeprefix("integrations/${").removesuffix("}")
    return res[name]["Properties"]["IntegrationUri"]


def test_the_session_route_is_open_and_served_by_the_portal(res):
    route = _route(res, "POST /session")
    assert route["AuthorizationType"] == "NONE"
    assert _target(res, route) == {"GetAtt": "SupplierPortalFunction.Arn"}


def test_supplier_routes_are_the_apps_behind_porths_bearer_authorizer(res):
    route = _route(res, "ANY /{proxy+}")
    assert (route["AuthorizationType"], route["AuthorizerId"]) == ("CUSTOM", {"Ref": "SampleAppSuppliersAuthorizer"})
    assert _target(res, route) == {"GetAtt": "SampleAppFunction.Arn"}
    auth = res["SampleAppSuppliersAuthorizer"]["Properties"]
    assert "PorthBearerAuthorizerFunctionArn" in auth["AuthorizerUri"]["Sub"]
    assert (auth["IdentitySource"], auth["AuthorizerResultTtlInSeconds"]) == (["$request.header.Authorization"], 0)


def test_suppliers_is_mapped_on_both_api_domains(res):
    mapped = {(r["Properties"]["DomainName"]["Ref"], r["Properties"]["ApiMappingKey"])
              for r in res.values() if r["Type"] == "AWS::ApiGatewayV2::ApiMapping"
              and r["Properties"]["ApiId"] == {"Ref": "SampleAppSuppliersApi"}}
    assert mapped == {("TenantApiDomain", "suppliers"), ("PlatformApiDomain", "suppliers")}


def test_the_portal_role_is_named_and_holds_its_half_of_the_mint_grant(res):
    role = res["SupplierPortalRole"]["Properties"]
    assert role["RoleName"] == {"Sub": "ems-supplier-portal-${EnvironmentSlot}"}
    statements = role["Policies"][0]["PolicyDocument"]["Statement"]
    by_sid = {s["Sid"]: s for s in statements if "Sid" in s}
    # One exact key, never a pattern over this account's: the key may be held in another
    # account, which no local alias or key/* matches.
    [(condition, sign, otherwise)] = [s["If"] for s in statements if "If" in s]
    assert condition == "HasDelegatedMintRequestKey" and otherwise == {"Ref": "AWS::NoValue"}
    assert sign["Sid"] == "SignMintRequests"
    assert sign["Resource"] == {"Ref": "DelegatedMintRequestKeyArn"}
    assert by_sid["CallPorthMint"]["Resource"]["Sub"].endswith("function:porth-${PorthBranch}-delegated-mint")
    # The mint's document (services.porth-delegated-mint) is read from EMS's settings
    # table since porth-common 0.0.48, not /porth/{branch}/services/*.
    read = by_sid["ReadSettings"]
    assert sorted(read["Action"]) == ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:Query"]
    assert all("${EstynSettingsTable}" in r["Sub"] for r in read["Resource"])
    assert "PorthServiceDocuments" not in by_sid


def test_the_deploy_passes_the_mint_key_porth_publishes():
    """The role names the key by ARN, so a deploy that does not pass it signs nobody in.
    Porth names it in its settings (porth-infra; Parameter Store until Porth 0.4.50)."""
    deploy = (ROOT / ".github/workflows/deploy-sample-app.yml").read_text()
    assert "--item infra.delegated_mint_request_key_arn" in deploy
    assert 'MINT_REQUEST_KEY_ARN="${PORTH_INFRA_MINT_KEY_ARN:-}"' in deploy
    assert 'DelegatedMintRequestKeyArn=${MINT_REQUEST_KEY_ARN}' in deploy


def _statements(res):
    for name, r in res.items():
        for policy in r.get("Properties", {}).get("Policies", []) or []:
            for stmt in policy.get("PolicyDocument", {}).get("Statement", []):
                actions = stmt.get("Action", [])
                yield name, ([actions] if isinstance(actions, str) else actions), json.dumps(stmt.get("Resource", ""))


def test_only_the_portal_writes_buyer_links(res):
    writers = {name for name, actions, resource in _statements(res)
               if "SupplierLinksTable" in resource and "dynamodb:PutItem" in actions}
    assert writers == {"SupplierPortalRole"}


def test_the_portal_can_read_the_public_key_but_not_the_private_one(res):
    """Both are in EMS's settings table (component ems-supplierlink); the private key is
    sealed, and only the table's key secret opens it, which the portal never holds."""
    portal = [(actions, resource) for name, actions, resource in _statements(res)
              if name == "SupplierPortalRole"]
    assert any("EstynSettingsTable" in r and "dynamodb:Query" in a for a, r in portal)
    assert not any("secretsmanager:GetSecretValue" in a for a, _ in portal)


def test_nothing_reads_supplierlinks_keys_from_parameter_store(res):
    assert not any("supplierlink" in resource and any(a.startswith("ssm:") for a in actions)
                   for _, actions, resource in _statements(res))


def test_the_proof_has_the_simulator_sign_rather_than_hold_its_key(res):
    proof = [(actions, resource) for name, actions, resource in _statements(res)
             if name == "PorthUatRunnerRole"]
    assert any("ems-supplierlink-sim-" in r and "lambda:InvokeFunction" in a for a, r in proof)
    assert not any("secretsmanager:GetSecretValue" in a for a, _ in proof)


def test_the_simulators_role_keeps_its_description():
    """EMS's deploy role (sample-app-deploy-role) may not change a role's description,
    and CloudFormation calls iam:UpdateRoleDescription for any change to it, on the
    update and again on its rollback. Changing it wedged the porth-dau simulator stack
    in UPDATE_ROLLBACK_FAILED on 2026-12-19."""
    text = (ROOT / "supplierlink_sim" / "template.yml").read_text()
    assert ("Description: SupplierLink simulator - reads the slot's SupplierLink "
            "signing key.\n") in text


def test_suppliers_is_bound_to_the_apps_role():
    bindings = json.loads((ROOT / "deploy" / "porth" / "session-policy" / "index.template.json").read_text())["bindings"]
    # The same role and policies as /sample. Not the same surfaces (PORTH-715):
    # test_session_index_composition checks those.
    def role(key):
        return {k: v for k, v in bindings[key].items() if k != "surfaces"}
    assert role("api-{{ENV_SLOT}}:/suppliers") == role("api-{{ENV_SLOT}}:/sample")
