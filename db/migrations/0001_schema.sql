-- Clinic CRM V1 schema.
-- Rule: every table holding clinic data carries clinic_id and is locked down by
-- row-level security in 0002_security.sql. Contact + booking data only:
-- no clinical notes, diagnoses, medications, Medicare/health-fund or card numbers.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- ───────────────────────── Platform and access ─────────────────────────

CREATE TABLE clinics (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  abn           text,
  timezone      text NOT NULL DEFAULT 'Australia/Brisbane',
  plan          text NOT NULL DEFAULT 'pilot',
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','trial','suspended','closed')),
  sms_sender_id text,
  email_domain  text,
  brand         jsonb NOT NULL DEFAULT '{}',
  -- secret token in the inbound-email address used for Fresha notification emails
  inbound_email_token text NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(18), 'hex'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE locations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name        text NOT NULL,
  address     text,
  -- {"mon":[["08:00","18:00"]], "sat":[["08:00","13:00"]], ...}
  open_hours  jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Staff accounts. No clinic_id: one person can belong to several clinics.
CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             text NOT NULL,
  name              text NOT NULL,
  password_hash     text,
  mfa_enabled       boolean NOT NULL DEFAULT false,
  mfa_secret_enc    text,            -- AES-256-GCM, key from APP_ENCRYPTION_KEY
  is_platform_admin boolean NOT NULL DEFAULT false,
  failed_logins     int NOT NULL DEFAULT 0,
  locked_until      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email));

CREATE TABLE memberships (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id            uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role                 text NOT NULL CHECK (role IN ('owner','manager','front_desk','marketing','practitioner')),
  permission_overrides jsonb NOT NULL DEFAULT '{}',
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active','invited','disabled')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, user_id)
);

CREATE TABLE sessions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash       text NOT NULL UNIQUE,   -- sha256 of the cookie value
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_clinic_id uuid REFERENCES clinics(id) ON DELETE SET NULL,
  mfa_passed       boolean NOT NULL DEFAULT false,
  ip               text,
  user_agent       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at       timestamptz
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE support_grants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id       uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  granted_by      uuid NOT NULL REFERENCES users(id),
  support_user_id uuid NOT NULL REFERENCES users(id),
  scope           text NOT NULL CHECK (scope IN ('read','read_write')),
  reason          text NOT NULL,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Append-only (UPDATE/DELETE revoked in 0002). Platform-level rows have no clinic.
CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  clinic_id  uuid REFERENCES clinics(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_kind text NOT NULL DEFAULT 'user' CHECK (actor_kind IN ('user','support','system')),
  action     text NOT NULL,
  entity     text,
  entity_id  text,
  detail     jsonb NOT NULL DEFAULT '{}',
  ip         text,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_clinic_idx ON audit_log (clinic_id, at DESC);

CREATE TABLE integrations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id       uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  type            text NOT NULL CHECK (type IN ('fresha','cliniko','mindbody','nookal','twilio','google','ses')),
  credentials_enc text,
  status          text NOT NULL DEFAULT 'not_connected',
  last_sync_at    timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, type)
);

