-- "Uses Klaviyo: Yes" builds the set of a client's Klaviyo contacts once per
-- lead-list query (insight_uses_klaviyo_yes in routes/leads.js). Without an
-- index that set is a sequential scan of all of contact_insights (288 MB,
-- ~37k pages read from disk on ESSENCE Retention). This partial index holds
-- only the Klaviyo rows, so the set comes from an index-only scan.
--
-- CONCURRENTLY cannot run inside a transaction: run the statement on its own,
-- not wrapped in BEGIN/COMMIT. IF NOT EXISTS makes a second run a no-op.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contact_insights_client_klaviyo_yes
    ON contact_insights (agency_id, client_id, contact_id)
    WHERE uses_klaviyo IS TRUE;
