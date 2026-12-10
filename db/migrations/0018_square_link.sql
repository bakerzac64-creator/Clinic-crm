-- Live payment links, starting with Square.
--
-- A clinic connects its Square account once (OAuth). Square then posts every
-- payment and refund to one Tendwise webhook, naming the Square merchant; we
-- find the clinic by that merchant id. A catch-up sync on the scheduler picks
-- up anything a webhook missed and keeps the access token fresh.

-- The provider's own account id (Square merchant id), and where the last sync got to.
ALTER TABLE integrations
  ADD COLUMN external_account_id text,
  ADD COLUMN sync_cursor text;
CREATE UNIQUE INDEX integrations_external_account_uq ON integrations (type, external_account_id)
  WHERE external_account_id IS NOT NULL;

-- Square merchant → its clinic, for the webhook (which has no session).
CREATE OR REPLACE FUNCTION clinic_id_for_payment_account(p_type text, p_account text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT i.clinic_id FROM integrations i JOIN clinics c ON c.id = i.clinic_id
  WHERE i.type = p_type AND i.external_account_id = p_account AND i.status = 'connected' AND c.status <> 'closed'
$$;
REVOKE ALL ON FUNCTION clinic_id_for_payment_account(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clinic_id_for_payment_account(text, text) TO crm_app;

-- Scheduler: clinics with a live payment link to sync. Ids and types only.
CREATE OR REPLACE FUNCTION payment_links_to_sync()
RETURNS TABLE (clinic_id uuid, type text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT i.clinic_id, i.type FROM integrations i JOIN clinics c ON c.id = i.clinic_id
  WHERE i.type IN ('square','tyro','zeller','nab_file') AND i.status = 'connected' AND c.status <> 'closed'
  ORDER BY i.clinic_id
$$;
REVOKE ALL ON FUNCTION payment_links_to_sync() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payment_links_to_sync() TO crm_app;

GRANT crm_platform_reader TO current_user;
ALTER FUNCTION clinic_id_for_payment_account(text, text) OWNER TO crm_platform_reader;
ALTER FUNCTION payment_links_to_sync() OWNER TO crm_platform_reader;
REVOKE crm_platform_reader FROM current_user;

-- 'nab_file': NAB's daily merchant transaction file, collected automatically.
ALTER TABLE integrations DROP CONSTRAINT integrations_type_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_type_check
  CHECK (type IN ('fresha','cliniko','mindbody','nookal','twilio','google','ses','mobile_message',
                  'square','stripe','tyro','zeller','linkly','nab_file'));

-- Payments that arrive live can carry who paid (Square customer), used only to find the client.
ALTER TABLE payments DROP CONSTRAINT payments_via_check;
ALTER TABLE payments ADD CONSTRAINT payments_via_check CHECK (via IN ('csv','live','file'));
