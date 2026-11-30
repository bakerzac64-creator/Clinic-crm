-- Tenant isolation, enforced in the database.
--
-- Roles:
--   crm_app       the login role the web app uses at runtime. Not a table owner,
--                 no BYPASSRLS, so row-level security always applies to it.
--   crm_platform  NOLOGIN role for the super-admin console. It has NO table
--                 grants at all; it can only call the platform_* functions below,
--                 which return clinic metadata and counts, never client data.
--                 crm_app may SET ROLE to it but does not inherit it.
--
-- Session context (set per transaction by src/lib/db.ts):
--   app.clinic_id  the clinic of the signed-in session
--   app.user_id    the signed-in staff user

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    CREATE ROLE crm_app LOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_platform') THEN
    CREATE ROLE crm_platform NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_platform_reader') THEN
    CREATE ROLE crm_platform_reader NOLOGIN NOBYPASSRLS;
  END IF;
END $$;

GRANT crm_platform TO crm_app WITH INHERIT FALSE, SET TRUE;

CREATE OR REPLACE FUNCTION app_clinic_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.clinic_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

GRANT USAGE ON SCHEMA public TO crm_app, crm_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO crm_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO crm_app;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM crm_platform;

-- Audit log is append-only for the app.
REVOKE UPDATE, DELETE ON audit_log FROM crm_app;
-- Clinics are created and deleted by onboarding/platform tooling, not the tenant app.
REVOKE INSERT, DELETE ON clinics FROM crm_app;

-- Standard policy for every table with a clinic_id (except special cases below).
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'clinic_id' AND tb.table_type = 'BASE TABLE'
      AND c.table_name NOT IN ('memberships','audit_log','feedback','sessions')
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                     USING (clinic_id = app_clinic_id())
                     WITH CHECK (clinic_id = app_clinic_id())$p$, t);
  END LOOP;
END $$;

-- Clinics: see the active clinic, plus clinics you are a member of (for the clinic picker).
ALTER TABLE clinics ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinics FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_visible ON clinics FOR SELECT
  USING (id = app_clinic_id()
         OR EXISTS (SELECT 1 FROM memberships m WHERE m.clinic_id = clinics.id AND m.user_id = app_user_id()));
CREATE POLICY clinic_update ON clinics FOR UPDATE
  USING (id = app_clinic_id()) WITH CHECK (id = app_clinic_id());

-- Memberships: everyone in the active clinic, plus your own rows in other clinics.
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY membership_read ON memberships FOR SELECT
  USING (clinic_id = app_clinic_id() OR user_id = app_user_id());
CREATE POLICY membership_write ON memberships FOR INSERT WITH CHECK (clinic_id = app_clinic_id());
CREATE POLICY membership_update ON memberships FOR UPDATE
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());
CREATE POLICY membership_delete ON memberships FOR DELETE USING (clinic_id = app_clinic_id());

-- Audit log: write your clinic's rows or platform rows (no clinic); read only your clinic's.
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_insert ON audit_log FOR INSERT
  WITH CHECK (clinic_id IS NULL OR clinic_id = app_clinic_id());
CREATE POLICY audit_read ON audit_log FOR SELECT USING (clinic_id = app_clinic_id());

-- Feedback: users can file it for their clinic; only the platform functions read it all.
ALTER TABLE feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback FORCE ROW LEVEL SECURITY;
CREATE POLICY feedback_insert ON feedback FOR INSERT
  WITH CHECK (clinic_id IS NULL OR clinic_id = app_clinic_id());
CREATE POLICY feedback_read_own ON feedback FOR SELECT USING (user_id = app_user_id());

-- users and sessions hold staff identity only (no clinic data) and are needed
-- before a clinic is chosen, so they are not row-scoped. App code only ever
-- selects them by id / email / token hash.

-- ───────────── Super-admin functions (counts and metadata only) ─────────────
-- SECURITY DEFINER, owned by crm_platform_reader: a NOLOGIN role nobody can
-- become, whose only read access is the narrow policies below. The functions
-- only ever return clinic metadata and aggregate numbers. Executable only by
-- crm_platform.

GRANT SELECT ON clinics, memberships, clients, bookings, leads, import_jobs, inbound_emails, feedback
  TO crm_platform_reader;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clinics','memberships','clients','bookings','leads','import_jobs','inbound_emails','feedback']
  LOOP
    EXECUTE format('CREATE POLICY platform_reader ON %I FOR SELECT TO crm_platform_reader USING (true)', t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION platform_clinic_overview()
RETURNS TABLE (
  clinic_id uuid, name text, plan text, status text, created_at timestamptz,
  staff_count bigint, client_count bigint, bookings_30d bigint, leads_30d bigint,
  last_import_at timestamptz, last_inbound_email_at timestamptz, inbound_email_failures_7d bigint
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.id, c.name, c.plan, c.status, c.created_at,
    (SELECT count(*) FROM memberships m WHERE m.clinic_id = c.id AND m.status = 'active'),
    (SELECT count(*) FROM clients x WHERE x.clinic_id = c.id AND x.deleted_at IS NULL),
    (SELECT count(*) FROM bookings b WHERE b.clinic_id = c.id AND b.starts_at > now() - interval '30 days'),
    (SELECT count(*) FROM leads l WHERE l.clinic_id = c.id AND l.created_at > now() - interval '30 days'),
    (SELECT max(created_at) FROM import_jobs j WHERE j.clinic_id = c.id),
    (SELECT max(received_at) FROM inbound_emails e WHERE e.clinic_id = c.id),
    (SELECT count(*) FROM inbound_emails e WHERE e.clinic_id = c.id AND e.status = 'failed' AND e.received_at > now() - interval '7 days')
  FROM clinics c ORDER BY c.created_at
$$;

CREATE OR REPLACE FUNCTION platform_feedback_inbox()
RETURNS TABLE (id uuid, clinic_name text, page text, message text, status text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT f.id, c.name, f.page, f.message, f.status, f.created_at
  FROM feedback f LEFT JOIN clinics c ON c.id = f.clinic_id
  ORDER BY f.created_at DESC LIMIT 200
$$;

REVOKE ALL ON FUNCTION platform_clinic_overview() FROM PUBLIC;
REVOKE ALL ON FUNCTION platform_feedback_inbox() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_clinic_overview() TO crm_platform;
GRANT EXECUTE ON FUNCTION platform_feedback_inbox() TO crm_platform;

GRANT crm_platform_reader TO current_user;
ALTER FUNCTION platform_clinic_overview() OWNER TO crm_platform_reader;
ALTER FUNCTION platform_feedback_inbox() OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;

-- Inbound email webhook: find the clinic for a secret token without giving the
-- app role cross-tenant read access to clinics.
CREATE OR REPLACE FUNCTION clinic_id_for_inbound_token(p_token text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM clinics WHERE inbound_email_token = p_token AND status <> 'closed'
$$;
REVOKE ALL ON FUNCTION clinic_id_for_inbound_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clinic_id_for_inbound_token(text) TO crm_app;
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION clinic_id_for_inbound_token(text) OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
