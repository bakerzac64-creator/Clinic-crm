-- Card payments from the clinic's EFTPOS machine or payment provider.
--
-- Every route lands here the same way: a CSV export from the bank's merchant
-- portal (NAB, Westpac, CBA, ANZ), Tyro, Square, Zeller or Fresha today, and
-- live links (Square webhooks, Stripe Terminal, Tyro, Linkly for bank
-- terminals) later. Each payment is matched to the client and appointment it
-- paid for; the ones that can't be matched wait on the Payments page.
--
-- Never stores a card number: only the card type and the last 4 digits.

CREATE TABLE payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id      uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  provider       text NOT NULL CHECK (provider IN ('nab','westpac','cba','anz','tyro','square','stripe','zeller','smartpay','fresha','other')),
  -- How it arrived: an uploaded export, or a live link.
  via            text NOT NULL DEFAULT 'csv' CHECK (via IN ('csv','live')),
  -- The provider's transaction reference, or a fingerprint when the export has none.
  external_id    text NOT NULL,
  paid_at        timestamptz NOT NULL,
  -- Refunds are negative.
  amount_cents   int NOT NULL,
  kind           text NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','refund')),
  card_type      text CHECK (char_length(card_type) <= 40),
  card_last4     text CHECK (card_last4 ~ '^[0-9]{4}$'),
  terminal       text CHECK (char_length(terminal) <= 60),
  client_id      uuid REFERENCES clients(id) ON DELETE SET NULL,
  booking_id     uuid REFERENCES bookings(id) ON DELETE SET NULL,
  pack_purchase_id uuid REFERENCES pack_purchases(id) ON DELETE SET NULL,
  -- auto: matched by time and amount; manual: a person picked it; ignored: not a client payment; NULL: waiting.
  matched        text CHECK (matched IN ('auto','manual','ignored')),
  matched_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  import_job_id  uuid REFERENCES import_jobs(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, provider, external_id)
);
CREATE INDEX payments_time_idx ON payments (clinic_id, paid_at DESC);
CREATE INDEX payments_client_idx ON payments (client_id, paid_at DESC);
CREATE INDEX payments_unmatched_idx ON payments (clinic_id, paid_at) WHERE matched IS NULL;
CREATE TRIGGER payments_updated_at BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON payments TO crm_app;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payments
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());

ALTER TABLE import_jobs DROP CONSTRAINT import_jobs_kind_check;
ALTER TABLE import_jobs ADD CONSTRAINT import_jobs_kind_check
  CHECK (kind IN ('fresha_clients','fresha_appointments','payments'));

-- Live payment links get their own integration rows when they are built.
ALTER TABLE integrations DROP CONSTRAINT integrations_type_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_type_check
  CHECK (type IN ('fresha','cliniko','mindbody','nookal','twilio','google','ses','mobile_message',
                  'square','stripe','tyro','zeller','linkly'));
