-- Payments of the plans. Created automatically at startup while a payment gateway is active.
CREATE TABLE IF NOT EXISTS plan_payments (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  gateway_id VARCHAR(100),
  plan_slug VARCHAR(50) NOT NULL,
  plan_name VARCHAR(120) NOT NULL,
  amount_cents INTEGER NOT NULL,
  method VARCHAR(20) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  failure_reason TEXT,
  payment_code TEXT,
  card_last4 VARCHAR(4),
  customer_name VARCHAR(255) NOT NULL,
  customer_document VARCHAR(14) NOT NULL,
  expires_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS plan_payments_org_idx ON plan_payments(organization_id);
CREATE UNIQUE INDEX IF NOT EXISTS plan_payments_gateway_idx ON plan_payments(gateway_id);
