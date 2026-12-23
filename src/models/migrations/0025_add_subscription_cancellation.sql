-- Cancellation asked for by the customer. Applied by the server at startup (ensureSchema)
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS canceled_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancel_reason VARCHAR(500);

-- One open charge per account: two simultaneous purchases must not charge twice
UPDATE plan_payments p SET status = 'canceled', updated_at = NOW()
  WHERE p.status = 'pending'
    AND EXISTS (SELECT 1 FROM plan_payments n WHERE n.organization_id = p.organization_id AND n.status = 'pending' AND n.id > p.id);
CREATE UNIQUE INDEX IF NOT EXISTS plan_payments_one_pending_idx ON plan_payments(organization_id) WHERE status = 'pending';
