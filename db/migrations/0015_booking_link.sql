-- Where staff make a booking for each location: the booking system's own
-- calendar (e.g. Fresha's partner calendar). The CRM's "Book" screen finds the
-- caller and a free chamber, then opens this link; the booking itself is made
-- in the booking system, which stays the record of truth.
ALTER TABLE locations ADD COLUMN booking_app_url text
  CHECK (booking_app_url IS NULL OR booking_app_url ~ '^https://');
