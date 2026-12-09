"""Porth's settings, in memory, for every adapter test.

porth-common reads some of its rules from the application's settings table (ems-settings): the
reserved tenant ids when a tenant is validated, the platform and tenant-admin role names when a
tenant admin role is provisioned. The deployed adapter reads the table; the tests serve, from
memory, the values `porth-install settings apply` writes for the rules the adapter reaches.
"""
import pytest

SETTINGS = {
    "auth.platform_tenant_id": "platform",
    "roles.platform_admin": "platform-admin",
    "roles.tenant_admin": "tenant-admin",
    "roles.tenant_admin_platform_overrides": [],
    "roles.index_ttl_seconds": 60,
    "tenants.reserved_ids": ["admin", "api", "porth-api", "shopify"],
    "directory.refresh_seconds": 300,
    "directory.refresh_jitter_seconds": 30,
}


class FakeSettings:
    """The slice of an ``estyn_settings.Settings`` handle porth-common uses."""

    def __init__(self, values: dict) -> None:
        self.values = dict(values)

    def names(self) -> list[str]:
        return list(self.values)

    def get(self, name, environment=None, chunk=None):
        if name not in self.values:
            raise KeyError(f"setting {name!r} is not set")
        return self.values[name]

    def get_str(self, name, environment=None, chunk=None) -> str:
        return str(self.get(name))

    def get_int(self, name, environment=None, chunk=None) -> int:
        return int(self.get(name))

    def ensure_fresh(self) -> bool:
        return False


@pytest.fixture(autouse=True)
def porth_settings():
    from porth_common import settings

    handle = FakeSettings(SETTINGS)
    settings.use(handle)
    yield handle
    settings.reset()
