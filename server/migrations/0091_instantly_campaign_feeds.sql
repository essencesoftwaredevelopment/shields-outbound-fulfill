-- 0091_instantly_campaign_feeds.sql
-- Campaign feeds (Sending tab): each Instantly campaign is fed from its own
-- Shields lead list, in list order, a little at a time. Instantly only ever
-- holds a few days of each campaign's new leads; the list in Shields is the
-- plan. Runs reuse the refill engine (services/instantlyRefill.js) and are
-- recorded in instantly_refill_runs with feed_id set; the older client-level
-- refill (clients.instantly_refill_*) keeps feed_id NULL. Removing a feed
-- removes its runs, so they never show up as client-level refill runs.

BEGIN;

CREATE TABLE IF NOT EXISTS instantly_campaign_feeds (
    id                    BIGSERIAL PRIMARY KEY,
    agency_id             TEXT NOT NULL,
    client_id             BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    instantly_campaign_id TEXT NOT NULL,
    lead_list_id          BIGINT REFERENCES lead_lists(id) ON DELETE SET NULL,
    enabled               BOOLEAN NOT NULL DEFAULT FALSE,
    backlog_days          INTEGER NOT NULL DEFAULT 1 CHECK (backlog_days BETWEEN 1 AND 5),
    last_run_at           TIMESTAMPTZ,
    -- ntfy alert state, same shape as clients.instantly_refill_alerts (0074).
    alerts                JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- How the list stands against the campaign (ready / sent / skipped …).
    -- Counting a 50k list takes 10-30s, so it is stored: after every run, and
    -- in the background when the tab finds it stale or the list changed.
    list_stats            JSONB,
    list_stats_at         TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_instantly_campaign_feeds_campaign
    ON instantly_campaign_feeds (client_id, instantly_campaign_id);

-- Server-only table (pool bypasses RLS); nothing reads it from the browser.
ALTER TABLE instantly_campaign_feeds ENABLE ROW LEVEL SECURITY;

ALTER TABLE instantly_refill_runs
    ADD COLUMN IF NOT EXISTS feed_id BIGINT REFERENCES instantly_campaign_feeds(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_instantly_refill_runs_feed
    ON instantly_refill_runs (feed_id, started_at DESC)
    WHERE feed_id IS NOT NULL;

COMMIT;
