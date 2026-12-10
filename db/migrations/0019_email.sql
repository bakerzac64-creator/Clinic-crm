-- Email sending through Amazon SES (Sydney).
--
-- Tendwise sends from its own verified domain (EMAIL_FROM_ADDRESS) with the
-- clinic's name as the display name and the clinic's own address as Reply-To,
-- so replies go straight to the clinic. Bounces and complaints come back from
-- SES through SNS and land in email_suppressions; the client's email is marked
-- invalid so nobody keeps writing to a dead address.

-- One row per clinic. Without a row, the clinic name is the from-name and
-- there is no Reply-To.
CREATE TABLE email_settings (
  clinic_id      uuid PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  from_name      text CHECK (char_length(from_name) <= 80),
  reply_to       text CHECK (char_length(reply_to) <= 200),
  -- Spam Act: every email says who sent it and how to reach them (phone, address or website).
  contact_line   text CHECK (char_length(contact_line) <= 200),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER email_settings_updated_at BEFORE UPDATE ON email_settings FOR EACH ROW EXECUTE FUNCTION set_updated_at();
GRANT SELECT, INSERT, UPDATE, DELETE ON email_settings TO crm_app;
ALTER TABLE email_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON email_settings
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());

-- Addresses this clinic must not email: hard bounces and spam complaints.
-- Unsubscribes are consents, not suppressions, because a person can opt back in.
CREATE TABLE email_suppressions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  email       text NOT NULL CHECK (email = lower(email)),
  reason      text NOT NULL CHECK (reason IN ('bounce','complaint')),
  detail      text CHECK (char_length(detail) <= 300),
  message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  cleared_at  timestamptz,
  cleared_by  uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX email_suppressions_active_uq ON email_suppressions (clinic_id, email) WHERE cleared_at IS NULL;
GRANT SELECT, INSERT, UPDATE ON email_suppressions TO crm_app;
ALTER TABLE email_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_suppressions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON email_suppressions
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());

-- The client's email bounced or they marked us as spam. Cleared when staff change the address.
ALTER TABLE clients
  ADD COLUMN email_invalid_at     timestamptz,
  ADD COLUMN email_invalid_reason text CHECK (char_length(email_invalid_reason) <= 200);

CREATE OR REPLACE FUNCTION clients_email_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF lower(coalesce(NEW.email, '')) IS DISTINCT FROM lower(coalesce(OLD.email, '')) THEN
    NEW.email_invalid_at := NULL;
    NEW.email_invalid_reason := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER clients_email_changed BEFORE UPDATE OF email ON clients FOR EACH ROW EXECUTE FUNCTION clients_email_changed();

-- Which address an email actually went to (the client's email can change later).
ALTER TABLE messages ADD COLUMN to_address text;
CREATE INDEX messages_due_idx ON messages (clinic_id, scheduled_for) WHERE status = 'queued' AND automation_run_id IS NOT NULL;

-- Opt-outs from a spam complaint are recorded as consents too.
ALTER TABLE consents DROP CONSTRAINT consents_captured_via_check;
ALTER TABLE consents ADD CONSTRAINT consents_captured_via_check
  CHECK (captured_via IN ('form','import','verbal','sms_reply','unsubscribe_link','staff','email_complaint'));
