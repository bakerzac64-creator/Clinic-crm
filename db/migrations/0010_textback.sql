-- AI text-back, phase 1: an instant SMS reply to new website enquiries.
--
-- The AI answers only from FAQ cards the clinic has approved, pushes to the
-- booking link, and hands over to staff for anything clinical, a complaint or
-- a request for a person. Every message lives in `messages` like any other,
-- grouped into one conversation per person.

-- Each clinic connects its own Mobile Message account (the clinic pays for its
-- texts; Tendwise doesn't resell SMS). Credentials are encrypted in the app.
ALTER TABLE integrations DROP CONSTRAINT integrations_type_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_type_check
  CHECK (type IN ('fresha','cliniko','mindbody','nookal','twilio','google','ses','mobile_message'));
-- Secret part of the webhook URL the SMS provider posts replies to.
ALTER TABLE integrations ADD COLUMN webhook_token text UNIQUE;

-- “Text me a reply to this enquiry” on the website form: its own purpose, so it
-- is never mistaken for marketing consent.
ALTER TABLE consents DROP CONSTRAINT consents_purpose_check;
ALTER TABLE consents ADD CONSTRAINT consents_purpose_check
  CHECK (purpose IN ('marketing','transactional','enquiry_call','enquiry_sms'));

-- One row per clinic. Off until the owner switches it on.
CREATE TABLE textback_settings (
  clinic_id     uuid PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  -- How the clinic signs its texts, e.g. "the team at Hyperbaric O2 Health".
  sign_off      text CHECK (char_length(sign_off) <= 80),
  -- Plain-words opening hours the AI may quote.
  hours_text    text CHECK (char_length(hours_text) <= 200),
  updated_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER textback_settings_updated_at BEFORE UPDATE ON textback_settings FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Questions and answers the AI may use. Only approved cards are ever shown to
-- the AI; editing an answer clears its approval.
CREATE TABLE faq_cards (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id    uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  question     text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 200),
  answer       text NOT NULL CHECK (char_length(answer) BETWEEN 1 AND 600),
  position     int NOT NULL DEFAULT 0,
  approved_at  timestamptz,
  approved_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX faq_cards_clinic_idx ON faq_cards (clinic_id, position);
CREATE TRIGGER faq_cards_updated_at BEFORE UPDATE ON faq_cards FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One SMS conversation per person at a time.
--   ai       the AI replies to their texts
--   handoff  waiting for staff (clinical question, complaint, asked for a person …)
--   closed   they opted out, or staff closed it
CREATE TABLE conversations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id             uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id             uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  lead_id               uuid REFERENCES leads(id) ON DELETE SET NULL,
  trigger               text NOT NULL CHECK (trigger IN ('enquiry','missed_call','inbound')),
  status                text NOT NULL DEFAULT 'ai' CHECK (status IN ('ai','handoff','closed')),
  handoff_reason        text,
  -- A staff reply silences the AI on this conversation until then.
  ai_paused_until       timestamptz,
  booking_link_sent_at  timestamptz,
  last_inbound_at       timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX conversations_one_open_idx ON conversations (client_id) WHERE status <> 'closed';
CREATE INDEX conversations_clinic_idx ON conversations (clinic_id, updated_at DESC);
CREATE TRIGGER conversations_updated_at BEFORE UPDATE ON conversations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE messages
  ADD COLUMN conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  -- Who wrote it: the AI, a staff member, an automation recipe, or the client.
  ADD COLUMN author text CHECK (author IN ('ai','staff','automation','client')),
  ADD COLUMN author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN error text;
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX messages_provider_idx ON messages (clinic_id, provider_id) WHERE provider_id IS NOT NULL;

-- Tenant isolation, same as every clinic table.
GRANT SELECT, INSERT, UPDATE, DELETE ON textback_settings, faq_cards, conversations TO crm_app;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['textback_settings','faq_cards','conversations']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                     USING (clinic_id = app_clinic_id())
                     WITH CHECK (clinic_id = app_clinic_id())$p$, t);
  END LOOP;
END $$;

-- SMS webhook token → its clinic. The app role can't read other clinics' rows,
-- so the webhook (which has no session) looks the clinic up through this.
CREATE OR REPLACE FUNCTION clinic_id_for_sms_webhook(p_token text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT i.clinic_id FROM integrations i JOIN clinics c ON c.id = i.clinic_id
  WHERE i.webhook_token = p_token AND i.type = 'mobile_message' AND c.status <> 'closed'
$$;
REVOKE ALL ON FUNCTION clinic_id_for_sms_webhook(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clinic_id_for_sms_webhook(text) TO crm_app;
GRANT SELECT ON integrations TO crm_platform_reader;
CREATE POLICY platform_reader ON integrations FOR SELECT TO crm_platform_reader USING (true);
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION clinic_id_for_sms_webhook(text) OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
