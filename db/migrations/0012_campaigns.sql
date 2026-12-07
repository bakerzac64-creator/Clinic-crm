-- Text campaigns: one marketing text to a chosen group of clients.
--
-- Sent through the clinic's own Mobile Message account (the clinic pays for its
-- texts). Every recipient is checked for marketing SMS consent, opt-outs and the
-- one-marketing-message-a-week cap when the campaign is sent, and each text
-- becomes an ordinary row in `messages` so it shows on the client's profile.

CREATE TABLE campaigns (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id        uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  body             text NOT NULL DEFAULT '' CHECK (char_length(body) <= 612),
  -- Who it goes to, e.g. {"kind":"lapsed","days":60}. See src/lib/campaigns/audience.ts.
  audience         jsonb NOT NULL DEFAULT '{"kind":"all"}',
  --   draft      being written; nothing queued
  --   scheduled  texts queued for a later time
  --   sending    texts going out
  --   sent       every text has been handed to the provider (or failed)
  --   cancelled  stopped before everything went out
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','sending','sent','cancelled')),
  send_at          timestamptz,
  recipient_count  int,
  credit_count     int,
  -- Why people were left out, e.g. {"No marketing consent for this channel": 12}.
  skipped          jsonb NOT NULL DEFAULT '{}',
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  sent_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  queued_at        timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaigns_clinic_idx ON campaigns (clinic_id, created_at DESC);
CREATE TRIGGER campaigns_updated_at BEFORE UPDATE ON campaigns FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE messages ADD COLUMN campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL;
CREATE INDEX messages_campaign_idx ON messages (campaign_id, status) WHERE campaign_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON campaigns TO crm_app;
ALTER TABLE campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaigns FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON campaigns
  USING (clinic_id = app_clinic_id())
  WITH CHECK (clinic_id = app_clinic_id());
