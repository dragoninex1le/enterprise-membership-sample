# EMS's Shopify app: Users and roles

A page inside a store's Shopify admin. On one tab the store's owner ties their people to roles. On the other they add the roles they have made in EMS. When one of them signs in to EMS with Shopify, Porth reads what was saved and gives them those roles.

- **What is saved:** one record in the store, held by this Shopify app. No other app can read it, so Porth signs people in with **the same app**. The format and every check on it are `estyn-shopify-auth`'s (Components), which Porth uses too.
- **Who is on the list:** each time the page opens, the function tries to read the store's users from Shopify.
  - **If Shopify gives them,** they are all listed, and the page only ties them to roles.
  - **If it doesn't,** the page has a box for adding people by email address. People also add themselves, by opening the app in the Shopify admin. Either way they have no role, and so no access, until someone gives them one.
- **When Shopify gives them:** the app has the `read_users` permission, the store is on the Advanced or Plus plan, and the store has accepted the permission. See [Asking for the store's users](#asking-for-the-stores-users).
- **Who may change it:** the store's owner always, and anyone already tied to `tenant-admin`. Everyone else sees only their own roles and, once they have one and the store is connected, the Open EMS button.
- **What every store has:** `tenant-admin` (`shopify_app/ems_roles.py`), because it is the only role every tenant has. EMS's other roles are not here: nothing deploys them to a tenant, so a person given one could sign in and open nothing.
- **Roles a store adds:** up to 20, each only a name. What one can do is set in EMS: create the role there first and choose its permissions, then add it here with exactly the same name, capitals included. `supplier` is refused, because a supplier's people come in through the supplier network. Porth matches the two by that name at sign-in. Until EMS has it, the role gives nothing, and Porth logs the name it could not match.

## Connecting a store to a tenant

Until a store is connected to a tenant, nobody can sign in to EMS from it. Both sides have to agree to it:

1. **In EMS,** a platform admin creates the tenant, picks Shopify as its identity provider, types the store's name and gets a code. For a tenant that exists, it is under Edit. The code lasts seven days unless the environment's settings say otherwise. Edit shows the code again, and can make a new one.
2. **On this page,** the store's owner presses Connect and types the code. The right code connects the two straight away, and the page says which tenant the store is connected to. **Open EMS** then signs the owner in with Shopify.

The owner needs a role first, like anyone else who signs in: they tick one for themselves here and save. For a new tenant that should be `tenant-admin`, or the tenant has no admin.

Porth keeps the connection and checks the code (`/porth/auth/connections`, on this page's own address; Components' `docs/INSTALL.md`). The function here has no part in it. Disconnecting is done in EMS.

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
5. Give the deploy a way to release the app in Shopify, with a service account:
   - In the Dev Dashboard (dev.shopify.com/dashboard), open the app, then **Settings**. In the **App CLI automation token** section, click **Manage**. (The same list is in the Shopify admin under **Settings > Users > Security**, as **Organization service accounts**.)
   - Click **Add service account**. Give it a name, pick an expiry under **Access token** (30, 90 or 180 days), and under **Permissions** tick **App development** and choose this app. A permission can't be changed afterwards.
   - Copy the token from the service account's page straight away: Shopify shows it only once.
   - Put it in this repository's `sample-app-deploy` environment as `SHOPIFY_SERVICE_ACCOUNT_TOKEN_PORTH_DAU` (or `_PORTH_SAMPLE`).

   Creating one needs the **App developer** role (or owner) in the organization. The token expires; after that the release step fails until a new token replaces the secret (the account can hold two tokens at once, so make the new one first).
6. Deploy (`deploy-sample-app.yml`). Its last step releases `shopify.app.{slot}.toml` and `extensions/` as a new version of the app (`shopify app deploy --allow-updates`), on every deploy to the environment. Without the token it says so and leaves the app as it is. The page is served by the function, so it changes with the deploy whatever Shopify holds.

The release only adds and changes. A change that removes an extension or a setting from the app fails that step, because removing one also removes the store data tied to it. Release that one by hand, from this folder, with `shopify app deploy --config {slot}` (it asks before removing anything). The file may hold only sections Shopify's CLI accepts; `tests/test_deploy.py` lists them.

No address given to Shopify names a tenant, because Shopify takes no wildcards. A new tenant or store changes nothing in the app.

**Leave `embedded_app_direct_api_access` off.** With it on, the page itself could write the record, and anyone who can open the app could give themselves any role.

## Asking for the store's users

The app doesn't have `read_users` yet, so today every store adds people by email address. Shopify refuses a version that asks for it before its Support team has approved the app. Once it has:

1. Add `read_users` to `scopes` in `shopify.app.{slot}.toml`; the next deploy releases it. Each store is then asked to accept it.
2. Nothing else. The page lists the users of each store where Shopify answers, and keeps the box everywhere else. Leave `deploy/porth/shopify-auth.json` alone: sign-in doesn't need the permission.

## Storefront token test (PORTH-748, porth-dau only)

A test of Porth's storefront tokens: an anonymous shopper on a store gets a Porth token for EMS's `online` surface, with no sign-in. The store's page calls `/apps/ems-porth/token` on the store. Shopify signs the request with this app's secret and forwards it to Porth (`[app_proxy]` in `shopify.app.porth-dau.toml`). Porth checks the signature, finds the tenant the store is connected to (the Connect step above), and mints a token for a new, nameless visitor. The page then calls EMS's `/storefront/hello` with it. Components' `docs/storefront-tokens.md` has the design.

The pieces:

| Where | What |
|---|---|
| `extensions/porth-storefront-test/` | The panel on the store's pages (an app embed): **Get a token**, then each step's time and answer, and **Copy token** |
| `deploy/sample-app/permissions.json` | The `online` surface, "Storefront (anonymous)", with `storefront.read` and the `shopify-storefront` connector |
| `deploy/porth/delegated/connectors.json` | `shopify-storefront`, at most the `storefront-shopper` role; that role on the `online` surface with only `storefront.read`; and tenant `ems-test`'s mapping in porth-dau, `anonymous` to `storefront-shopper`. The install pipeline writes all three |
| `deploy/porth/session-policy/index.template.json` | `/storefront` on the tenant API host serves the `online` surface only |
| `template.yml` `SampleAppStorefrontApi` | `GET /storefront/hello` behind Porth's bearer authorizer, open to any origin |

In order:

1. Components' `infra/terraform/dev-key-pool` is applied, so Porth's `porth-dev-storefront-token` role may sign with the pool's delegated-mint request key. The pool names the role by condition, so it can go before or after the install.
2. Porth 0.4.53 or later is installed from this branch (`porth-install.yml`). Besides enabling `shopify-storefront`, the install's delegated step makes tenant `ems-test`'s `storefront-shopper` role on the **Storefront (anonymous)** surface and maps `anonymous` to it. A rerun writes nothing. If `ems-test` is missing from porth-dau, that step fails.
3. `SHOPIFY_SERVICE_ACCOUNT_TOKEN_PORTH_DAU` is in the `sample-app-deploy` environment (step 5 of "Giving an environment its app").
4. This repository is deployed to porth-dau (`deploy-sample-app.yml`). Its last step releases the app's settings: the proxy, the new `write_app_proxy` scope and the panel.
5. On the store, accept the new scope when Shopify asks. A store that installed the app before that release gets the proxy then.
6. Turn the panel on: Online Store > Themes > Customize > App embeds > **Porth storefront test**, and save.
7. Wait at least five minutes after the install, then open the store and press **Get a token**. Step 1 should answer 200 and step 2 should answer 200 with the tenant, `sample-app:online`, the store and `["storefront.read"]`. Each press is a new visitor.

To see the token refused everywhere else, press **Copy token** and call an admin route with it. It should answer 403:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" https://{tenant}.api.porth-dau.ems.estynsoftware.cloud/sample/dashboard
```

A refusal at step 1 answers with Porth's reason (`shop_not_connected`, `bad_signature`, `connector_not_enabled` and so on); Porth logs it as `porth.storefront.refused`.

## Tests

```bash
pip install -r requirements.txt pytest pyyaml && python -m pytest tests -q
```
