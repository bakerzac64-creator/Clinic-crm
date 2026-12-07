-- Fresha pilot: map each Fresha "team member" (or resource) name to a CRM chamber.
-- Some clinics, like the pilot hyperbaric clinic, set their chambers up in Fresha as team
-- members, so the appointments CSV and booking emails name the chamber in that column.
-- resource_id NULL means "not a chamber" (a real staff member, say): bookings get no chamber.

CREATE TABLE resource_aliases (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id     uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  source_system text NOT NULL DEFAULT 'fresha',
  external_name text NOT NULL,
  resource_id   uuid REFERENCES resources(id) ON DELETE SET NULL,
  confirmed     boolean NOT NULL DEFAULT false, -- true once staff have checked or changed it
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX resource_aliases_name_uq ON resource_aliases (clinic_id, source_system, lower(external_name));
CREATE TRIGGER resource_aliases_updated_at BEFORE UPDATE ON resource_aliases FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON resource_aliases TO crm_app;
ALTER TABLE resource_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE resource_aliases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON resource_aliases
  USING (clinic_id = app_clinic_id())
  WITH CHECK (clinic_id = app_clinic_id());

-- The Fresha name each booking's chamber came from, so changing the mapping re-points
-- past bookings too.
ALTER TABLE bookings ADD COLUMN external_resource_name text;
