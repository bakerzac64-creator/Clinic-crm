-- Review requests and testimonials.
--
-- Every client who is asked gets the same page: a Google review button and an
-- optional private note. Nobody is steered away from Google because of their
-- rating (Google policy and ACCC guidance both forbid "review gating").
--
-- Testimonials shown on the clinic's own website go through a wording check
-- (AHPRA: no clinical content such as symptoms, results or comparisons) and
-- need the reviewer's permission. The database refuses to publish one that is
-- flagged or has no permission.

ALTER TABLE review_requests
  ADD COLUMN opened_at   timestamptz,
  ADD COLUMN feedback_at timestamptz;
CREATE INDEX review_requests_client_idx ON review_requests (client_id, created_at DESC);

ALTER TABLE reviews
  ADD COLUMN client_id      uuid REFERENCES clients(id) ON DELETE CASCADE,
  ADD COLUMN source         text NOT NULL DEFAULT 'feedback' CHECK (source IN ('feedback','google','facebook','other')),
  ADD COLUMN author_name    text NOT NULL DEFAULT '',
  -- What the reviewer wrote, kept when the clinic shows only an excerpt.
  ADD COLUMN original_text  text,
  ADD COLUMN public_consent boolean NOT NULL DEFAULT false,
  ADD COLUMN created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN reviewed_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN reviewed_at    timestamptz,
  ADD CONSTRAINT reviews_publish_needs_consent CHECK (NOT publish_on_site OR public_consent);
CREATE INDEX reviews_clinic_idx ON reviews (clinic_id, created_at DESC);

GRANT SELECT ON review_requests TO crm_platform_reader;
CREATE POLICY platform_reader ON review_requests FOR SELECT TO crm_platform_reader USING (true);

-- Review link → the open request it belongs to (first name and clinic only).
-- Links stop working after 60 days.
CREATE OR REPLACE FUNCTION review_request_by_token(p_token text)
RETURNS TABLE (request_id uuid, clinic_id uuid, clinic_name text, first_name text,
               google_review_url text, feedback_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.id, r.clinic_id, c.name, cl.first_name, nullif(c.brand->>'google_review_url', ''), r.feedback_at
  FROM review_requests r
  JOIN clinics c ON c.id = r.clinic_id
  JOIN clients cl ON cl.id = r.client_id AND cl.deleted_at IS NULL
  WHERE r.token = p_token AND r.created_at > now() - interval '60 days' AND c.status <> 'closed'
$$;
REVOKE ALL ON FUNCTION review_request_by_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION review_request_by_token(text) TO crm_app;
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION review_request_by_token(text) OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
