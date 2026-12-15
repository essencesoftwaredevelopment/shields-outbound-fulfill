-- 0088_store_qualification.sql
-- Store qualification verdict per domain (enrichment/stages/qualifyBatch.js).
--
-- Before founder lookup, each store's product feed (or homepage) is boiled
-- down to ~500 characters of signals and the Decisions API answers one
-- predicate: is this a direct-to-consumer online store? Stores that are not
-- get job_domains.status 'skipped', so no founder, email or verification
-- lookup is spent on them.
--
-- domain_qualification is keyed by domain, not by lead (same reason as
-- domain_meta_ads: a verdict can exist for a domain that never becomes a lead).
--   qualified    last verdict (NULL = never judged)
--   probability  the predicate's probability behind that verdict
--   source       where the signals came from: 'products' | 'homepage' | 'contextdev'
--   signals      the text the predicate saw
--   checked_at   when that verdict was made (NULL = never judged)
--   error        last attempt's error (NULL when the last attempt succeeded);
--                a failed attempt keeps the previous verdict
--
-- job_domains.qualify_status records what this job did for the domain
-- ('checked' | 'reused' | 'error'), so a retried step skips finished domains.
--
-- Server-only table: RLS enabled with no policies (app connects as postgres).

BEGIN;

CREATE TABLE IF NOT EXISTS domain_qualification (
    agency_id           TEXT NOT NULL,
    domain_normalized   TEXT NOT NULL,
    qualified           BOOLEAN,
    probability         REAL,
    source              TEXT,
    signals             TEXT,
    checked_at          TIMESTAMPTZ,
    error               TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (agency_id, domain_normalized)
);

ALTER TABLE domain_qualification ENABLE ROW LEVEL SECURITY;

ALTER TABLE job_domains ADD COLUMN IF NOT EXISTS qualify_status TEXT;

COMMIT;
