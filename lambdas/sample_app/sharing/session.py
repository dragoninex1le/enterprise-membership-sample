"""Who is asking, on the sharing API: the Director that takes only requests the sharing
authorizer allowed, and the store and Caller every route starts from."""

from __future__ import annotations

from fastapi import Depends, HTTPException, Request

from porth_common.director import DirectorMiddleware as _BaseDirectorMiddleware
from porth_common.shared_content.check import Caller

from .. import shared_content as sc
from ..director import SampleAppDirector


class SharingDirector(SampleAppDirector):
    """Takes only requests the sharing authorizer allowed; every other Director refuses
    them (porth-common ``Director.SHARING``)."""

    SHARING = True


class Middleware(_BaseDirectorMiddleware):
    def __init__(self, app) -> None:
        super().__init__(app, director_cls=SharingDirector)


def director(request: Request) -> SharingDirector:
    found = getattr(request.state, "director", None)
    if found is None:
        raise HTTPException(status_code=401, detail="not a sharing request")
    from ..routers import suppliers

    if suppliers.delegated(found):
        raise HTTPException(status_code=403, detail="delegated_principal_refused")
    return found


def context(d: SharingDirector = Depends(director)) -> tuple[sc.SharedContentStore, Caller, SharingDirector]:
    return sc.store_for(d), sc.caller_of(d), d
