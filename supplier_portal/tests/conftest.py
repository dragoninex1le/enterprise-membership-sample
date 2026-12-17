import os
import pathlib
import sys

import pytest
from cryptography.hazmat.primitives.asymmetric import ec

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

# Pinned, not defaulted: the deploy workflow exports the slot's real CLOUDFRONT_ALIAS,
# and the tests' hosts are porth-dau's. With setdefault the suite passed on porth-dau
# and failed on porth-sample, where every test host became "another tenant's host".
os.environ["CLOUDFRONT_ALIAS"] = "*.porth-dau.ems.estynsoftware.cloud"
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")


@pytest.fixture(scope="session")
def network_key():
    """SupplierLink's key pair, as the network would hold it."""
    return ec.generate_private_key(ec.SECP256R1())


# porth-common 0.0.48+ reads Porth's own values (the platform tenant, for one) from the
# settings table, through estyn-settings, on first use. A unit test has no table, so
# each test is served the values EMS's install writes (component porth) through
# porth-common's own test hook. lambdas/conftest.py does the same for the sample app.
PORTH_SETTINGS = {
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

    settings.use(FakeSettings(PORTH_SETTINGS))
    yield PORTH_SETTINGS
    settings.reset()
