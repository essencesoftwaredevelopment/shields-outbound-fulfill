-- 0093_assessment_sessions.sql
-- Purpose: one row per Klaviyo assessment (quiz) session on
-- essenceretention.com, posted by the page as the visitor goes through it.
-- - contact_id: the lead, from a signed ?lead= link or an exact email match.
-- - is_test: ?test=true sessions. Kept, but left out of the lead timeline;
--   filter them out of any report.
-- - Everything in summary/snapshot/details is self-reported by the visitor.
-- The lead timeline reads this table directly (GET /leads/:contactId/events),
-- so apply this before deploying the server.

BEGIN;

CREATE TABLE IF NOT EXISTS assessment_sessions (
    id                  BIGSERIAL PRIMARY KEY,
    agency_id           TEXT NOT NULL,
    client_id           BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    session_id          TEXT NOT NULL,
    contact_id          BIGINT REFERENCES contacts(id) ON DELETE SET NULL,
    matched_by          TEXT CHECK (matched_by IN ('link', 'email')),
    email               TEXT,
    is_test             BOOLEAN NOT NULL DEFAULT FALSE,
    version             TEXT,
    screen              TEXT,
    last_event          TEXT NOT NULL,
    -- The page's own clock; only used to ignore requests that arrive late.
    last_event_at       TIMESTAMPTZ NOT NULL,
    answers             JSONB NOT NULL DEFAULT '{}'::jsonb,
    snapshot            JSONB,
    -- Questions and answers as the visitor read them, one per line.
    summary             TEXT,
    -- Latest properties per event, e.g. {"booked": {"meeting_start": …}}.
    details             JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Our clock from here on.
    started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at        TIMESTAMPTZ,
    booking_started_at  TIMESTAMPTZ,
    booked_at           TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_assessment_sessions_session UNIQUE (client_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_assessment_sessions_contact
    ON assessment_sessions (contact_id, started_at DESC)
    WHERE contact_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_assessment_sessions_client_started
    ON assessment_sessions (client_id, started_at DESC);

-- Server-only table (pool bypasses RLS); nothing reads it from the browser.
ALTER TABLE assessment_sessions ENABLE ROW LEVEL SECURITY;

COMMIT;
