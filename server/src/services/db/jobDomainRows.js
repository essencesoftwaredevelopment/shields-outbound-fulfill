/**
 * Preview and download rows for a job that created no leads. Leads are written
 * by the founder and email stages, so a job that ran only the store check or
 * only Meta ads has none, and the usual lead-based rows come back empty. These
 * rows list the job's stores instead, in upload order, with the same columns.
 */
import { pool } from '../../config/db.js';
import { formatMetaActiveAds, formatStoreCheck, getUnifiedRowHeaders } from './jobs.js';

const BLANK_LEAD = { founder_name: '', email: '', email_status: '', first_name: '', last_name: '', personalization: '' };

/** True when the job has stores but not a single lead row. */
export async function jobHasNoLeads(jobId) {
    const result = await pool.query(
        `SELECT NOT EXISTS (SELECT 1 FROM contacts c WHERE c.job_id = $1 AND c.role_type = 'founder') AS no_leads,
                EXISTS (SELECT 1 FROM job_domains jd WHERE jd.job_id = $1) AS has_stores`,
        [jobId]
    );
    return result.rows[0]?.no_leads === true && result.rows[0]?.has_stores === true;
}

/**
 * @param {string} jobId
 * @param {{ shoppingAudit?: boolean, metaAds?: boolean, storeCheck?: boolean, limit?: number|string|null, offset?: number|string }} [opts]
 *        limit null returns every store (the download); otherwise one page of at most 500.
 */
export async function listJobDomainRows(jobId, { shoppingAudit = false, metaAds = false, storeCheck = false, limit = null, offset = 0 } = {}) {
    const paged = limit != null;
    const parsedLimit = paged ? Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500) : null;
    const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);
    const result = await pool.query(
        `SELECT jd.domain_normalized AS domain,
                dq.qualified AS store_check_qualified,
                dq.probability AS store_check_probability,
                dq.error AS store_check_error,
                dma.active_ads AS meta_active_ads,
                COUNT(*) OVER()::int AS _total_count
           FROM job_domains jd
           LEFT JOIN domain_qualification dq
                  ON dq.agency_id = jd.agency_id AND dq.domain_normalized = jd.domain_normalized
           LEFT JOIN domain_meta_ads dma
                  ON dma.agency_id = jd.agency_id AND dma.domain_normalized = jd.domain_normalized
          WHERE jd.job_id = $1
          ORDER BY jd.sort_order ASC, jd.domain_normalized ASC
          ${paged ? 'LIMIT $2 OFFSET $3' : ''}`,
        paged ? [jobId, parsedLimit, parsedOffset] : [jobId]
    );
    const total = result.rows[0]?._total_count ?? 0;
    const rows = result.rows.map((row) => ({
        domain: row.domain,
        ...BLANK_LEAD,
        ...(storeCheck ? formatStoreCheck(row) : {}),
        ...(metaAds ? { meta_active_ads: formatMetaActiveAds(row.meta_active_ads) } : {})
    }));
    return {
        rows,
        total,
        limit: parsedLimit ?? total,
        offset: paged ? parsedOffset : 0,
        hasMore: paged ? parsedOffset + rows.length < total : false,
        shoppingAudit,
        metaAds,
        storeCheck,
        headers: getUnifiedRowHeaders(shoppingAudit, metaAds, storeCheck)
    };
}
