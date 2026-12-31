const API_VERSION = "2026-04";
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";
const OFFLINE_TOKEN_TYPE = "urn:shopify:params:oauth:token-type:offline-access-token";
const ONLINE_TOKEN_TYPE = "urn:shopify:params:oauth:token-type:online-access-token";
const encoder = new TextEncoder();

function b64urlDecode(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}
function b64urlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function safeShopDomain(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(value);
}
function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers });
}
function requiredEnv(env) {
  return env.SHOPIFY_API_KEY && env.SHOPIFY_API_SECRET && env.TOKEN_ENCRYPTION_KEY && env.BILLING_DB;
}
async function verifyIdToken(token, env) {
  if (!env.SHOPIFY_API_SECRET || !env.SHOPIFY_API_KEY) throw new Error("Shopify authentication secrets are not configured.");
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error("Invalid Shopify session token.");
  const parts = token.split(".");
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  if (header.alg !== "HS256") throw new Error("Unsupported Shopify session token algorithm.");
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.SHOPIFY_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signatureValid = await crypto.subtle.verify("HMAC", key, b64urlDecode(parts[2]), encoder.encode(parts[0] + "." + parts[1]));
  const now = Math.floor(Date.now() / 1000);
  if (!signatureValid || !claims.exp || claims.exp <= now || (claims.nbf && claims.nbf > now + 5) || claims.aud !== env.SHOPIFY_API_KEY) {
    throw new Error("Shopify session token is invalid or expired.");
  }
  let shop;
  try {
    const dest = new URL(claims.dest);
    const issuer = new URL(claims.iss);
    shop = dest.hostname.toLowerCase();
    if (dest.protocol !== "https:" || issuer.protocol !== "https:" || issuer.hostname.toLowerCase() !== shop || issuer.pathname !== "/admin" || !safeShopDomain(shop)) throw new Error("Invalid Shopify token destination.");
  } catch {
    throw new Error("Invalid Shopify session token claims.");
  }
  return { claims, shop };
}
async function exchangeToken(shop, idToken, requestedTokenType, env) {
  const response = await fetch("https://" + shop + "/admin/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.SHOPIFY_API_KEY,
      client_secret: env.SHOPIFY_API_SECRET,
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: idToken,
      subject_token_type: ID_TOKEN_TYPE,
      requested_token_type: requestedTokenType,
      ...(requestedTokenType === OFFLINE_TOKEN_TYPE ? { expiring: "1" } : {})
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error("Shopify token exchange failed.");
  return data;
}
async function encryptionKey(env) {
  const raw = Uint8Array.from(atob(env.TOKEN_ENCRYPTION_KEY), c => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encryptToken(value, env) {
  const key = await encryptionKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(value));
  return b64urlEncode(iv) + "." + b64urlEncode(new Uint8Array(ciphertext));
}
async function decryptToken(value, env) {
  if (!value) return null;
  const [ivPart, cipherPart] = value.split(".");
  const key = await encryptionKey(env);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlDecode(ivPart) }, key, b64urlDecode(cipherPart));
  return new TextDecoder().decode(plaintext);
}
async function authenticate(request, env, needOwnerIdentity = false) {
  const token = request.headers.get("Authorization")?.replace(/^Bearer\\s+/i, "");
  const { claims, shop } = await verifyIdToken(token, env);
  const now = Math.floor(Date.now() / 1000);
  let row = await env.BILLING_DB.prepare("SELECT * FROM shops WHERE shop_domain=?").bind(shop).first();
  let accessToken = row?.access_token_enc ? await decryptToken(row.access_token_enc, env) : null;
  if (!accessToken || !row.access_token_expires_at || row.access_token_expires_at <= now + 300) {
    let offline;
    if (row?.refresh_token_enc && row.refresh_token_expires_at > now + 60) {
      const refreshToken = await decryptToken(row.refresh_token_enc, env);
      const response = await fetch("https://" + shop + "/admin/oauth/access_token", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: env.SHOPIFY_API_KEY, client_secret: env.SHOPIFY_API_SECRET, grant_type: "refresh_token", refresh_token: refreshToken })
      });
      offline = await response.json().catch(() => ({}));
      if (!response.ok || !offline.access_token) throw new Error("Shopify offline token refresh failed.");
    } else {
      offline = await exchangeToken(shop, token, OFFLINE_TOKEN_TYPE, env);
    }
    accessToken = offline.access_token;
    const encryptedAccess = await encryptToken(accessToken, env);
    const encryptedRefresh = offline.refresh_token ? await encryptToken(offline.refresh_token, env) : row?.refresh_token_enc || null;
    const accessExpires = now + Number(offline.expires_in || 3600);
    const refreshExpires = offline.refresh_token_expires_in ? now + Number(offline.refresh_token_expires_in) : row?.refresh_token_expires_at || null;
    await env.BILLING_DB.prepare(`
      INSERT INTO shops (shop_domain, access_token_enc, refresh_token_enc, access_token_expires_at,
        refresh_token_expires_at, granted_scopes, installed_at, trial_started_at, trial_ends_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shop_domain) DO UPDATE SET access_token_enc=excluded.access_token_enc,
        refresh_token_enc=excluded.refresh_token_enc, access_token_expires_at=excluded.access_token_expires_at,
        refresh_token_expires_at=excluded.refresh_token_expires_at, granted_scopes=excluded.granted_scopes,
        updated_at=excluded.updated_at
    `).bind(shop, encryptedAccess, encryptedRefresh, accessExpires, refreshExpires,
      offline.scope || row?.granted_scopes || "", now, now, now + 3 * 86400, now).run();
  } else if (!row) {
    throw new Error("Shop session initialization failed.");
  }
  let onlineUser = {};
  if (needOwnerIdentity) {
    const online = await exchangeToken(shop, token, ONLINE_TOKEN_TYPE, env);
    onlineUser = online.associated_user || {};
  }
  return { shop, claims, onlineUser, accessToken };
}
async function adminGraphql(shop, accessToken, query, variables = {}) {
  const response = await fetch("https://" + shop + "/admin/api/" + API_VERSION + "/graphql.json", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
    body: JSON.stringify({ query, variables })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.errors?.length) throw new Error("Shopify Admin API request failed.");
  return data.data;
}
async function accessState(shop, env) {
  const now = Math.floor(Date.now() / 1000);
  if (safeShopDomain(String(env.OWNER_SHOP_DOMAIN || "").toLowerCase()) &&
      shop === String(env.OWNER_SHOP_DOMAIN).toLowerCase()) return { access: "OWNER", remaining: null };
  const row = await env.BILLING_DB.prepare("SELECT * FROM shops WHERE shop_domain=?").bind(shop).first();
  if (!row) return { access: "TRIAL", trialStartedAt: now, trialEndsAt: now + 3 * 86400, remaining: 25 };
  const grant = await env.BILLING_DB.prepare(`
    SELECT id, grant_type, expires_at FROM access_grants
    WHERE shop_domain=? AND revoked_at IS NULL AND starts_at<=?
      AND (expires_at IS NULL OR expires_at>?)
    ORDER BY created_at DESC LIMIT 1
  `).bind(shop, now, now).first();
  if (grant) return { access: "GRANTED", grant, remaining: null };
  const trialActive = row.trial_ends_at && row.trial_ends_at > now;
  const paidActive = row.subscription_status === "ACTIVE" &&
    (!row.subscription_current_period_end || row.subscription_current_period_end > now);
  if (paidActive) return { access: "PREMIUM", remaining: null };
  if (trialActive) {
    const usage = await env.BILLING_DB.prepare("SELECT used_count FROM advanced_usage WHERE shop_domain=? AND trial_or_period_key=?").bind(shop, "trial").first();
    return { access: "TRIAL", trialStartedAt: row.trial_started_at, trialEndsAt: row.trial_ends_at, remaining: Math.max(0, 25 - (usage?.used_count || 0)) };
  }
  return { access: "LOCKED", remaining: 0 };
}
async function consumeAdvancedUse(shop, env) {
  const now = Math.floor(Date.now() / 1000);
  if (safeShopDomain(String(env.OWNER_SHOP_DOMAIN || "").toLowerCase()) &&
      shop === String(env.OWNER_SHOP_DOMAIN).toLowerCase()) return { allowed: true, access: "OWNER", remaining: null };
  const row = await env.BILLING_DB.prepare("SELECT trial_started_at, trial_ends_at, subscription_status, subscription_current_period_end FROM shops WHERE shop_domain=?").bind(shop).first();
  if (!row) return { allowed: false, reason: "TRIAL_NOT_INITIALIZED" };
  const grant = await env.BILLING_DB.prepare("SELECT id FROM access_grants WHERE shop_domain=? AND revoked_at IS NULL AND starts_at<=? AND (expires_at IS NULL OR expires_at>?) LIMIT 1").bind(shop, now, now).first();
  if (grant) return { allowed: true, access: "GRANTED", remaining: null };
  const paid = row.subscription_status === "ACTIVE" && (!row.subscription_current_period_end || row.subscription_current_period_end > now);
  const trial = row.trial_ends_at && row.trial_ends_at > now;
  if (paid) return { allowed: true, access: "PREMIUM", remaining: null };
  if (!trial) return { allowed: false, reason: "TRIAL_EXPIRED", remaining: 0 };
  const periodKey = "trial";
  await env.BILLING_DB.prepare("INSERT INTO advanced_usage (shop_domain, trial_or_period_key, used_count, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT(shop_domain, trial_or_period_key) DO NOTHING").bind(shop, periodKey, now).run();
  const result = await env.BILLING_DB.prepare("UPDATE advanced_usage SET used_count=used_count+1, updated_at=? WHERE shop_domain=? AND trial_or_period_key=? AND used_count<25").bind(now, shop, periodKey).run();
  if (!result.meta?.changes) return { allowed: false, reason: "TRIAL_QUOTA_EXHAUSTED", remaining: 0 };
  const used = await env.BILLING_DB.prepare("SELECT used_count FROM advanced_usage WHERE shop_domain=? AND trial_or_period_key=?").bind(shop, periodKey).first();
  return { allowed: true, access: "TRIAL", remaining: Math.max(0, 25 - (used?.used_count || 0)) };
}
async function createSubscription(auth, request, env) {
  const state = await accessState(auth.shop, env);
  if (state.access === "GRANTED" || state.access === "PREMIUM" || state.access === "OWNER") return json({ error: "This store already has premium access." }, 409);
  const row = await env.BILLING_DB.prepare("SELECT first_paid_purchase_at, first_purchase_offer_used FROM shops WHERE shop_domain=?").bind(auth.shop).first();
  const firstPurchase = !row?.first_paid_purchase_at && !row?.first_purchase_offer_used;
  const amount = firstPurchase ? 19 : 25;
  const remainingTrialDays = state.access === "TRIAL" && state.trialEndsAt
    ? Math.max(0, Math.ceil((state.trialEndsAt - Math.floor(Date.now() / 1000)) / 86400))
    : 0;
  const returnUrl = env.SHOPIFY_APP_URL || new URL(request.url).origin + "/?billing=return";
  const mutation = `mutation CreateSubscription($name: String!, $returnUrl: URL!, $trialDays: Int!, $test: Boolean!, $lineItems: [AppSubscriptionLineItemInput!]!) {
    appSubscriptionCreate(name: $name, returnUrl: $returnUrl, trialDays: $trialDays, test: $test, lineItems: $lineItems) {
      appSubscription { id status name trialDays }
      confirmationUrl
      userErrors { field message }
    }
  }`;
  const data = await adminGraphql(auth.shop, auth.accessToken, mutation, {
    name: "Genius AI Assistant Premium",
    returnUrl,
    trialDays: remainingTrialDays,
    test: String(env.SHOPIFY_BILLING_TEST_MODE).toLowerCase() === "true",
    lineItems: [{ plan: { appRecurringPricingDetails: { price: { amount, currencyCode: "USD" }, interval: "EVERY_30_DAYS" } } }]
  });
  const result = data?.appSubscriptionCreate;
  if (!result || result.userErrors?.length || !result.confirmationUrl || !result.appSubscription?.id) {
    return json({ error: result?.userErrors?.[0]?.message || "Shopify could not create the subscription." }, 400);
  }
  await env.BILLING_DB.prepare(`
    UPDATE shops SET subscription_gid=?, subscription_status='PENDING',
      subscription_plan='PREMIUM', subscription_price_usd=?, updated_at=? WHERE shop_domain=?
  `).bind(result.appSubscription.id, amount, Math.floor(Date.now() / 1000), auth.shop).run();
  return json({ confirmationUrl: result.confirmationUrl, amount, currency: "USD", firstPurchaseOffer: firstPurchase });
}
async function ownerAuth(auth, env) {
  const ownerShop = String(env.OWNER_SHOP_DOMAIN || "").toLowerCase();
  if (!safeShopDomain(ownerShop) || auth.shop !== ownerShop || auth.onlineUser.account_owner !== true) {
    throw new Error("Only the verified Shopify account owner can manage free-access grants.");
  }
}
async function createGrant(auth, body, env) {
  await ownerAuth(auth, env);
  const target = String(body.shopDomain || "").trim().toLowerCase();
  const type = body.grantType === "TIME_LIMITED" ? "TIME_LIMITED" : body.grantType === "UNLIMITED" ? "UNLIMITED" : "";
  const days = Number(body.days);
  if (!safeShopDomain(target) || !type || (type === "TIME_LIMITED" && (!Number.isInteger(days) || days < 1 || days > 3650))) {
    return json({ error: "Enter a valid myshopify.com store and grant duration." }, 400);
  }
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = type === "TIME_LIMITED" ? now + days * 86400 : null;
  await env.BILLING_DB.prepare(`
    INSERT INTO shops (shop_domain, installed_at, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(shop_domain) DO NOTHING
  `).bind(target, now, now).run();
  const id = crypto.randomUUID();
  await env.BILLING_DB.prepare(`
    INSERT INTO access_grants (id, shop_domain, grant_type, starts_at, expires_at, reason, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, target, type, now, expiresAt, String(body.reason || "").slice(0, 300), auth.shop, now).run();
  await env.BILLING_DB.prepare("INSERT INTO owner_audit_log (id, actor_shop, action, target_shop, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), auth.shop, "GRANT_ACCESS", target, JSON.stringify({ id, type, expiresAt }), now).run();
  return json({ success: true, grantId: id, shopDomain: target, grantType: type, expiresAt });
}
async function revokeGrant(auth, body, env) {
  await ownerAuth(auth, env);
  const id = String(body.grantId || "");
  const now = Math.floor(Date.now() / 1000);
  const result = await env.BILLING_DB.prepare("UPDATE access_grants SET revoked_at=?, revoked_by=? WHERE id=? AND revoked_at IS NULL")
    .bind(now, auth.shop, id).run();
  if (!result.meta?.changes) return json({ error: "Active grant not found." }, 404);
  await env.BILLING_DB.prepare("INSERT INTO owner_audit_log (id, actor_shop, action, target_shop, details_json, created_at) SELECT ?, ?, 'REVOKE_ACCESS', shop_domain, ?, ? FROM access_grants WHERE id=?")
    .bind(crypto.randomUUID(), auth.shop, JSON.stringify({ grantId: id }), now, id).run();
  return json({ success: true });
}
async function verifyWebhook(request, rawBody, env) {
  if (!env.SHOPIFY_API_SECRET) return false;
  const supplied = request.headers.get("X-Shopify-Hmac-Sha256") || "";
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.SHOPIFY_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody)));
  const expected = btoa(String.fromCharCode(...digest));
  if (expected.length !== supplied.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return mismatch === 0;
}
async function handleWebhook(request, env, topic) {
  const rawBody = await request.text();
  if (!await verifyWebhook(request, rawBody, env)) return json({ error: "Invalid webhook signature." }, 401);
  const shop = (request.headers.get("X-Shopify-Shop-Domain") || "").toLowerCase();
  const eventId = request.headers.get("X-Shopify-Webhook-Id") || "";
  if (!safeShopDomain(shop) || !eventId || request.headers.get("X-Shopify-Topic") !== topic) return json({ error: "Invalid webhook metadata." }, 400);
  let payload;
  try { payload = JSON.parse(rawBody); } catch { return json({ error: "Invalid webhook JSON." }, 400); }
  const now = Math.floor(Date.now() / 1000);
  const inserted = await env.BILLING_DB.prepare("INSERT OR IGNORE INTO billing_events (event_id, shop_domain, event_type, payload_json, processed_at) VALUES (?, ?, ?, ?, ?)")
    .bind(eventId, shop, topic, rawBody.slice(0, 50000), now).run();
  if (!inserted.meta?.changes) return json({ success: true, duplicate: true });
  if (topic === "app_subscriptions/update") {
    const subscription = payload.app_subscription || payload;
    const status = String(subscription.status || "UNKNOWN").toUpperCase();
    const gid = subscription.admin_graphql_api_id || subscription.id || null;
    const periodEnd = subscription.current_period_end ? Math.floor(new Date(subscription.current_period_end).getTime() / 1000) : null;
    await env.BILLING_DB.prepare(`
      UPDATE shops SET subscription_gid=COALESCE(?, subscription_gid), subscription_status=?,
        subscription_current_period_end=?, first_paid_purchase_at=CASE
          WHEN ?='ACTIVE' AND first_paid_purchase_at IS NULL THEN ?
          ELSE first_paid_purchase_at END,
        first_purchase_offer_used=CASE WHEN ?='ACTIVE' THEN 1 ELSE first_purchase_offer_used END,
        updated_at=? WHERE shop_domain=?
    `).bind(gid, status, periodEnd, status, now, status, now, shop).run();
  } else if (topic === "app/uninstalled") {
    await env.BILLING_DB.prepare("UPDATE shops SET access_token_enc=NULL, refresh_token_enc=NULL, subscription_status='CANCELLED', uninstalled_at=?, updated_at=? WHERE shop_domain=?")
      .bind(now, now, shop).run();
    await env.BILLING_DB.prepare("DELETE FROM webhook_registrations WHERE shop_domain=?").bind(shop).run();
  }
  return json({ success: true });
}

async function registerLifecycleWebhooks(auth, env) {
  const endpoint = env.SHOPIFY_APP_URL || "";
  if (!endpoint.startsWith("https://")) return;
  const topics = [
    ["APP_SUBSCRIPTIONS_UPDATE", "app_subscriptions/update", endpoint + "/api/webhooks/app-subscriptions-update"],
    ["APP_UNINSTALLED", "app/uninstalled", endpoint + "/api/webhooks/app-uninstalled"]
  ];
  const query = `mutation RegisterWebhook($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
      webhookSubscription { id }
      userErrors { field message }
    }
  }`;
  for (const [topic, dbTopic, uri] of topics) {
    const saved = await env.BILLING_DB.prepare("SELECT webhook_id FROM webhook_registrations WHERE shop_domain=? AND topic=?").bind(auth.shop, dbTopic).first();
    if (saved?.webhook_id) continue;
    const data = await adminGraphql(auth.shop, auth.accessToken, query, {
      topic, webhookSubscription: { uri, format: "JSON" }
    });
    const result = data?.webhookSubscriptionCreate;
    if (result?.userErrors?.length || !result?.webhookSubscription?.id) {
      throw new Error("Shopify webhook registration failed: " + (result?.userErrors?.[0]?.message || "No webhook ID returned."));
    }
    await env.BILLING_DB.prepare("INSERT OR REPLACE INTO webhook_registrations (shop_domain, topic, webhook_id, registered_at) VALUES (?, ?, ?, ?)").bind(auth.shop, dbTopic, result.webhookSubscription.id, Math.floor(Date.now()/1000)).run();
  }
}
export async function handleBillingRequest(request, env, corsHeaders = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const webhookTopics = {
    "/api/webhooks/app-subscriptions-update": "app_subscriptions/update",
    "/api/webhooks/app-uninstalled": "app/uninstalled"
  };
  if (webhookTopics[path] && request.method === "POST") return handleWebhook(request, env, webhookTopics[path]);
  if (!path.startsWith("/api/")) return null;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (!requiredEnv(env)) return json({ error: "Billing setup is incomplete. Configure Shopify credentials, token encryption key and D1 binding." }, 503, corsHeaders);
  if (request.method !== "GET" && request.method !== "POST") return json({ error: "Method not allowed." }, 405, corsHeaders);
  let auth;
  try {
    auth = await authenticate(request, env, path.startsWith("/api/owner/"));
  } catch (error) {
    const response = json({ error: error.message || "Shopify authentication failed." }, 401, {
      ...corsHeaders,
      "X-Shopify-Retry-Invalid-Session-Request": "1"
    });
    return response;
  }
  if (path === "/api/session" && request.method === "GET") {
    if (env.SHOPIFY_APP_URL) {
      try { await registerLifecycleWebhooks(auth, env); } catch (error) {
        return json({ error: error.message || "Webhook setup failed." }, 502, corsHeaders);
      }
    }
    const state = await accessState(auth.shop, env);
    return json({ shop: auth.shop, access: state.access, trialStartedAt: state.trialStartedAt || null,
      trialEndsAt: state.trialEndsAt || null, advancedUsesRemaining: state.remaining }, 200, corsHeaders);
  }
  if (path === "/api/usage/consume" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const allowedTools = String(env.ADVANCED_TOOL_IDS || "").split(",").map(x => x.trim()).filter(Boolean);
    if (!allowedTools.includes(String(body.tool || ""))) return json({ allowed: true, metered: false }, 200, corsHeaders);
    const result = await consumeAdvancedUse(auth.shop, env);
    return json(result, result.allowed ? 200 : 402, corsHeaders);
  }
  if (path === "/api/billing/create" && request.method === "POST") {
    return createSubscription(auth, request, env);
  }
  if (path === "/api/billing/status" && request.method === "GET") {
    return json(await accessState(auth.shop, env), 200, corsHeaders);
  }
  if (path === "/api/owner/grants" && request.method === "GET") {
    await ownerAuth(auth, env);
    const rows = await env.BILLING_DB.prepare("SELECT id, shop_domain, grant_type, starts_at, expires_at, reason, created_at FROM access_grants WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 200").all();
    return json({ grants: rows.results || [] }, 200, corsHeaders);
  }
  if (path === "/api/owner/grants" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    return createGrant(auth, body, env);
  }
  if (path === "/api/owner/grants/revoke" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    return revokeGrant(auth, body, env);
  }
  return json({ error: "Billing endpoint not found." }, 404, corsHeaders);
}
