PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS slots (
  id TEXT PRIMARY KEY,
  appointment_type TEXT NOT NULL CHECK (appointment_type IN ('general_consultation', 'follow_up', 'vaccination')),
  starts_at_utc TEXT NOT NULL,
  ends_at_utc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'booked', 'held')),
  created_at_utc TEXT NOT NULL,
  CHECK (length(starts_at_utc) >= 20),
  CHECK (length(ends_at_utc) >= 20),
  CHECK (ends_at_utc > starts_at_utc),
  UNIQUE (appointment_type, starts_at_utc)
);

CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  slot_id TEXT NOT NULL REFERENCES slots(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  patient_phone_e164 TEXT NOT NULL CHECK (
    substr(patient_phone_e164, 1, 1) = '+'
    AND length(patient_phone_e164) BETWEEN 9 AND 16
    AND substr(patient_phone_e164, 2, 1) BETWEEN '1' AND '9'
    AND substr(patient_phone_e164, 2) NOT GLOB '*[^0-9]*'
  ),
  appointment_type TEXT NOT NULL CHECK (appointment_type IN ('general_consultation', 'follow_up', 'vaccination')),
  status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled', 'completed')),
  created_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS waitlist (
  id TEXT PRIMARY KEY,
  patient_phone_e164 TEXT NOT NULL CHECK (
    substr(patient_phone_e164, 1, 1) = '+'
    AND length(patient_phone_e164) BETWEEN 9 AND 16
    AND substr(patient_phone_e164, 2, 1) BETWEEN '1' AND '9'
    AND substr(patient_phone_e164, 2) NOT GLOB '*[^0-9]*'
  ),
  appointment_type TEXT NOT NULL CHECK (appointment_type IN ('general_consultation', 'follow_up', 'vaccination')),
  window_start_utc TEXT NOT NULL,
  window_end_utc TEXT NOT NULL,
  sms_consent INTEGER NOT NULL CHECK (sms_consent IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'offered', 'booked', 'withdrawn', 'expired')),
  created_at_utc TEXT NOT NULL,
  CHECK (length(window_start_utc) >= 20),
  CHECK (length(window_end_utc) >= 20),
  CHECK (window_end_utc > window_start_utc)
);

CREATE TABLE IF NOT EXISTS waitlist_offers (
  id TEXT PRIMARY KEY,
  waitlist_id TEXT NOT NULL REFERENCES waitlist(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  slot_id TEXT NOT NULL REFERENCES slots(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  claim_code_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'accepted', 'declined', 'expired', 'failed')),
  expires_at_utc TEXT NOT NULL,
  created_at_utc TEXT NOT NULL,
  responded_at_utc TEXT,
  CHECK (length(expires_at_utc) >= 20)
);

CREATE TABLE IF NOT EXISTS sms_outbox (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  to_phone_e164 TEXT NOT NULL CHECK (
    substr(to_phone_e164, 1, 1) = '+'
    AND length(to_phone_e164) BETWEEN 9 AND 16
    AND substr(to_phone_e164, 2, 1) BETWEEN '1' AND '9'
    AND substr(to_phone_e164, 2) NOT GLOB '*[^0-9]*'
  ),
  message_type TEXT NOT NULL CHECK (message_type IN ('appointment_confirmation', 'appointment_cancellation', 'waitlist_offer', 'waitlist_accepted')),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 1600),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  provider_message_sid TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  created_at_utc TEXT NOT NULL,
  sent_at_utc TEXT
);

CREATE TABLE IF NOT EXISTS call_logs (
  id TEXT PRIMARY KEY,
  call_sid TEXT UNIQUE,
  from_phone_e164 TEXT CHECK (
    from_phone_e164 IS NULL OR (
      substr(from_phone_e164, 1, 1) = '+'
      AND length(from_phone_e164) BETWEEN 9 AND 16
      AND substr(from_phone_e164, 2, 1) BETWEEN '1' AND '9'
      AND substr(from_phone_e164, 2) NOT GLOB '*[^0-9]*'
    )
  ),
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 80),
  outcome TEXT CHECK (outcome IS NULL OR length(outcome) <= 120),
  created_at_utc TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json))
);

CREATE INDEX IF NOT EXISTS idx_slots_available_by_type_time
  ON slots (appointment_type, starts_at_utc)
  WHERE status = 'available';

CREATE INDEX IF NOT EXISTS idx_appointments_by_phone_status
  ON appointments (patient_phone_e164, status);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_appointment_per_slot
  ON appointments (slot_id)
  WHERE status = 'booked';

CREATE INDEX IF NOT EXISTS idx_waitlist_fifo_match
  ON waitlist (appointment_type, status, created_at_utc, window_start_utc, window_end_utc);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_offer_per_slot
  ON waitlist_offers (slot_id)
  WHERE status IN ('queued', 'sent');

CREATE INDEX IF NOT EXISTS idx_waitlist_offers_expiry
  ON waitlist_offers (status, expires_at_utc);

CREATE INDEX IF NOT EXISTS idx_sms_outbox_delivery
  ON sms_outbox (status, created_at_utc);

CREATE INDEX IF NOT EXISTS idx_call_logs_recent
  ON call_logs (created_at_utc DESC);

-- A file is dedicated to exactly one transport. Never promote rehearsal data.
CREATE TABLE IF NOT EXISTS sms_environment (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  mode TEXT NOT NULL CHECK (mode IN ('mock', 'twilio'))
);

-- Provider acceptance and handset delivery are separate facts.
CREATE TABLE IF NOT EXISTS sms_receipts (
  provider_sid TEXT PRIMARY KEY,
  delivery TEXT NOT NULL CHECK (delivery IN ('delivered', 'undelivered', 'failed')),
  received_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sms_budget (
  utc_day TEXT PRIMARY KEY,
  attempted INTEGER NOT NULL CHECK(attempted >= 0)
);

-- A MOVE reply authorizes only this exact existing booking and original time.
-- Additive table: older databases and outstanding YES offers require no rewrite.
CREATE TABLE IF NOT EXISTS waitlist_moves (
  offer_id TEXT PRIMARY KEY REFERENCES waitlist_offers(id) ON DELETE CASCADE,
  appointment_id TEXT NOT NULL REFERENCES appointments(id),
  original_slot_id TEXT NOT NULL REFERENCES slots(id),
  original_start_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waitlist_passed_slot ON waitlist_offers(slot_id,waitlist_id) WHERE status='declined';
CREATE INDEX IF NOT EXISTS idx_waitlist_active_recipient ON waitlist(patient_phone_e164) WHERE status='offered';
