-- Session pages: "what to expect" pages for a service. Two ways to reach one:
--   /p/<public_key>  one link per page, e.g. pasted into Fresha's confirmation text
--   /s/<token>       a personal link per booking, sent by the CRM's own messages,
--                    showing the booking time and counting opens
-- Pages with outcome claims (cure, heal, guaranteed …) can't be published.

ALTER TABLE session_pages
  ADD COLUMN published    boolean NOT NULL DEFAULT false,
  ADD COLUMN is_default   boolean NOT NULL DEFAULT false,
  ADD COLUMN public_key   text NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(12), 'hex'),
  ADD COLUMN flag_reasons text[] NOT NULL DEFAULT '{}',
  ADD COLUMN updated_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT session_pages_publish_needs_pass CHECK (NOT published OR compliance_status <> 'flagged');
ALTER TABLE session_pages ALTER COLUMN content SET DEFAULT '{"text": ""}';
-- One fallback page per clinic for services without their own.
CREATE UNIQUE INDEX session_pages_one_default ON session_pages (clinic_id) WHERE is_default;

CREATE UNIQUE INDEX session_page_visits_booking_uq ON session_page_visits (booking_id) WHERE booking_id IS NOT NULL;

GRANT SELECT ON session_pages, session_page_visits TO crm_platform_reader;
CREATE POLICY platform_reader ON session_pages FOR SELECT TO crm_platform_reader USING (true);
CREATE POLICY platform_reader ON session_page_visits FOR SELECT TO crm_platform_reader USING (true);

-- Personal link → which clinic and page. Expires 14 days after the booking.
CREATE OR REPLACE FUNCTION session_visit_by_token(p_token text)
RETURNS TABLE (visit_id uuid, clinic_id uuid, session_page_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT v.id, v.clinic_id, v.session_page_id
  FROM session_page_visits v
  JOIN session_pages p ON p.id = v.session_page_id AND p.published
  JOIN clinics c ON c.id = v.clinic_id AND c.status IN ('active','trial')
  LEFT JOIN bookings b ON b.id = v.booking_id
  WHERE v.token = p_token AND (b.id IS NULL OR b.starts_at > now() - interval '14 days')
$$;

-- Page link → which clinic and page, published pages only.
CREATE OR REPLACE FUNCTION session_page_by_key(p_key text)
RETURNS TABLE (session_page_id uuid, clinic_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.clinic_id FROM session_pages p JOIN clinics c ON c.id = p.clinic_id AND c.status IN ('active','trial')
  WHERE p.public_key = p_key AND p.published
$$;

REVOKE ALL ON FUNCTION session_visit_by_token(text), session_page_by_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION session_visit_by_token(text), session_page_by_key(text) TO crm_app;
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION session_visit_by_token(text) OWNER TO crm_platform_reader;
ALTER FUNCTION session_page_by_key(text) OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
