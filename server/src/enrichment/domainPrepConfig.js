/** DNS domain-prep tuning (shared by Vercel enrichment + PM2 jobPipeline). */
export const DNS_QUERY_TIMEOUT_MS = Math.max(
    500,
    parseInt(process.env.DOMAIN_PREP_DNS_TIMEOUT_MS || '2500', 10)
);

// 50 at a time, with 4 record lookups each, flooded the resolver on a 30k job
// and marked live stores unknown (job 1797311877028-0bwmlg: 26,602 of 30,986).
export const DNS_CHECK_CONCURRENCY = Math.max(
    1,
    parseInt(process.env.DOMAIN_PREP_DNS_CONCURRENCY || '20', 10)
);

/** Second, gentler pass for domains the first pass could not classify. */
export const DNS_RECHECK_CONCURRENCY = Math.max(
    1,
    parseInt(process.env.DOMAIN_PREP_DNS_RECHECK_CONCURRENCY || '10', 10)
);

/** Wall-clock cap on the recheck pass so a huge job can't stall domain prep. */
export const DNS_RECHECK_BUDGET_MS = Math.max(
    0,
    parseInt(process.env.DOMAIN_PREP_DNS_RECHECK_BUDGET_MS || '120000', 10)
);

/** How often to poll cancel/pause during DNS (avoid a DB round-trip per domain). */
export const DOMAIN_PREP_CANCEL_CHECK_EVERY = Math.max(
    1,
    parseInt(process.env.DOMAIN_PREP_CANCEL_CHECK_EVERY || '50', 10)
);

/**
 * Include-mode reruns are often entirely domains that already have companies.
 * Above the placeholder-contact cap, the company upsert's only output (ids) is
 * discarded, so there is nothing to write. Smaller runs still need those ids.
 *
 * @param {{ total?: number, new?: number }} stats
 * @param {number} [maxPlaceholderDomains]
 */
export function shouldUpsertInitialDomains(stats, maxPlaceholderDomains = 5000) {
    const total = Number(stats?.total) || 0;
    const created = Number(stats?.new);
    if (!total) return false;
    if (created !== 0) return true;
    return total <= maxPlaceholderDomains;
}
