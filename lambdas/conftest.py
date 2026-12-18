"""What every test under lambdas/ shares: Porth's settings, as an install holds them.

porth-common 0.0.48+ reads Porth's own values (the platform tenant, for one) from
the settings table, through estyn-settings, on first use. A unit test has no table,
so each test is served these through porth-common's own test hook,
``porth_common.settings.use``. The values are the ones EMS's install writes
(component ``porth``).
"""

import pytest

SETTINGS = {
    "auth.platform_tenant_id": "platform",
    "internal.service_document_ttl_seconds": 60,
}


class FakeSettings:
    """The part of an estyn-settings handle porth-common reads through."""

    def __init__(self, values):
        self._values = dict(values)

    def get(self, name, environment=None):
        if name not in self._values:
            raise KeyError(f"no setting {name!r} in the test's settings")
        return self._values[name]

    def get_str(self, name):
        return str(self.get(name))

    def get_int(self, name):
        return int(self.get(name))

    def load(self, **_selection):
        return None

    def ensure_fresh(self):
        return False

    def names(self):
        return list(self._values)


@pytest.fixture(autouse=True)
def porth_settings():
    from porth_common import settings

    settings.use(FakeSettings(SETTINGS))
    yield SETTINGS
    settings.reset()
