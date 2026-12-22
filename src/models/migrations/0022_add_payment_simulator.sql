-- Simulated payment gateway and simulated service invoices (development only, no fiscal value).
-- Created automatically at startup when PAYMENT_SIMULATOR_ENABLED=true.
CREATE TABLE IF NOT EXISTS simulated_payments (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  gateway_id VARCHAR(64) NOT NULL,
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
  reject_invoice BOOLEAN NOT NULL DEFAULT false,
  expires_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS simulated_payments_org_idx ON simulated_payments(organization_id);

CREATE TABLE IF NOT EXISTS simulated_invoices (
  id SERIAL PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES simulated_payments(id) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL,
  verification_code VARCHAR(20),
  rejection_reason TEXT,
  customer_name VARCHAR(255) NOT NULL,
  customer_document VARCHAR(14) NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  iss_rate_bps INTEGER NOT NULL,
  iss_amount_cents INTEGER NOT NULL,
  issued_at TIMESTAMPTZ,
  canceled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS simulated_invoices_payment_idx ON simulated_invoices(payment_id);
CREATE INDEX IF NOT EXISTS simulated_invoices_org_idx ON simulated_invoices(organization_id);
