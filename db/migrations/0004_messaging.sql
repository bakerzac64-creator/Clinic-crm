-- Automated messages: drafts wait for approval, rules are checked per message.

ALTER TABLE messages
  ADD COLUMN purpose       text NOT NULL DEFAULT 'transactional' CHECK (purpose IN ('transactional','marketing')),
  ADD COLUMN subject       text,
  ADD COLUMN scheduled_for timestamptz,
  ADD COLUMN flags         text[] NOT NULL DEFAULT '{}',
  ADD COLUMN decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN decided_at    timestamptz;

-- pending_approval: drafted by an automation, waiting for the owner
-- rejected: the owner said no, or it was no longer needed at approval time
ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check
  CHECK (status IN ('pending_approval','queued','sent','delivered','failed','received','rejected'));

CREATE INDEX messages_clinic_status_idx ON messages (clinic_id, status, scheduled_for);
CREATE INDEX messages_client_idx ON messages (client_id, created_at DESC);
CREATE INDEX automation_runs_automation_idx ON automation_runs (automation_id, created_at DESC);

-- Scheduler: the list of clinics to run automations for, without giving the
-- app role cross-clinic read access. Ids only.
CREATE OR REPLACE FUNCTION clinics_for_automation_run()
RETURNS TABLE (clinic_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM clinics WHERE status IN ('active','trial') ORDER BY id
$$;
REVOKE ALL ON FUNCTION clinics_for_automation_run() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clinics_for_automation_run() TO crm_app;
GRANT crm_platform_reader TO current_user;
ALTER FUNCTION clinics_for_automation_run() OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;
