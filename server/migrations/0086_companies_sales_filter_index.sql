-- All Leads filters on estimated monthly sales (often together with country
-- and domain) looked each candidate up by companies_pkey. That heap row is
-- wide, and the matches are not the newest contacts, so the created_at walk
-- fetched a company for a long prefix of the client (about 42s on the largest
-- one). idx_companies_id_country_cover answered country and domain only, so
-- sales still left the index.
--
-- idx_companies_id_filter_cover replaces it and adds the other narrow filter
-- columns. idx_companies_client_sales lets a sales comparison start from the
-- companies that pass, instead of from the newest contact.
--
-- Applied to prod 2026-12-11. CONCURRENTLY cannot run inside a transaction:
-- run each statement on its own, not wrapped in BEGIN/COMMIT. IF NOT EXISTS
-- makes a second run a no-op.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_companies_id_filter_cover
    ON companies (id)
    INCLUDE (
        agency_id,
        client_id,
        country_code,
        domain_normalized,
        est_monthly_sales_usd,
        store_platform,
        store_state,
        storeleads_synced_at
    );

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_companies_client_sales
    ON companies (client_id, est_monthly_sales_usd)
    INCLUDE (id, agency_id, country_code, domain_normalized)
    WHERE est_monthly_sales_usd IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS idx_companies_id_country_cover;
