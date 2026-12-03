-- Consent to a phone call about an enquiry, which may be made by an AI assistant.
-- Stored in consents like SMS/email marketing consent: one row per change, with
-- the exact wording shown and when, so the latest row is the current answer.
ALTER TABLE consents DROP CONSTRAINT consents_channel_check;
ALTER TABLE consents ADD CONSTRAINT consents_channel_check CHECK (channel IN ('sms','email','phone'));
ALTER TABLE consents DROP CONSTRAINT consents_purpose_check;
ALTER TABLE consents ADD CONSTRAINT consents_purpose_check CHECK (purpose IN ('marketing','transactional','enquiry_call'));
-- 'staff': recorded by a staff member in the CRM (e.g. "please don't call me").
ALTER TABLE consents DROP CONSTRAINT consents_captured_via_check;
ALTER TABLE consents ADD CONSTRAINT consents_captured_via_check
  CHECK (captured_via IN ('form','import','verbal','sms_reply','unsubscribe_link','staff'));
-- A phone call consent is only ever about the enquiry, never marketing.
ALTER TABLE consents ADD CONSTRAINT consents_phone_purpose_check
  CHECK ((channel = 'phone') = (purpose = 'enquiry_call'));
