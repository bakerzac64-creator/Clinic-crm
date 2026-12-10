-- "Needs a reply": a to-do type for people waiting on a person at the clinic
-- (the AI text-back or phone assistant handed over, a missed call, a voicemail).
-- They stay in the one to-do list; the bell in the top bar is just a filter on it.
-- At most one open needs-a-reply to-do per person, so a chatty texter doesn't
-- pile up five items for the same answer.

ALTER TABLE tasks
  ADD COLUMN kind text NOT NULL DEFAULT 'general' CHECK (kind IN ('general','needs_reply')),
  ADD COLUMN channel text CHECK (channel IN ('sms','call','phone_ai','web'));

-- Earlier hand-overs from the AI and missed calls become needs-a-reply items.
UPDATE tasks SET kind = 'needs_reply', channel = 'sms' WHERE origin = 'ai';

-- Older data could hold two open items for one person: keep the newest open.
UPDATE tasks t SET done_at = now()
WHERE t.kind = 'needs_reply' AND t.done_at IS NULL AND t.client_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM tasks n WHERE n.client_id = t.client_id AND n.kind = 'needs_reply'
              AND n.done_at IS NULL AND (n.created_at, n.id) > (t.created_at, t.id));

CREATE UNIQUE INDEX tasks_one_open_needs_reply ON tasks (client_id)
  WHERE kind = 'needs_reply' AND done_at IS NULL AND client_id IS NOT NULL;
CREATE INDEX tasks_open_idx ON tasks (clinic_id, kind, due_at) WHERE done_at IS NULL;

-- The phone assistant (Retell, later) can start a text conversation, e.g. to send the booking link.
ALTER TABLE conversations DROP CONSTRAINT conversations_trigger_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_trigger_check
  CHECK (trigger IN ('enquiry','missed_call','inbound','phone_ai'));
