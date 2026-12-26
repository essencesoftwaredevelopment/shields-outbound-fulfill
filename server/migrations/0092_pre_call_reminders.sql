-- 0092_pre_call_reminders.sql
-- Purpose: reminder emails before a booked Calendly call, sent from the
-- Instantly inbox that was talking to the lead, under a new subject.
-- Off by default for every client.
-- - pre_call_reminder_steps: [{ key, minutes_before, subject, html }]. Copy and
--   timing live here so they can change without a deploy.
-- - pre_call_reminder_sends: one row per booking + step, claimed before the
--   send, so a reminder can never go out twice.

BEGIN;

ALTER TABLE clients
    ADD COLUMN IF NOT EXISTS pre_call_reminders_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pre_call_reminder_steps JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS pre_call_reminder_sends (
    id               BIGSERIAL PRIMARY KEY,
    booking_id       UUID NOT NULL REFERENCES calendly_bookings(id) ON DELETE CASCADE,
    client_id        BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    contact_id       BIGINT REFERENCES contacts(id) ON DELETE SET NULL,
    step_key         TEXT NOT NULL,
    call_at          TIMESTAMPTZ NOT NULL,
    to_email         TEXT NOT NULL,
    eaccount         TEXT,
    subject          TEXT,
    html             TEXT,
    -- unknown = Instantly never confirmed; it may have gone out, so no retry.
    status           TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent', 'failed', 'unknown', 'skipped')),
    error_message    TEXT,
    instantly_email_id TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_pre_call_reminder_sends_step UNIQUE (booking_id, step_key)
);

CREATE INDEX IF NOT EXISTS idx_pre_call_reminder_sends_client
    ON pre_call_reminder_sends (client_id, created_at DESC);

-- Server-only table (pool bypasses RLS); nothing reads it from the browser.
ALTER TABLE pre_call_reminder_sends ENABLE ROW LEVEL SECURITY;

-- Mehlman Medical's copy. Still off until pre_call_reminders_enabled is set.
UPDATE clients
SET pre_call_reminder_steps = $json$[
    {
        "key": "day_before",
        "minutes_before": 1440,
        "subject": "Your call with Dr. Mehlman {{call_day}}",
        "html": "<p>Hi {{greeting_name}},</p><p>You're booked with Dr. Mehlman {{call_time}}.</p>{{join_line}}<p>If you have questions about the QBank or student access, reply here and I'll pass them to Dr. Mehlman before you speak.</p>{{reschedule_line}}{{signature}}"
    },
    {
        "key": "hour_before",
        "minutes_before": 60,
        "subject": "Dr. Mehlman at {{call_clock}}",
        "html": "<p>Hi {{greeting_name}},</p><p>Your call with Dr. Mehlman starts at {{call_clock}}.</p>{{join_line}}<p>Running late? Reply here and I'll let Dr. Mehlman know.</p>{{signature}}"
    }
]$json$::jsonb
WHERE slug = 'mehlman-medical'
  AND pre_call_reminder_steps = '[]'::jsonb;

COMMIT;
