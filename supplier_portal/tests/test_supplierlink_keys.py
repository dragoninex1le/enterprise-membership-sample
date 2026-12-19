"""SupplierLink's keys in EMS's settings table: written once per environment, then kept.

The real estyn-settings, on its in-memory store with in-memory keys: the plan the install
runs is the one estyn-settings itself accepts, and the private key is sealed.
"""

import pytest
from cryptography.hazmat.primitives import serialization

from supplier_portal import assertion, supplierlink_keys as keys

estyn_settings = pytest.importorskip("estyn_settings")


def _install(store, env):
    planned = estyn_settings.plan(store, keys.declaration(), keys.values(env, *keys.new_pair()),
                                  actor="test")
    assert not planned.errors, planned.errors
    estyn_settings.apply(store, planned)


def _rows(store):
    return [{**row, "sealed": "sealed" in row} for row in store.rows()
            if row.get("kind") == "value" and row.get("component") == keys.COMPONENT]


@pytest.fixture()
def store():
    s = estyn_settings.Store.memory()
    estyn_settings.ensure_table(s, estyn_settings.Keys.memory(), secret_name="ems-settings/key",
                                freshness_check_seconds=60, actor="test")
    return s


def test_an_environment_gets_a_pair_the_portal_can_check_with(store):
    _install(store, "porth-dau")
    assert keys.has_pair(_rows(store), "porth-dau")
    assert not keys.has_pair(_rows(store), "porth-sample")


def test_the_private_key_is_sealed_and_the_public_key_is_not(store):
    _install(store, "porth-dau")
    by_item = {row["item"]: row for row in _rows(store) if row["environment"] == "porth-dau"}
    assert by_item[keys.PRIVATE_KEY]["sealed"]
    assert not by_item[keys.PUBLIC_KEY]["sealed"]
    assert "PRIVATE KEY" not in str(by_item[keys.PRIVATE_KEY])


def test_writing_one_environment_leaves_anothers_pair(store):
    _install(store, "porth-dau")
    before = [r for r in _rows(store) if r["environment"] == "porth-dau"]
    _install(store, "porth-sample")
    assert [r for r in _rows(store) if r["environment"] == "porth-dau"] == before
    assert keys.has_pair(_rows(store), "porth-sample")


def test_the_pair_matches():
    public, private = keys.new_pair()
    key = serialization.load_pem_private_key(private.encode(), password=None)
    assert assertion.load_public_key(public).public_numbers() == key.public_key().public_numbers()


@pytest.mark.parametrize("given, names", [
    ('["porth-dau", "porth-sample"]', ["porth-dau", "porth-sample"]),
    ("porth-dau, porth-sample", ["porth-dau", "porth-sample"]),
    ("porth-dau", ["porth-dau"]),
])
def test_environments_come_as_a_list_or_the_installs_json(given, names):
    assert keys.environments_from(given) == names


def test_no_environments_is_refused():
    with pytest.raises(ValueError):
        keys.environments_from(" , ")


def test_the_portal_reads_its_public_key_without_the_tables_key(store, monkeypatch):
    """PORTH-755: the portal holds no key secret, and the component it reads from also
    holds the simulator's sealed private key. It must still read its public key."""
    from supplier_portal import web

    _install(store, "porth-dau")
    no_key = estyn_settings.Keys.memory()  # never given the table's key, like the portal
    monkeypatch.setenv("ENVIRONMENT_SLOT", "porth-dau")
    monkeypatch.setattr(estyn_settings, "connect_from_env",
                        lambda *, environments=None: estyn_settings.Settings.connect(
                            store, no_key, environments=environments))
    monkeypatch.setattr(web, "_KEY", None)
    assert web.supplierlink_key() is not None

    # The whole component is what it must not load: that opens the sealed private key.
    whole = estyn_settings.Settings.connect(store, no_key, environments=["porth-dau"])
    with pytest.raises(estyn_settings.SettingsError):
        whole.load(component=keys.COMPONENT)
