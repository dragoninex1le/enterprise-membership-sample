"""The supplier portal function's routes.

``POST /suppliers/session`` — the supplier's client trades a SupplierLink assertion
for a Porth session in the buyer's tenant. On the sample app's SUPPLIERS API (mapped
under ``suppliers`` on the tenant API hosts) with no Porth authorizer: the caller has
no Porth credential yet. Body: ``{"assertion": "<compact JWS>"}``.

    200 {token, session_id, expires_at, api_base_url}
    401 {"error": "assertion_rejected"}    any verification failure, all alike
    403 {"error": "buyer_not_linked"}      the buyer account is not linked to EMS
    403 {"error": "other_tenants_host"}    linked, but to another tenant than this host's
    4xx {"error": <Porth's code>}          Porth refused (porth_session.ANSWER_STATUS)
    503 {"error": "porth_unavailable"}
    503 {"error": "network_key_unavailable"} SupplierLink's public key could not be read
                                           (ems-install-once not applied for this slot?)

``GET | PUT /sample/suppliers/link`` and ``DELETE /sample/suppliers/link/{buyer}`` —
the buyer's tenant admin links their SupplierLink buyer account. On the browser API
with the admin's session. Needs ``suppliers.manage``; not available to a delegated
caller, nor to the platform operator (a link belongs to one tenant).
"""

from __future__ import annotations

import logging
import os
from typing import Any

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from supplier_portal import CONNECTOR, assertion, porth_session, trace
from supplier_portal.links import ClaimedByAnotherTenant, Links
from supplier_portal.mapping_key import RestoreMappingKey
from supplier_portal.hosts import OwnUiCors, tenant_on

log = logging.getLogger("supplier_portal")
log.setLevel(os.environ.get("SUPPLIER_PORTAL_LOG_LEVEL", "INFO"))
# The internal plane's own lines (which mint document and signing alias resolved).
logging.getLogger("porth_common").setLevel(os.environ.get("PORTH_COMMON_LOG_LEVEL", "INFO"))

MANAGE = "suppliers.manage"


class SessionRequest(BaseModel):
    assertion: str = Field(min_length=1, max_length=4096)


class LinkRequest(BaseModel):
    buyer: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")


_KEY = None


def supplierlink_key():
    """SupplierLink's public key, from EMS's settings table (component ems-supplierlink,
    item supplierlink.public_key, this environment's), read once per container.

    Loaded by name, never the whole component: the component also holds the simulator's
    sealed private key, and estyn-settings opens every sealed item it loads, which needs
    the table's key secret. The portal never holds that (PORTH-755)."""
    global _KEY
    if _KEY is None:
        import estyn_settings

        from supplier_portal.supplierlink_keys import PUBLIC_KEY

        environment = os.environ["ENVIRONMENT_SLOT"]
        handle = estyn_settings.connect_from_env(environments=[environment])
        handle.load(names=[PUBLIC_KEY])
        pem = handle.get_str(PUBLIC_KEY, environment=environment)
        if not pem:
            raise LookupError(f"no {PUBLIC_KEY} for {environment}")
        _KEY = assertion.load_public_key(pem)
    return _KEY


def links() -> Links:
    return Links()


def mint_transport():
    """The call to Porth. A dependency so tests can stand in for Porth."""
    return None


def warm_transport():
    """The warm call to Porth. A dependency so tests can stand in for Porth."""
    return None


def start_warm(host: str, store: Links, transport) -> Any:
    """Start Porth's warm call for the HOST's tenant, or None.

    Nothing from the assertion chooses anything here: the tenant is the host's, and the
    context is any buyer link that tenant holds (the handler later refuses a link to any
    other tenant, so the warm call and the mint always name the same tenant). A host
    with no linked buyer, or anything at all going wrong, means no warm call — the mint
    then runs cold, as it would have."""
    if not porth_session.warming_on():
        return None
    tenant = tenant_on(host)
    try:
        if not tenant:
            return None
        linked = store.of_tenant(tenant)
        if not linked:
            trace.event("warm.skipped", reason="no_linked_buyer", tenant=tenant)
            return None
        from porth_common.context.persisted import PersistedContext

        record = PersistedContext.restore(linked[0].porth_context)
        if record.tenant_id != tenant:
            trace.event("warm.skipped", reason="link_context_mismatch", tenant=tenant)
            return None
        return porth_session.start_warm(record, CONNECTOR, call=transport)
    except Exception as exc:  # noqa: BLE001 — a warm call must never fail a login
        trace.event("warm.skipped", reason=type(exc).__name__, tenant=tenant)
        return None


def tenant_admin(request: Request) -> Any:
    who = getattr(request.state, "director", None)
    if who is None or not who.tenant_id:
        trace.event("link.refused", reason="no_porth_context", director=who is not None)
        raise HTTPException(401, "No Porth context on this request.")
    raw = getattr(who, "_raw_context", None) or {}
    can_manage = who.can_perform(MANAGE)
    # The platform tenant is nobody's buyer. porth-common 0.0.49's is_platform_admin
    # means only "flagged a platform operator", which the authorizer does not flag
    # while the operator marker is in shadow, so the tenant is asked as well: the
    # same rule PersistedContext.from_director refuses by, said here as a 403
    # before it would be a 500.
    from porth_common import settings

    platform = who.is_platform_operator or who.tenant_id == settings.platform_tenant_id()
    trace.event("link.who", tenant=who.tenant_id, user=who.porth_user_id or who.user_id,
                auth_source=raw.get("auth_source"), platform=platform, can_manage=can_manage)
    if raw.get("auth_source") == "exchange":
        trace.event("link.refused", reason="delegated_principal")
        raise HTTPException(403, "delegated_principal_refused")
    if platform:
        trace.event("link.refused", reason="platform_admin")
        raise HTTPException(403, "A buyer link belongs to one tenant. Sign in to that tenant to link it.")
    if not can_manage:
        trace.event("link.refused", reason="missing_permission", permission=MANAGE)
        raise HTTPException(403, f"Missing permission: {MANAGE}")
    return who


