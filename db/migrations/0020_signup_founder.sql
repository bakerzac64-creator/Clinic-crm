-- Self-serve signup, plans and the founder console.
--
-- 1. Any wellness clinic: clinics carry their type and the word their clients
--    book into ("room", "chamber"...), plus what Tendwise needs to follow up a
--    signup (booking system they use, where they found us, a contact phone).
-- 2. subscriptions: one per clinic. Plan, monthly/annual, trial end, status.
--    Clinics can read their own; they change plan only through
--    clinic_choose_plan(), which prices it in SQL.
-- 3. A signup creates its clinic through signup_create_clinic(), a SECURITY
--    DEFINER function owned by crm_onboarding (NOLOGIN), the only role that
--    may insert clinics. The app still can't insert clinics directly.
-- 4. Founder console: founder_notes and founder_tasks belong to crm_platform
--    only (the app role has no grant). platform_founder_clinics() returns
--    clinic metadata, the owner's contact details, plan, setup flags and
--    counts. Never client names, phones, emails or messages.

ALTER TABLE clinics
  ADD COLUMN clinic_type text NOT NULL DEFAULT 'other'
    CHECK (clinic_type IN ('physio','chiro','osteo','massage','aesthetics','recovery','pilates',
                           'acupuncture','naturopathy','podiatry','psychology','other')),
  ADD COLUMN space_word text NOT NULL DEFAULT 'room'
    CHECK (space_word IN ('room','chamber','bed','studio','suite')),
  ADD COLUMN booking_system text CHECK (char_length(booking_system) <= 40),
  ADD COLUMN signup_source text CHECK (char_length(signup_source) <= 40),
  ADD COLUMN contact_phone text CHECK (char_length(contact_phone) <= 40);

-- ───────────────────────── Plans ─────────────────────────

CREATE OR REPLACE FUNCTION plan_price_cents(p_tier text, p_cycle text) RETURNS int
LANGUAGE sql IMMUTABLE AS $$
  SELECT (CASE p_tier WHEN 'starter' THEN 24900 WHEN 'growth' THEN 34900 WHEN 'pro' THEN 54900 END)
         * (CASE p_cycle WHEN 'annual' THEN 10 WHEN 'monthly' THEN 1 END)
$$;

CREATE TABLE subscriptions (
  clinic_id              uuid PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  tier                   text NOT NULL CHECK (tier IN ('starter','growth','pro')),
  billing_cycle          text NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly','annual')),
  -- per billing cycle, cents, ex GST
  price_cents            int NOT NULL CHECK (price_cents >= 0),
  status                 text NOT NULL DEFAULT 'trialing'
                           CHECK (status IN ('trialing','active','past_due','cancelled','comped')),
  trial_ends_at          timestamptz,
  paid_since             timestamptz,
  card_on_file           boolean NOT NULL DEFAULT false,
  stripe_customer_id     text,
  stripe_subscription_id text,
  cancelled_at           timestamptz,
  cancel_reason          text CHECK (char_length(cancel_reason) <= 300),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER subscriptions_updated BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Existing clinics (the pilot and demos) are comped until someone says otherwise.
INSERT INTO subscriptions (clinic_id, tier, billing_cycle, price_cents, status)
SELECT id, 'growth', 'monthly', 0, 'comped' FROM clinics;

GRANT SELECT ON subscriptions TO crm_app;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON subscriptions FOR SELECT TO crm_app USING (clinic_id = app_clinic_id());

-- ───────────────────────── Signup ─────────────────────────

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_onboarding') THEN
    CREATE ROLE crm_onboarding NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO crm_onboarding;
GRANT SELECT (id, created_at), INSERT ON clinics TO crm_onboarding;
GRANT SELECT (clinic_id, status), INSERT, UPDATE (tier, billing_cycle, price_cents) ON subscriptions TO crm_onboarding;
CREATE POLICY onboarding_insert ON clinics FOR INSERT TO crm_onboarding WITH CHECK (true);
CREATE POLICY onboarding_count ON clinics FOR SELECT TO crm_onboarding USING (true);
CREATE POLICY onboarding_insert ON subscriptions FOR INSERT TO crm_onboarding WITH CHECK (true);
CREATE POLICY onboarding_plan ON subscriptions FOR ALL TO crm_onboarding
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());

/**
 * Creates a clinic and its trial subscription; returns the new clinic id.
 * The caller (the signup action, as crm_app) then sets app.clinic_id to it and
 * adds the owner, location and defaults under normal row-level security.
 * Refuses when more than 30 clinics signed up in the last hour (flood guard).
 */
