# EMS's Shopify app: People and roles

A page inside a store's Shopify admin. The store's owner ties their people to EMS's roles, by the email address on each person's Shopify login. When one of them signs in to EMS with Shopify, Porth reads what was saved and gives them those roles.

- **What is saved:** one record in the store, held by this Shopify app. No other app can read it, so Porth signs people in with **the same app**. The format and every check on it are `estyn-shopify-auth`'s (Components), which Porth uses too.
- **Who may change it:** the store's owner always, and anyone already tied to `tenant-admin`. Nobody else sees who is listed.
- **What is on offer:** `viewer`, `ar-clerk`, `ap-clerk`, `controller` and `tenant-admin` (`shopify_app/ems_roles.py`). Not `supplier`, whose people come in through the supplier network.

## Where things are

| | |
|---|---|
| The function | `ems-shopify-app-{slot}`, in `template.yml`. Its own requirements and tests, like the supplier portal's |
| The page | `https://shopify.api.{slot}.ems.estynsoftware.cloud/shopify-app/`. The function answers on no other host |
| The app's configuration | `shopify.app.{slot}.toml`: one file and one Shopify app for each environment |
| The client secret | Only in EMS's settings table, sealed. `porth-install.yml` writes it there |

## Giving an environment its app

An environment whose file has no `client_id` deploys none of this. To give it one, in this order:

1. Create the app in Shopify's developer dashboard.
2. Put its client secret in this repository's `porth-install` environment, as `SHOPIFY_CLIENT_SECRET_PORTH_DAU` (or `_PORTH_SAMPLE`).
3. Put its client id in both `shopify.app.{slot}.toml` and `deploy/porth/shopify-auth.json`:

   ```json
   {"porth-dau": {"<client id>": {"scopes": "read_products",
                                  "secret_env": "SHOPIFY_CLIENT_SECRET_PORTH_DAU"}}}
   ```

   The deploy stops if only the first has it.
4. Run `porth-install.yml`. It writes the app's settings, which the function and Porth read.
5. Deploy (`deploy-sample-app.yml`).
6. Send the configuration to Shopify, from this folder: `shopify app deploy --config porth-dau`.
7. For each tenant that uses it, add its callback address to `redirect_urls`, and send the configuration again. Shopify accepts only exact addresses.

**Leave `embedded_app_direct_api_access` off.** With it on, the page itself could write the record, and anyone who can open the app could give themselves any role.

## Tests

```bash
pip install -r requirements.txt pytest pyyaml && python -m pytest tests -q
```
