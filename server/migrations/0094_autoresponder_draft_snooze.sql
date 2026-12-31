-- 0094_autoresponder_draft_snooze.sql
-- Purpose: "Follow up later" when archiving an interested autoresponder draft.
-- The draft waits as 'snoozed' and goes back to pending_review at resurface_at
-- (services/draftResurface.js). resurface_at stays set afterwards, so the review
-- list can sort and label the draft by the day it came back.
-- Apply before deploying the server that writes 'snoozed'.

BEGIN;

ALTER TABLE interested_autoresponder_drafts
    ADD COLUMN IF NOT EXISTS resurface_at TIMESTAMPTZ;

ALTER TABLE interested_autoresponder_drafts
    DROP CONSTRAINT IF EXISTS ck_interested_autoresponder_drafts_status;

ALTER TABLE interested_autoresponder_drafts
    ADD CONSTRAINT ck_interested_autoresponder_drafts_status
        CHECK (status IN (
            'researching',
            'pending_review',
            'snoozed',
            'blocked_missing_thread',
            'sent',
            'cancelled',
            'expired',
            'generation_failed'
        ));

-- A snoozed draft holds the thread's one open slot, so it can always come back.
DROP INDEX IF EXISTS uq_interested_autoresponder_drafts_open_thread;
CREATE UNIQUE INDEX uq_interested_autoresponder_drafts_open_thread
    ON interested_autoresponder_drafts (contact_id, campaign_id)
    WHERE status IN ('researching', 'pending_review', 'blocked_missing_thread', 'snoozed');

CREATE INDEX IF NOT EXISTS idx_interested_autoresponder_drafts_resurface
    ON interested_autoresponder_drafts (resurface_at)
    WHERE status = 'snoozed';

COMMIT;
