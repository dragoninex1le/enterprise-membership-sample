"""The storefront test route: a storefront visitor reaches /storefront/* and nothing else
(PORTH-748). Through the real handler, as test_supplier_routes does."""

from __future__ import annotations

import pytest

from sample_app.tests.test_supplier_routes import books, every_route, send  # noqa: F401

VISITOR = {"tenant_id": "acme", "environment": "porth-dau", "organization_id": "org-acme",
           "external_id": "shopify-storefront:visit-1f2e", "roles": "r-shopper",
           "permissions": "storefront.read", "auth_source": "exchange",
           "connector_type": "shopify-storefront", "store_external_id": "acme-store.myshopify.com",
           "delegated_session_id": "ses-9", "surface": "sample-app:online",
           "hatch": "connector:shopify-storefront"}


def test_hello_says_what_porth_told_the_app():
    status, body = send("GET", "/storefront/hello", VISITOR)
    assert status == 200, body
    assert body == {"tenant_id": "acme", "environment": "porth-dau", "surface": "sample-app:online",
                    "hatch": "connector:shopify-storefront", "store": "acme-store.myshopify.com",
                    "visitor": "shopify-storefront:visit-1f2e", "permissions": ["storefront.read"]}


def test_hello_needs_the_permission():
    assert send("GET", "/storefront/hello", {**VISITOR, "permissions": ""})[0] == 403


@pytest.mark.parametrize("changes", [
    {"auth_source": "jwt", "connector_type": "", "store_external_id": ""},  # a signed-in person
    {"connector_type": "supplierlink"},                                     # a supplier's contact
])
def test_the_storefront_serves_storefront_visitors_only(changes):
    assert send("GET", "/storefront/hello", {**VISITOR, **changes})[0] == 403


@pytest.mark.parametrize("method,path", [r for r in every_route() if not r[1].startswith("/storefront/")])
def test_a_visitor_reaches_nothing_but_the_storefront(method, path):
    everything = {**VISITOR, "permissions": "dashboard.read,ar.invoices.read,approvals.write,"
                                            "supplier.invoices.read,suppliers.manage"}
    assert send(method, path, everything) == (403, {"detail": "delegated_principal_refused"}), path
