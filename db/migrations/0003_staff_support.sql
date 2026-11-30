-- Staff invites and owner-granted support access.

-- Invites: an owner invites someone by email with a role. The link carries a
-- random token; only its sha256 is stored. Membership is created on accept.
CREATE TABLE invites (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id            uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  email                text NOT NULL,
  role                 text NOT NULL CHECK (role IN ('owner','manager','front_desk','marketing','practitioner')),
  permission_overrides jsonb NOT NULL DEFAULT '{}',
  token_hash           text NOT NULL UNIQUE,
  invited_by           uuid NOT NULL REFERENCES users(id),
  expires_at           timestamptz NOT NULL,
  accepted_at          timestamptz,
  accepted_by          uuid REFERENCES users(id),
  revoked_at           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invites_clinic_idx ON invites (clinic_id);
CREATE TRIGGER invites_updated_at BEFORE UPDATE ON invites FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON invites TO crm_app;
ALTER TABLE invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE invites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invites
  USING (clinic_id = app_clinic_id()) WITH CHECK (clinic_id = app_clinic_id());

-- Support grants are time-limited: at most 7 days.
ALTER TABLE support_grants ADD CONSTRAINT support_grants_max_7_days
  CHECK (expires_at <= created_at + interval '7 days');
CREATE INDEX support_grants_user_idx ON support_grants (support_user_id, expires_at);

-- The definer role needs the schema itself (a recreated public schema has no
-- PUBLIC usage, which made the platform functions fail after a --reset).
GRANT USAGE ON SCHEMA public TO crm_platform_reader;

-- Narrow read access for the definer role behind the lookup functions below.
GRANT SELECT ON invites, support_grants TO crm_platform_reader;
GRANT SELECT (id, name) ON users TO crm_platform_reader;
CREATE POLICY platform_reader ON invites FOR SELECT TO crm_platform_reader USING (true);
CREATE POLICY platform_reader ON support_grants FOR SELECT TO crm_platform_reader USING (true);

-- Invite link → the one open invite it belongs to (no other clinic data).
CREATE OR REPLACE FUNCTION invite_by_token(p_token_hash text)
RETURNS TABLE (invite_id uuid, clinic_id uuid, clinic_name text, email text, role text, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT i.id, i.clinic_id, c.name, i.email, i.role, i.expires_at
  FROM invites i JOIN clinics c ON c.id = i.clinic_id
  WHERE i.token_hash = p_token_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL
    AND i.expires_at > now() AND c.status <> 'closed'
$$;
REVOKE ALL ON FUNCTION invite_by_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invite_by_token(text) TO crm_app;

-- Super-admin console: the clinics that have currently granted access to the
-- signed-in support person (app.user_id). Metadata only.
CREATE OR REPLACE FUNCTION my_support_grants()
RETURNS TABLE (grant_id uuid, clinic_id uuid, clinic_name text, scope text, reason text, granted_by_name text, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT g.id, g.clinic_id, c.name, g.scope, g.reason, u.name, g.expires_at
  FROM support_grants g
  JOIN clinics c ON c.id = g.clinic_id
  JOIN users u ON u.id = g.granted_by
  WHERE g.support_user_id = app_user_id() AND g.revoked_at IS NULL AND g.expires_at > now()
    AND c.status <> 'closed'
  ORDER BY g.expires_at
$$;
REVOKE ALL ON FUNCTION my_support_grants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_support_grants() TO crm_platform;

GRANT crm_platform_reader TO current_user;
ALTER FUNCTION invite_by_token(text) OWNER TO crm_platform_reader;
ALTER FUNCTION my_support_grants() OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
