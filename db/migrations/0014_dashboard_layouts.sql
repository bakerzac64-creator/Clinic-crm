-- Each staff member's own dashboard layout: box order, hidden boxes and box widths.
-- Only that person can read or change their row (and only inside the clinic it belongs to).
-- No row means "use the default layout"; "Reset to default" deletes the row.

CREATE TABLE dashboard_layouts (
  clinic_id  uuid NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  layout     jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clinic_id, user_id),
  CHECK (jsonb_typeof(layout) = 'array' AND jsonb_array_length(layout) <= 50)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON dashboard_layouts TO crm_app;
ALTER TABLE dashboard_layouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE dashboard_layouts FORCE ROW LEVEL SECURITY;
CREATE POLICY own_layout ON dashboard_layouts
  USING (clinic_id = app_clinic_id() AND user_id = app_user_id())
  WITH CHECK (clinic_id = app_clinic_id() AND user_id = app_user_id());