-- Super-admin inbox. Must never contain client data.
CREATE TABLE feedback (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid REFERENCES clinics(id) ON DELETE CASCADE,
  user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  page       text,
  message    text NOT NULL,
  status     text NOT NULL DEFAULT 'new' CHECK (status IN ('new','triaged','done')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Clients and pipeline ─────────────────────────

CREATE TABLE referral_partners (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name       text NOT NULL,
  type       text NOT NULL DEFAULT 'other' CHECK (type IN ('physio','chiro','club','pt','surgeon','gp','other')),
  contact    text,
  notes      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE clients (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  first_name          text NOT NULL,
  last_name           text,
  phone               text,          -- as entered
  phone_e164          text,          -- normalised, used for duplicate detection
  email               text,
  dob                 date,
  lifecycle_stage     text NOT NULL DEFAULT 'lead' CHECK (lifecycle_stage IN ('lead','first_booking','active','lapsed','lost')),
  source              text,
  referral_partner_id uuid REFERENCES referral_partners(id) ON DELETE SET NULL,
  tags                text[] NOT NULL DEFAULT '{}',
  notes               text,          -- non-clinical only; UI warns on clinical wording
  last_visit_at       timestamptz,
  merged_into_id      uuid REFERENCES clients(id),
  source_system       text,
  external_id         text,
  deleted_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX clients_phone_idx ON clients (clinic_id, phone_e164) WHERE deleted_at IS NULL;
CREATE INDEX clients_email_idx ON clients (clinic_id, lower(email)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX clients_external_uq ON clients (clinic_id, source_system, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE consents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id     uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id     uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  channel       text NOT NULL CHECK (channel IN ('sms','email')),
  purpose       text NOT NULL CHECK (purpose IN ('marketing','transactional')),
  status        text NOT NULL CHECK (status IN ('granted','withdrawn')),
  wording_shown text,
  captured_via  text NOT NULL CHECK (captured_via IN ('form','import','verbal','sms_reply','unsubscribe_link')),
  captured_at   timestamptz NOT NULL DEFAULT now(),
  withdrawn_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consents_client_idx ON consents (client_id, channel, purpose, captured_at DESC);

CREATE TABLE pipeline_stages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name       text NOT NULL,
  position   int NOT NULL,
  is_won     boolean NOT NULL DEFAULT false,
  is_lost    boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE web_widgets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  type       text NOT NULL CHECK (type IN ('form','book','join_list','reviews')),
  settings   jsonb NOT NULL DEFAULT '{}',
  public_key text NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(12), 'hex'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE form_submissions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id        uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  widget_id        uuid REFERENCES web_widgets(id) ON DELETE SET NULL,
  page_url         text,
  utm              jsonb NOT NULL DEFAULT '{}',
  referrer         text,
  payload          jsonb NOT NULL DEFAULT '{}',
  consent_snapshot jsonb,
  client_id        uuid REFERENCES clients(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE leads (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id          uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id          uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  pipeline_stage_id  uuid NOT NULL REFERENCES pipeline_stages(id),
  source             text,
  form_submission_id uuid REFERENCES form_submissions(id) ON DELETE SET NULL,
  owner_user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  value_estimate_cents int,
  lost_reason        text,
  stage_changed_at   timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX leads_stage_idx ON leads (clinic_id, pipeline_stage_id);

CREATE TABLE tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id        uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  title            text NOT NULL,
  due_at           timestamptz,
  assigned_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  client_id        uuid REFERENCES clients(id) ON DELETE CASCADE,
  lead_id          uuid REFERENCES leads(id) ON DELETE CASCADE,
  origin           text NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','ai','automation')),
  done_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Services, bookings and packs ─────────────────────────

CREATE TABLE session_pages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id         uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  title             text NOT NULL,
  slug              text NOT NULL,
  content           jsonb NOT NULL DEFAULT '[]',
  published_version int,
  compliance_status text NOT NULL DEFAULT 'unchecked' CHECK (compliance_status IN ('unchecked','pass','flagged')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, slug)
);

CREATE TABLE services (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id       uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name            text NOT NULL,
  duration_min    int NOT NULL,
  price_cents     int NOT NULL,
  session_page_id uuid REFERENCES session_pages(id) ON DELETE SET NULL,
  active          boolean NOT NULL DEFAULT true,
  source_system   text,
  external_id     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX services_name_uq ON services (clinic_id, lower(name));

CREATE TABLE resources (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  location_id uuid REFERENCES locations(id) ON DELETE SET NULL,
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('chamber','room','practitioner')),
  capacity    int NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX resources_name_uq ON resources (clinic_id, lower(name));

CREATE TABLE pack_products (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name                text NOT NULL,
  credits             int NOT NULL,
  price_cents         int NOT NULL,
  expiry_days         int,
  eligible_service_ids uuid[] NOT NULL DEFAULT '{}',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pack_purchases (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id       uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id       uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  pack_product_id uuid NOT NULL REFERENCES pack_products(id),
  purchased_at    timestamptz NOT NULL,
  price_cents     int NOT NULL,
  credits_total   int NOT NULL,
  credits_used    int NOT NULL DEFAULT 0,
  expires_at      timestamptz,
  source_system   text,
  external_id     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bookings (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id            uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id            uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  service_id           uuid REFERENCES services(id) ON DELETE SET NULL,
  resource_id          uuid REFERENCES resources(id) ON DELETE SET NULL,
  practitioner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  starts_at            timestamptz NOT NULL,
  ends_at              timestamptz NOT NULL,
  status               text NOT NULL CHECK (status IN ('booked','cancelled','no_show','completed')),
  price_cents          int,
  pack_purchase_id     uuid REFERENCES pack_purchases(id) ON DELETE SET NULL,
  cancel_reason        text,
  source_system        text,
  external_id          text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bookings_time_idx ON bookings (clinic_id, starts_at);
CREATE INDEX bookings_client_idx ON bookings (client_id, starts_at);
CREATE UNIQUE INDEX bookings_external_uq ON bookings (clinic_id, source_system, external_id) WHERE external_id IS NOT NULL;

-- ───────────────────────── Messaging, reviews and content ─────────────────────────

CREATE TABLE templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name        text NOT NULL,
  channel     text NOT NULL CHECK (channel IN ('sms','email')),
  category    text NOT NULL CHECK (category IN ('transactional','marketing')),
  subject     text,
  body        text NOT NULL,
  version     int NOT NULL DEFAULT 1,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE automations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id     uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  recipe_key    text NOT NULL,
  enabled       boolean NOT NULL DEFAULT false,
  settings      jsonb NOT NULL DEFAULT '{}',
  approval_mode boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, recipe_key)
);

CREATE TABLE automation_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id      uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  automation_id  uuid NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  client_id      uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  booking_id     uuid REFERENCES bookings(id) ON DELETE SET NULL,
  trigger_key    text NOT NULL,   -- idempotency: one run per client per trigger event
  scheduled_for  timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','awaiting_approval','sent','skipped','failed')),
  skipped_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, automation_id, client_id, trigger_key)
);

CREATE TABLE messages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id         uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id         uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  channel           text NOT NULL CHECK (channel IN ('sms','email')),
  direction         text NOT NULL CHECK (direction IN ('out','in')),
  template_id       uuid REFERENCES templates(id) ON DELETE SET NULL,
  automation_run_id uuid REFERENCES automation_runs(id) ON DELETE SET NULL,
  body              text NOT NULL,
  status            text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','delivered','failed','received')),
  provider_id       text,
  sent_at           timestamptz,
  delivered_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE review_requests (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id         uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id         uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  booking_id        uuid REFERENCES bookings(id) ON DELETE SET NULL,
  token             text NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(24), 'hex'),
  sent_at           timestamptz,
  rating            int CHECK (rating BETWEEN 1 AND 5),
  private_feedback  text,
  google_clicked_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE reviews (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id         uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  review_request_id uuid REFERENCES review_requests(id) ON DELETE CASCADE,
  text              text NOT NULL,
  rating            int CHECK (rating BETWEEN 1 AND 5),
  ahpra_status      text NOT NULL DEFAULT 'flagged' CHECK (ahpra_status IN ('pass','flagged','edited')),
  flag_reasons      text[] NOT NULL DEFAULT '{}',
  publish_on_site   boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT publish_on_site OR ahpra_status <> 'flagged')
);

CREATE TABLE session_page_visits (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id       uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  session_page_id uuid NOT NULL REFERENCES session_pages(id) ON DELETE CASCADE,
  booking_id      uuid REFERENCES bookings(id) ON DELETE CASCADE,
  client_id       uuid REFERENCES clients(id) ON DELETE CASCADE,
  token           text NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(24), 'hex'),
  first_opened_at timestamptz,
  opens           int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── AI ─────────────────────────

CREATE TABLE ai_suggestions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  screen     text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('task','draft','insight')),
  payload    jsonb NOT NULL DEFAULT '{}',
  status     text NOT NULL DEFAULT 'shown' CHECK (status IN ('shown','accepted','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE clinic_profiles (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           uuid NOT NULL UNIQUE REFERENCES clinics(id) ON DELETE CASCADE,
  tone_notes          text,
  services_summary    text,
  banned_phrases      text[] NOT NULL DEFAULT '{}',
  learned_preferences jsonb NOT NULL DEFAULT '{}',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Import plumbing ─────────────────────────

CREATE TABLE import_jobs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  kind        text NOT NULL CHECK (kind IN ('fresha_clients','fresha_appointments')),
  filename    text,
  stats       jsonb NOT NULL DEFAULT '{}',
  errors      jsonb NOT NULL DEFAULT '[]',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Raw inbound booking-notification emails (kept briefly for debugging; purge job later).
CREATE TABLE inbound_emails (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id    uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  source       text NOT NULL DEFAULT 'fresha',
  subject      text,
  parsed       jsonb,
  status       text NOT NULL CHECK (status IN ('applied','ignored','failed')),
  error        text,
  booking_id   uuid REFERENCES bookings(id) ON DELETE SET NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- updated_at triggers
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT table_name FROM information_schema.columns
           WHERE table_schema = 'public' AND column_name = 'updated_at'
  LOOP
    EXECUTE format('CREATE TRIGGER %I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t, t);
  END LOOP;
END $$;
