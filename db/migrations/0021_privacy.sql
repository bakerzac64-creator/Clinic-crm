-- Privacy tools: erase a client on request, and close a clinic that leaves.
--
-- Erasing a client (src/lib/privacy.ts) wipes their name, contact details and
-- message wording but keeps their anonymous bookings and payments, so the
-- clinic's numbers stay right. client_erasures keeps one-way hashes of the
-- erased email, mobile and booking-system id, so a later import from the
-- booking system recognises the person and doesn't bring them back.
--
-- A clinic that closes is locked out at once and its data is deleted 60 days
-- later (delete_after), by purge_closed_clinics() on the scheduler. Until then
-- the founder can reopen it.

CREATE TABLE client_erasures (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  client_id  uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  key_hash   text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, key_hash)
);
CREATE INDEX client_erasures_client_idx ON client_erasures (client_id);
GRANT SELECT, INSERT ON client_erasures TO crm_app;
ALTER TABLE client_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_erasures FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON client_erasures
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());

ALTER TABLE clinics
  ADD COLUMN closed_at timestamptz,
  ADD COLUMN delete_after timestamptz,
  ADD COLUMN close_reason text CHECK (char_length(close_reason) <= 500);

-- The purge runs as its own role, which may only delete closed clinics whose date has passed.
-- Everything else of the clinic goes with it (every clinic_id foreign key cascades).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_purger') THEN
    CREATE ROLE crm_purger NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO crm_purger;
GRANT SELECT (id, status, delete_after), DELETE ON clinics TO crm_purger;
-- The clinics table's general read policy looks at memberships (and finds nothing for this role).
GRANT SELECT (clinic_id, user_id) ON memberships TO crm_purger;
CREATE POLICY purge_read ON clinics FOR SELECT TO crm_purger USING (status = 'closed' AND delete_after < now());
CREATE POLICY purge_closed ON clinics FOR DELETE TO crm_purger USING (status = 'closed' AND delete_after < now());

CREATE OR REPLACE FUNCTION purge_closed_clinics() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  WITH gone AS (
    DELETE FROM clinics WHERE status = 'closed' AND delete_after < now() RETURNING id
  ) SELECT count(*) INTO n FROM gone;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION purge_closed_clinics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_closed_clinics() TO crm_app;
GRANT crm_purger TO current_user;
ALTER FUNCTION purge_closed_clinics() OWNER TO crm_purger;
REVOKE crm_purger FROM current_user;

-- Founder console: reopen a clinic before its data is deleted.
GRANT SELECT (id, name, status, closed_at, delete_after, close_reason), UPDATE (status, closed_at, delete_after, close_reason) ON clinics TO crm_platform;
-- (The clinics read policy checks memberships; row-level security there shows this role only the admin's own rows.)
GRANT SELECT (clinic_id, user_id) ON memberships TO crm_platform;
-- Readable: clinics that are or were closed (closed_at stays as a record after a reopen,
-- which also keeps the reopened row visible, as Postgres requires for the update).
CREATE POLICY platform_reopen ON clinics FOR SELECT TO crm_platform USING (closed_at IS NOT NULL);
CREATE POLICY platform_reopen_update ON clinics FOR UPDATE TO crm_platform
  USING (status = 'closed') WITH CHECK (status IN ('active','trial'));
