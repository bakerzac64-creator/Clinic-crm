-- AI text-back, phase 2: missed-call text-back.
--
-- The clinic sets its phone to forward unanswered, busy or unreachable calls
-- to its Tendwise number (a Twilio number). When a call arrives there we play
-- a short greeting, take a voicemail, and text the caller straight away.

ALTER TABLE textback_settings
  ADD COLUMN missed_calls_enabled boolean NOT NULL DEFAULT false,
  -- The clinic's Tendwise number, E.164 (+61…). Calls forwarded here count as missed.
  ADD COLUMN forward_number text CHECK (forward_number ~ '^\+61[0-9]{9}$'),
  -- Secret part of the voice webhook URLs.
  ADD COLUMN voice_token text UNIQUE DEFAULT encode(gen_random_bytes(16), 'hex');
UPDATE textback_settings SET voice_token = encode(gen_random_bytes(16), 'hex') WHERE voice_token IS NULL;

-- Some numbers (family, suppliers, regulars) should never get an automatic text.
ALTER TABLE clients ADD COLUMN no_auto_text boolean NOT NULL DEFAULT false;

-- One row per forwarded call.
--   texted      the caller got the missed-call text
--   known       existing client: a plain "we'll call you back" text
--   no_text     on the clinic's no-auto-text list, or already texted in the last 24 hours
--   opted_out   they replied STOP before
--   private     number withheld, so no text possible
--   landline    not a mobile, so no text possible
--   off         missed-call texts are switched off
CREATE TABLE missed_calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id        uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  call_sid         text NOT NULL,
  from_e164        text,
  client_id        uuid REFERENCES clients(id) ON DELETE SET NULL,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,
  outcome          text NOT NULL CHECK (outcome IN ('texted','known','no_text','opted_out','private','landline','off')),
  recording_sid    text,
  recording_seconds int,
  voicemail_text   text CHECK (char_length(voicemail_text) <= 2000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, call_sid)
);
CREATE INDEX missed_calls_clinic_idx ON missed_calls (clinic_id, created_at DESC);
CREATE TRIGGER missed_calls_updated_at BEFORE UPDATE ON missed_calls FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON missed_calls TO crm_app;
ALTER TABLE missed_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE missed_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON missed_calls
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());

-- Voice webhook token → its clinic (the webhook has no session).
GRANT SELECT ON textback_settings TO crm_platform_reader;
CREATE POLICY platform_reader ON textback_settings FOR SELECT TO crm_platform_reader USING (true);
CREATE OR REPLACE FUNCTION clinic_id_for_voice_token(p_token text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.clinic_id FROM textback_settings t JOIN clinics c ON c.id = t.clinic_id
  WHERE t.voice_token = p_token AND c.status <> 'closed'
$$;
REVOKE ALL ON FUNCTION clinic_id_for_voice_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clinic_id_for_voice_token(text) TO crm_app;
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION clinic_id_for_voice_token(text) OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
