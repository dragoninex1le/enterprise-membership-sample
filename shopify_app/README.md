# EMS's Shopify app: Users and roles

A page inside a store's Shopify admin. On one tab the store's owner ties their people to roles. On the other they create the roles they need beside EMS's own. When one of them signs in to EMS with Shopify, Porth reads what was saved and gives them those roles.

- **What is saved:** one record in the store, held by this Shopify app. No other app can read it, so Porth signs people in with **the same app**. The format and every check on it are `estyn-shopify-auth`'s (Components), which Porth uses too.
- **Who is on the list:** whoever has opened the app in the Shopify admin. Opening it adds them, by the email address Shopify has verified, with no role and so no access until someone gives them one. Nobody types an address in. Shopify gives an app a store's staff only on the Advanced and Plus plans, and only once Shopify Support has approved the app for `read_users`.
- **Who may change it:** the store's owner always, and anyone already tied to `tenant-admin`. Nobody else sees who is listed.
- **What is on offer:** `viewer`, `ar-clerk`, `ap-clerk`, `controller` and `tenant-admin` (`shopify_app/ems_roles.py`). Not `supplier`, whose people come in through the supplier network.
- **Roles a store creates:** up to 20, each only a name. What one can do is set in EMS: create a role there with exactly the same name, capitals included, and choose its permissions. Porth matches the two by that name at sign-in. Until EMS has it, the role gives nothing, and Porth logs the name it could not match.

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
6. Release the configuration as a version of the app in Shopify: in the developer dashboard, or from this folder with `shopify app deploy --config porth-dau`. Only a change to `shopify.app.{slot}.toml` needs a new version. The page is served by the function, so a change to it needs only step 5.

No address given to Shopify names a tenant, because Shopify takes no wildcards. A new tenant or store changes nothing in the app.

**Leave `embedded_app_direct_api_access` off.** With it on, the page itself could write the record, and anyone who can open the app could give themselves any role.

## Tests

```bash
pip install -r requirements.txt pytest pyyaml && python -m pytest tests -q
```
