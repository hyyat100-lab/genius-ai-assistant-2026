# Shopify billing implementation foundation

This branch adds the persistent data model for the agreed Genius AI Assistant billing rules.

## Confirmed product rules
- 3-day trial.
- $19/month first-ever paid purchase.
- $25/month on later purchases after the first-purchase offer has been used.
- 25 shared advanced-tool uses per trial/subscription period.
- App owner shop has permanent unlimited access.
- Owner can create unlimited or time-limited free grants for selected shops and revoke grants.

## Important architecture
This app version is embedded in Shopify Admin. Use Shopify App Bridge ID-token **token exchange**, not a standalone OAuth callback flow. The frontend must obtain a fresh `shopify.idToken()` for each authenticated backend request. The backend must validate the ID token, exchange it for an expiring offline access token (`expiring=1`), store access and refresh tokens encrypted at rest, and refresh/rotate tokens safely.

Shopify references:
- Embedded app token exchange: https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange
- Expiring offline tokens: https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens
- Subscription mutation: https://shopify.dev/docs/api/admin-graphql/latest/mutations/appSubscriptionCreate

## D1 setup required
1. Create a Cloudflare D1 database named `genius-ai-assistant-billing`.
2. Bind it to the Worker with variable name `DB`.
3. Apply `schema.sql` to that database.
4. Add Worker secrets `SHOPIFY_API_SECRET`, `TOKEN_ENCRYPTION_KEY`, and `OWNER_SHOP_DOMAIN`. Never put secret values in GitHub or the browser.
5. Add the actual D1 database ID to `wrangler.jsonc` only after the database exists.

## Security requirements before enabling billing
- Verify Shopify ID-token signature, issuer, audience, destination, expiry, and not-before claims.
- Never trust a shop domain or owner identity supplied only by the browser.
- Identify the owner only by a server-side configured shop domain, and verify the current Shopify user is authorized to manage the app.
- Encrypt access/refresh tokens at rest using Web Crypto and a server-side key.
- Verify Shopify webhook HMAC and deduplicate webhook event IDs.
- Treat Shopify subscription status from the Admin GraphQL API/webhooks as authoritative; never unlock paid features from a frontend flag.
- Enforce the shared advanced-use counter atomically in D1.
- Do not start a paid subscription until the merchant explicitly chooses and approves the Shopify confirmation URL.

## Status
This is a database foundation only. It does not yet activate OAuth/token exchange, subscription creation, owner controls, trial enforcement, or usage metering. Do not deploy as a live billing release until the backend routes and end-to-end tests are complete.
