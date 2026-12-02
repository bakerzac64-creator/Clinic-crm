-- Parking directions, and monthly figures from the booking system's summary email.

-- Short "where to park" text added to booking confirmations and reminders.
ALTER TABLE locations
  ADD COLUMN parking text CHECK (char_length(parking) <= 200);

-- One row per clinic per month per source: the clinic's own monthly KPIs as
-- the booking system reports them (e.g. Fresha's "Monthly summary" email),
-- used as a baseline. Aggregate figures only, no client details.
CREATE TABLE monthly_summaries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id         uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  source            text NOT NULL DEFAULT 'fresha',
  month             date NOT NULL CHECK (extract(day FROM month) = 1),
  sales_cents       bigint,
  appointments      int,
  avg_sale_cents    int,
  occupancy         numeric(5,4),          -- 0.24 = 24%
  clients           int,
  new_clients       int,
  returning_clients int,
  sales_by_channel  jsonb NOT NULL DEFAULT '{}',  -- {"Offline": 851500, ...} in cents
  new_by_source     jsonb NOT NULL DEFAULT '{}',  -- {"Offline": 13, ...}
  -- Change on the month before, as the summary states it: {"sales": -0.008, ...}
  changes           jsonb NOT NULL DEFAULT '{}',
  created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, source, month)
);
CREATE TRIGGER monthly_summaries_updated_at BEFORE UPDATE ON monthly_summaries FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON monthly_summaries TO crm_app;
ALTER TABLE monthly_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE monthly_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON monthly_summaries
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());
