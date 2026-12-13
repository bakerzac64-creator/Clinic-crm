-- Self-serve signups confirm their email address before using the CRM, so
-- nobody can open a clinic in someone else's name. Everyone else (existing
-- logins, invited staff who got their link by email, seeded demo users) counts
-- as confirmed: the column defaults to now(); only signup inserts NULL.
ALTER TABLE users ADD COLUMN email_verified_at timestamptz DEFAULT now();

-- One pending confirmation link per user (only its hash is stored).
CREATE TABLE email_verifications (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Staff identity only (like users and sessions): no clinic data, needed before a clinic is chosen.
GRANT SELECT, INSERT, UPDATE, DELETE ON email_verifications TO crm_app;