def build() -> FastAPI:
    from porth_common.director import DirectorMiddleware

    api = FastAPI(title="EMS supplier portal")
    api.add_middleware(DirectorMiddleware)
    api.add_middleware(OwnUiCors)
    api.add_middleware(trace.RequestTrace)
    api.add_middleware(RestoreMappingKey)  # added last: outermost, so everything sees the keyed path

    @api.post("/suppliers/session")
    def session(body: SessionRequest, request: Request, store: Links = Depends(links),
                transport=Depends(mint_transport), warm=Depends(warm_transport)) -> Any:
        host = request.headers.get("host", "")
        trace.event("session.in", host=host, host_tenant=tenant_on(host), assertion_len=len(body.assertion))
        # First, before the network key and the assertion: that work is what it overlaps.
        warming = start_warm(host, store, warm)
        try:
            key = supplierlink_key()
        except Exception as exc:  # noqa: BLE001 — a missing or unreadable key is configuration, said as such
            log.error("supplier_session.no_network_key setting=%s environment=%s error=%s",
                      "supplierlink.public_key", os.environ.get("ENVIRONMENT_SLOT"),
                      type(exc).__name__)
            return JSONResponse({"error": "network_key_unavailable"}, status_code=503)
        try:
            contact = assertion.check(body.assertion, public_key=key)
            trace.event("session.assertion_ok", buyer=contact.buyer, supplier=contact.supplier,
                        contact=contact.contact, role=contact.role or None,
                        permissions=list(contact.permissions) or None, jti=contact.assertion_id,
                        valid_until=contact.valid_until)
        except assertion.Unverified as why:
            log.info("supplier_session.rejected why=%s", why.why)
            return JSONResponse({"error": "assertion_rejected"}, status_code=401)

        link = store.find(contact.buyer)
        trace.event("session.link", buyer=contact.buyer, found=link is not None,
                    link_tenant=link.tenant if link else None)
        if link is None:
            log.info("supplier_session.unlinked buyer=%s", contact.buyer)
            return JSONResponse({"error": "buyer_not_linked"}, status_code=403)
        if tenant_on(host) != link.tenant:
            log.info("supplier_session.wrong_host buyer=%s host_tenant=%s link_tenant=%s",
                     contact.buyer, tenant_on(host), link.tenant)
            return JSONResponse({"error": "other_tenants_host"}, status_code=403)

        from porth_common.context.persisted import PersistedContext, PersistedContextError

        try:
            record = PersistedContext.restore(link.porth_context)
        except PersistedContextError:
            log.error("supplier_session.link_context_unreadable buyer=%s", contact.buyer)
            return JSONResponse({"error": "porth_unavailable"}, status_code=503)
        if record.tenant_id != link.tenant:
            log.error("supplier_session.link_context_mismatch buyer=%s", contact.buyer)
            return JSONResponse({"error": "porth_unavailable"}, status_code=503)

        trace.event("session.context_ok", tenant=record.tenant_id)
        outcome = porth_session.request_session(record, contact, call=transport, warming=warming)
        trace.event("session.outcome", granted=outcome.granted, status=outcome.status, code=outcome.code or None)
        if not outcome.granted:
            return JSONResponse({"error": outcome.code}, status_code=outcome.status)
        return {"token": outcome.token, "session_id": outcome.session_id,
                "expires_at": outcome.expires_at, "api_base_url": outcome.api_base_url or None}

    @api.get("/sample/suppliers/link")
    def show(who: Any = Depends(tenant_admin), store: Links = Depends(links)) -> Any:
        found = store.of_tenant(who.tenant_id)
        trace.event("link.list", tenant=who.tenant_id, count=len(found))
        return [l.shown() for l in found]

    @api.put("/sample/suppliers/link")
    def link(body: LinkRequest, who: Any = Depends(tenant_admin), store: Links = Depends(links)) -> Any:
        from porth_common.context.persisted import PersistedContext

        context = PersistedContext.from_director(who).to_json()
        try:
            made = store.link(buyer=body.buyer, tenant=who.tenant_id, porth_context=context,
                              by=who.porth_user_id or who.user_id)
        except ClaimedByAnotherTenant:
            trace.event("link.refused", reason="claimed_by_another_tenant", buyer=body.buyer)
            raise HTTPException(409, "That SupplierLink buyer account is linked to another tenant.") from None
        log.info("supplier_link.linked tenant=%s buyer=%s", who.tenant_id, body.buyer)
        return made.shown()

    @api.delete("/sample/suppliers/link/{buyer}")
    def unlink(buyer: str, who: Any = Depends(tenant_admin), store: Links = Depends(links)) -> Any:
        if not store.unlink(buyer=buyer, tenant=who.tenant_id):
            trace.event("link.refused", reason="not_linked_here", buyer=buyer)
            raise HTTPException(404, f"{buyer} is not linked to this tenant.")
        log.info("supplier_link.unlinked tenant=%s buyer=%s", who.tenant_id, buyer)
        return {"buyer": buyer, "linked": False}

    return api
