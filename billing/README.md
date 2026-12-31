# Genius AI Assistant — Shopify billing runtime

This branch contains an initial billing runtime implementation. It is **not production-ready** until the D1 migrations, Cloudflare secrets, preview database, Shopify webhook delivery, and end-to-end tests are completed.

## Product rules encoded
- App trial starts when a store first authenticates and lasts 3 days.
- The trial grants 25 shared advanced-tool uses.
- Advanced uses are enforced atomically in D1 when the tool ID is listed in `ADVANCED_TOOL_IDS`.
- Basic tools are not metered by this quota.
- The first-ever successful paid subscription is priced at USD $19 per 30 days.
- Later purchases are USD $25 per 30 days.
- The configured owner shop has unlimited access.
- Owner-only API routes can grant unlimited or time-limited access and revoke a grant.

**Important:** the exact advanced tool IDs are deliberately configurable. Set `ADVANCED_TOOL_IDS` to a comma-separated list of tool IDs only after confirming which tools the product owner wants metered. The current UI tool IDs are `description,seo,title,marketing,translation,support,image,analysis,voice,photo`. Do not assume all of them are advanced.

## Runtime routes
- `GET /api/config`: returns the public Shopify app API key for App Bridge initialization.
- `GET /api/session`: validates the App Bridge session token, initializes/refreshes encrypted offline credentials, and returns access status.
- `GET /api/billing/status`: returns current access status.
- `POST /api/billing/create`: creates a Shopify recurring subscription and returns Shopify's approval URL. It does not approve charges automatically.
- `POST /api/usage/consume`: atomically consumes an advanced trial use when the tool is configured as advanced.
- `GET/POST /api/owner/grants`: list or create free-access grants for the verified owner.
- `POST /api/owner/grants/revoke`: revoke a grant.
- `POST /api/webhooks/app-subscriptions-update`: verifies and processes Shopify subscription update webhooks.
- `POST /api/webhooks/app-uninstalled`: verifies uninstall webhooks and clears stored tokens.

## Required Cloudflare configuration
### Bindings
- `BILLING_DB`: D1 binding to the **production** billing database.
- `AI`: existing Workers AI binding.
- `GENERATE_RATE_LIMITER`: existing rate limiter.

### Secrets (set in Cloudflare Worker Settings → Variables and Secrets)
- `SHOPIFY_API_SECRET`: Shopify app client secret.
- `TOKEN_ENCRYPTION_KEY`: base64-encoded random 32-byte key used for AES-GCM token encryption. Generate it privately; never commit it.
- `OWNER_SHOP_DOMAIN`: the exact owner store domain, e.g. `owner-store.myshopify.com`. This is a configuration value, but set it as a secret to avoid disclosing the owner store.
- `GEMINI_API_KEY`: keep as a secret, not a plaintext variable.

### Plaintext configuration values
- `SHOPIFY_API_KEY`: public Shopify app client ID (the frontend needs it for App Bridge).
- `SHOPIFY_APP_URL`: canonical HTTPS app URL, used for Shopify webhook callbacks and billing return.
- `ADVANCED_TOOL_IDS`: comma-separated list of tool IDs to meter, after the owner confirms the classification.
- `SHOPIFY_BILLING_TEST_MODE`: `true` for Shopify test charges; set `false` only after end-to-end verification.

Never paste secrets into GitHub, source code, chat, or screenshots. Rotate any secret previously stored as a plaintext build variable.

## D1 setup
1. In the Cloudflare D1 console, select the production database `genius-ai-assistant-billing`.
2. Apply `billing/schema.sql` once.
3. Verify tables: `shops`, `access_grants`, `advanced_usage`, `billing_events`, `owner_audit_log`, `webhook_registrations`.
4. For Preview, create a separate D1 database and bind it as `BILLING_DB` under the Wrangler `previews.d1_databases` configuration. Do not point Preview at production data.
5. Apply the same schema to the Preview database.

## Shopify Developer Dashboard
- Confirm the app's public API key and client secret.
- Confirm the embedded app is enabled and App Bridge is available.
- Ensure the required Admin API scopes and billing API access are configured.
- Ensure the configured app URL matches `SHOPIFY_APP_URL`.
- Webhook endpoints must be publicly reachable over HTTPS.
- Shopify app subscription approval is always completed by the merchant on Shopify's confirmation URL.

## Security and limitations
- Backend validates Shopify session-token HMAC, audience, issuer, destination, expiry, and not-before.
- Offline access and refresh tokens are encrypted at rest with AES-GCM.
- Shopify webhook HMAC is verified and webhook IDs are deduplicated.
- Owner access is checked against the server-side `OWNER_SHOP_DOMAIN` and Shopify online-token `account_owner` claim.
- The AI generation endpoint remains available for basic tools. Advanced tools must be listed in `ADVANCED_TOOL_IDS`; the backend checks quota before generation.
- The 25-use counter applies during the trial. Paid Premium is not capped by that trial quota.
- The UI currently has a Premium button and status message. A full owner grant-management UI and subscription cancellation UI remain to be built.
- Shopify token exchange and refresh behavior must be verified against a real development store. Do not use production credentials in a Preview environment.

## Test checklist before merge
1. Apply schema to an isolated Preview D1 database.
2. Set Preview-only Shopify secrets and configuration.
3. Verify App Bridge returns a valid session token.
4. Verify first authentication initializes a three-day trial exactly once.
5. Verify a basic tool request works without consuming a quota use.
6. Verify an advanced tool request decrements the shared trial counter exactly once.
7. Verify the 26th advanced trial request is rejected.
8. Verify the owner shop bypasses all quota and billing checks.
9. Verify unlimited/time-limited grants, expiry, and revocation.
10. Verify $19 first paid approval and $25 subsequent approval.
11. Verify subscription update and uninstall webhooks, including duplicate event IDs.
12. Verify no charge is created until the merchant approves Shopify's confirmation URL.
13. Only then review and merge the pull request.