CREATE OR REPLACE FUNCTION signup_create_clinic(
  p_name text, p_timezone text, p_type text, p_space_word text, p_booking_system text,
  p_source text, p_phone text, p_tier text, p_cycle text
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE new_id uuid := gen_random_uuid();
BEGIN
  IF (SELECT count(*) FROM clinics WHERE created_at > now() - interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'signup_rate_limited';
  END IF;
  IF plan_price_cents(p_tier, p_cycle) IS NULL THEN
    RAISE EXCEPTION 'signup_bad_plan';
  END IF;
  INSERT INTO clinics (id, name, timezone, plan, status, clinic_type, space_word, booking_system, signup_source, contact_phone)
  VALUES (new_id, left(trim(p_name), 120), p_timezone, p_tier, 'trial', p_type, p_space_word,
          left(p_booking_system, 40), left(p_source, 40), left(p_phone, 40));
  INSERT INTO subscriptions (clinic_id, tier, billing_cycle, price_cents, status, trial_ends_at)
  VALUES (new_id, p_tier, p_cycle, plan_price_cents(p_tier, p_cycle), 'trialing', now() + interval '1 month');
  RETURN new_id;
END $$;

/** The signed-in clinic changes its plan or billing cycle (price always from plan_price_cents). */
CREATE OR REPLACE FUNCTION clinic_choose_plan(p_tier text, p_cycle text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF app_clinic_id() IS NULL OR plan_price_cents(p_tier, p_cycle) IS NULL THEN
    RAISE EXCEPTION 'bad_plan';
  END IF;
  UPDATE subscriptions SET tier = p_tier, billing_cycle = p_cycle, price_cents = plan_price_cents(p_tier, p_cycle)
  WHERE clinic_id = app_clinic_id() AND status IN ('trialing','active','past_due');
END $$;

REVOKE ALL ON FUNCTION signup_create_clinic(text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clinic_choose_plan(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION signup_create_clinic(text, text, text, text, text, text, text, text, text) TO crm_app;
GRANT EXECUTE ON FUNCTION clinic_choose_plan(text, text) TO crm_app;
GRANT crm_onboarding TO current_user;
ALTER FUNCTION signup_create_clinic(text, text, text, text, text, text, text, text, text) OWNER TO crm_onboarding;
ALTER FUNCTION clinic_choose_plan(text, text) OWNER TO crm_onboarding;
REVOKE crm_onboarding FROM current_user;

-- ───────────────────────── Founder console ─────────────────────────

CREATE TABLE founder_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  kind       text NOT NULL DEFAULT 'note' CHECK (kind IN ('note','call','email','meeting')),
  body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX founder_notes_clinic_idx ON founder_notes (clinic_id, created_at DESC);

CREATE TABLE founder_tasks (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid REFERENCES clinics(id) ON DELETE CASCADE,
  title      text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  due_on     date,
  done_at    timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX founder_tasks_open_idx ON founder_tasks (due_on) WHERE done_at IS NULL;

-- Only the console role. crm_app has no grant on these tables at all.
GRANT SELECT, INSERT, UPDATE, DELETE ON founder_notes, founder_tasks TO crm_platform;
-- The console may change a clinic's plan, trial and status (never client data).
GRANT SELECT, INSERT, UPDATE ON subscriptions TO crm_platform;
CREATE POLICY platform_all ON subscriptions FOR ALL TO crm_platform USING (true) WITH CHECK (true);

-- The reader role behind the platform_* functions: counts and flags only.
GRANT SELECT ON subscriptions, integrations, payments, textback_settings, web_widgets, form_submissions,
  email_settings, messages, users, sessions, founder_notes TO crm_platform_reader;
CREATE POLICY platform_reader ON subscriptions FOR SELECT TO crm_platform_reader USING (true);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payments','form_submissions','email_settings','messages']
  LOOP
    EXECUTE format('CREATE POLICY platform_reader ON %I FOR SELECT TO crm_platform_reader USING (true)', t);
  END LOOP;
END $$;

/**
 * One row per clinic for the founder console: who to call, what they pay,
 * how far set-up has got and whether it's being used. No client data.
 */
CREATE OR REPLACE FUNCTION platform_founder_clinics()
RETURNS TABLE (
  clinic_id uuid, name text, clinic_type text, booking_system text, signup_source text, contact_phone text,
  clinic_status text, created_at timestamptz,
  owner_name text, owner_email text, owner_mfa boolean,
  tier text, billing_cycle text, price_cents int, sub_status text, trial_ends_at timestamptz,
  paid_since timestamptz, card_on_file boolean, cancelled_at timestamptz, cancel_reason text,
  staff_count bigint, client_count bigint, bookings_30d bigint, leads_30d bigint, messages_sent_30d bigint,
  last_login_at timestamptz, last_booking_data_at timestamptz,
  booking_connected boolean, payments_linked boolean, texts_on boolean, website_form_live boolean, email_ready boolean,
  last_contact_at timestamptz, notes_count bigint
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.id, c.name, c.clinic_type, c.booking_system, c.signup_source, c.contact_phone,
    c.status, c.created_at,
    o.name, o.email, o.mfa_enabled,
    s.tier, s.billing_cycle, s.price_cents, s.status, s.trial_ends_at,
    s.paid_since, coalesce(s.card_on_file, false), s.cancelled_at, s.cancel_reason,
    (SELECT count(*) FROM memberships m WHERE m.clinic_id = c.id AND m.status = 'active'),
    (SELECT count(*) FROM clients x WHERE x.clinic_id = c.id AND x.deleted_at IS NULL),
    (SELECT count(*) FROM bookings b WHERE b.clinic_id = c.id AND b.starts_at > now() - interval '30 days'),
    (SELECT count(*) FROM leads l WHERE l.clinic_id = c.id AND l.created_at > now() - interval '30 days'),
    (SELECT count(*) FROM messages g WHERE g.clinic_id = c.id AND g.direction = 'out' AND g.status IN ('sent','delivered')
       AND g.created_at > now() - interval '30 days'),
    (SELECT max(se.last_seen_at) FROM sessions se JOIN memberships m ON m.user_id = se.user_id
       WHERE m.clinic_id = c.id AND m.status = 'active'),
    greatest((SELECT max(j.created_at) FROM import_jobs j WHERE j.clinic_id = c.id),
             (SELECT max(e.received_at) FROM inbound_emails e WHERE e.clinic_id = c.id AND e.status <> 'failed'),
             (SELECT max(i.last_sync_at) FROM integrations i WHERE i.clinic_id = c.id
                AND i.type IN ('fresha','cliniko','mindbody','nookal'))),
    EXISTS (SELECT 1 FROM import_jobs j WHERE j.clinic_id = c.id)
      OR EXISTS (SELECT 1 FROM inbound_emails e WHERE e.clinic_id = c.id AND e.status <> 'failed')
      OR EXISTS (SELECT 1 FROM integrations i WHERE i.clinic_id = c.id
                   AND i.type IN ('fresha','cliniko','mindbody','nookal') AND i.status NOT IN ('not_connected','error')),
    EXISTS (SELECT 1 FROM integrations i WHERE i.clinic_id = c.id
              AND i.type IN ('square','stripe','tyro','zeller','linkly','nab_file') AND i.status = 'connected')
      OR EXISTS (SELECT 1 FROM payments p WHERE p.clinic_id = c.id),
    EXISTS (SELECT 1 FROM textback_settings t WHERE t.clinic_id = c.id AND (t.enabled OR t.missed_calls_enabled))
      OR EXISTS (SELECT 1 FROM integrations i WHERE i.clinic_id = c.id AND i.type IN ('mobile_message','twilio') AND i.status = 'connected'),
    EXISTS (SELECT 1 FROM form_submissions f WHERE f.clinic_id = c.id),
    EXISTS (SELECT 1 FROM email_settings es WHERE es.clinic_id = c.id),
    (SELECT max(n.created_at) FROM founder_notes n WHERE n.clinic_id = c.id AND n.kind IN ('call','email','meeting')),
    (SELECT count(*) FROM founder_notes n WHERE n.clinic_id = c.id)
  FROM clinics c
  LEFT JOIN subscriptions s ON s.clinic_id = c.id
  LEFT JOIN LATERAL (
    SELECT u.name, u.email, u.mfa_enabled FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.clinic_id = c.id AND m.role = 'owner' AND m.status = 'active'
    ORDER BY m.created_at LIMIT 1
  ) o ON true
  ORDER BY c.created_at DESC
$$;

REVOKE ALL ON FUNCTION platform_founder_clinics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_founder_clinics() TO crm_platform;
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION platform_founder_clinics() OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
