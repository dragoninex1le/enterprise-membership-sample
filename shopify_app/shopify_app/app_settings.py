"""This environment's Shopify app, read from EMS's settings table.

Porth's install writes it there (scripts/porth-shopify-auth-apply.sh), the client secret
sealed, so the secret is kept in one place and is in no file or variable here. One
connection per container; each request sees a change within the table's own interval.
"""

from __future__ import annotations

import os
from typing import Any

from estyn_shopify_auth.settings import COMPONENT, ShopifySettings

_settings: Any = None


def current() -> ShopifySettings:
    """The app as it is now. Raises when it can't be read, or the environment has no such
    app."""
    global _settings
    environment = os.environ["ENVIRONMENT_SLOT"]
    if _settings is None:
        import estyn_settings

        handle = estyn_settings.connect_from_env(environments=[environment])
        handle.load(component=COMPONENT)
        _settings = handle
    else:
        _settings.ensure_fresh()
    return ShopifySettings.read(
        lambda name, env: _settings.get(name, environment=env),
        environment, os.environ["SHOPIFY_CLIENT_ID"])
