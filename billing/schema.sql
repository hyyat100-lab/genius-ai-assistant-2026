-- Genius AI Assistant billing and access-control foundation.
-- Apply once to the Cloudflare D1 database before enabling billing routes.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS shops (
  shop_domain TEXT PRIMARY KEY,
  shopify_shop_gid TEXT,
  shop_name TEXT,
  access_token_enc TEXT,
  refresh_token_enc TEXT,
  access_token_expires_at INTEGER,
  refresh_token_expires_at INTEGER,
  granted_scopes TEXT,
  installed_at INTEGER NOT NULL,
  uninstalled_at INTEGER,
  first_paid_purchase_at INTEGER,
  first_purchase_offer_used INTEGER NOT NULL DEFAULT 0,
  trial_started_at INTEGER,
  trial_ends_at INTEGER,
  subscription_gid TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'NONE',
  subscription_plan TEXT,
  subscription_price_usd REAL,
  subscription_current_period_end INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS access_grants (
  id TEXT PRIMARY KEY,
  shop_domain TEXT NOT NULL,
  grant_type TEXT NOT NULL CHECK (grant_type IN ('UNLIMITED', 'TIME_LIMITED')),
  starts_at INTEGER NOT NULL,
  expires_at INTEGER,
  reason TEXT,
  created_by TEXT NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (shop_domain) REFERENCES shops(shop_domain)
);

CREATE INDEX IF NOT EXISTS idx_access_grants_shop_active
ON access_grants(shop_domain, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS advanced_usage (
  shop_domain TEXT NOT NULL,
  trial_or_period_key TEXT NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (shop_domain, trial_or_period_key),
  FOREIGN KEY (shop_domain) REFERENCES shops(shop_domain)
);

CREATE TABLE IF NOT EXISTS billing_events (
  event_id TEXT PRIMARY KEY,
  shop_domain TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT,
  processed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_audit_log (
  id TEXT PRIMARY KEY,
  actor_shop TEXT NOT NULL,
  action TEXT NOT NULL,
  target_shop TEXT,
  details_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_registrations (
  shop_domain TEXT NOT NULL,
  topic TEXT NOT NULL,
  webhook_id TEXT,
  registered_at INTEGER NOT NULL,
  PRIMARY KEY (shop_domain, topic),
  FOREIGN KEY (shop_domain) REFERENCES shops(shop_domain)
);

CREATE INDEX IF NOT EXISTS idx_billing_events_shop_type
ON billing_events(shop_domain, event_type, processed_at);

CREATE INDEX IF NOT EXISTS idx_shops_subscription_status
ON shops(subscription_status, subscription_current_period_end);
