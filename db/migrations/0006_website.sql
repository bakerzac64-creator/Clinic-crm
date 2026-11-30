-- Website plug-in: an enquiry form, booking button and approved testimonials
-- that a clinic embeds on its own site with one snippet.

-- One widget per clinic per type; the public key identifies it in the snippet.
ALTER TABLE web_widgets ADD CONSTRAINT web_widgets_clinic_type_uq UNIQUE (clinic_id, type);

-- Spam limits: count recent submissions from the same (hashed) address.
ALTER TABLE form_submissions ADD COLUMN ip_hash text;
CREATE INDEX form_submissions_ip_idx ON form_submissions (clinic_id, ip_hash, created_at DESC);

GRANT SELECT ON web_widgets TO crm_platform_reader;
CREATE POLICY platform_reader ON web_widgets FOR SELECT TO crm_platform_reader USING (true);

-- Snippet key → the widget and its clinic's public details. Nothing about clients.
CREATE OR REPLACE FUNCTION widget_by_key(p_key text)
RETURNS TABLE (widget_id uuid, clinic_id uuid, clinic_name text, settings jsonb, booking_url text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT w.id, w.clinic_id, c.name, w.settings, nullif(c.brand->>'booking_url', '')
  FROM web_widgets w JOIN clinics c ON c.id = w.clinic_id
  WHERE w.public_key = p_key AND w.type = 'form' AND c.status IN ('active','trial')
$$;
REVOKE ALL ON FUNCTION widget_by_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION widget_by_key(text) TO crm_app;
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION widget_by_key(text) OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
