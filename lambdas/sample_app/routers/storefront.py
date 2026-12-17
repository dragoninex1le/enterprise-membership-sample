"""/storefront/* — what an anonymous storefront visitor can do (PORTH-748 test).

Reached on the sample app's STOREFRONT API (mapped under ``storefront`` on the tenant
API hosts) behind Porth's bearer authorizer, with the token Porth's storefront function
minted for a shopper on a store connected to the tenant through EMS's Shopify app
(``connector_type == "shopify-storefront"``). The binding serves the ``online`` surface
only, so Porth refuses any other session here, and the app's boundary refuses this one
anywhere else.

``GET /storefront/hello`` answers what Porth told the app about the caller. It is the
proof the test panel on the store shows; it reads and writes nothing.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Request

from .. import trace
from ..dependencies import require_permission
from .suppliers import delegated

CONNECTOR = "shopify-storefront"


def storefront_visitor(request: Request) -> None:
    director = getattr(request.state, "director", None)
    if director is None or not director.tenant_id:
        trace.event("storefront.refused", logging.INFO, reason="no_porth_context",
                    director=director is not None)
        raise HTTPException(401, "No Porth context on this request.")
    if delegated(director).get("connector_type") != CONNECTOR:
        trace.event("storefront.refused", logging.INFO, reason="storefront_only",
                    connector=delegated(director).get("connector_type"))
        raise HTTPException(403, "storefront_only")


router = APIRouter(prefix="/storefront", tags=["storefront"],
                   dependencies=[Depends(storefront_visitor)])


@router.get("/hello", dependencies=[Depends(require_permission("storefront.read"))])
def hello(request: Request) -> dict:
    director = request.state.director
    ctx = delegated(director)
    trace.event("storefront.hello", tenant=director.tenant_id, store=ctx.get("store_external_id"),
                surface=ctx.get("surface"))
    return {
        "tenant_id": director.tenant_id,
        "environment": ctx.get("environment", ""),
        "surface": ctx.get("surface", ""),
        "hatch": ctx.get("hatch", ""),
        "store": ctx.get("store_external_id", ""),
        "visitor": ctx.get("external_id", ""),
        "permissions": sorted(director.permissions),
    }
