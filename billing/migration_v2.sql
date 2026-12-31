-- Billing runtime migration v2: webhook registration idempotency.
PRAGMA foreign_keys = ON;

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
