-- A client's message sent through Fresha ("New client messages in <business>"
-- emails) becomes a needs-a-reply to-do. The reply itself still happens in Fresha.
ALTER TABLE tasks DROP CONSTRAINT tasks_channel_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_channel_check CHECK (channel IN ('sms','call','phone_ai','web','fresha'));
