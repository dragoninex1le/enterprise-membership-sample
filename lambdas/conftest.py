"""Porth's settings, for every suite under lambdas/.

porth-common reads them from EMS's settings table (ESTYN_SETTINGS_TABLE) wherever
the persisted context or the internal plane is used. A unit test has no table, so
it gets the values the Porth install writes.
"""
import pytest

PORTH_SETTINGS = {
    "auth.platform_tenant_id": "platform",
    "internal.service_document_ttl_seconds": 300,
    "roles.index_ttl_seconds": 60,
}


@pytest.fixture(autouse=True)
def porth_settings(monkeypatch):
    import porth_common.settings as settings

    monkeypatch.setattr(settings, "get_str", lambda name: PORTH_SETTINGS[name])
    monkeypatch.setattr(settings, "get_float", lambda name: float(PORTH_SETTINGS[name]))
