import { pool } from '../../config/db.js';

/**
 * Job domains in this batch that still need a qualification verdict this job:
 * not dedupe/DNS/gate-skipped and not already handled by an earlier attempt.
 */
export async function listQualifyWork(jobId, domains) {
    if (!domains?.length) return [];
    const result = await pool.query(
        `SELECT jd.domain_normalized
           FROM unnest($2::text[]) AS batch(domain_normalized)
           JOIN job_domains jd ON jd.job_id = $1 AND jd.domain_normalized = batch.domain_normalized
          WHERE jd.status <> 'skipped'
            AND jd.qualify_status IS NULL`,
        [jobId, domains]
    );
    return result.rows.map((r) => r.domain_normalized);
}

/** domain → { qualified, checked_at, error } for the agency. */
export async function loadDomainQualification(agencyId, domains) {
    const map = new Map();
    if (!domains?.length) return map;
    const result = await pool.query(
        `SELECT domain_normalized, qualified, checked_at, error
           FROM domain_qualification
          WHERE agency_id = $1 AND domain_normalized = ANY($2::text[])`,
        [agencyId, domains]
    );
    for (const row of result.rows) map.set(row.domain_normalized, row);
    return map;
}

/**
 * Save verdicts and mark the job's domains (both writes are idempotent).
 *
 * @param {{ agencyId: string, jobId: string, results: Array<{
 *   domain: string, status: 'checked' | 'reused' | 'error', qualified?: boolean | null,
 *   probability?: number | null, source?: string | null, signals?: string | null,
 *   error?: string | null }> }} args
 */
export async function saveQualifyResults({ agencyId, jobId, results }) {
    if (!results?.length) return;
    const fresh = results.filter((r) => r.status === 'checked' || r.status === 'error');
    if (fresh.length) {
        const ok = (r) => r.status === 'checked';
        await pool.query(
            `INSERT INTO domain_qualification AS d
                    (agency_id, domain_normalized, qualified, probability, source, signals, checked_at, error, updated_at)
             SELECT $1, r.domain, r.qualified, r.probability, r.source, r.signals,
                    CASE WHEN r.error IS NULL THEN NOW() END,
                    r.error, NOW()
               FROM unnest($2::text[], $3::boolean[], $4::real[], $5::text[], $6::text[], $7::text[])
                    AS r(domain, qualified, probability, source, signals, error)
             ON CONFLICT (agency_id, domain_normalized) DO UPDATE SET
                -- A failed attempt keeps the last verdict and when it was made.
                qualified = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.qualified ELSE d.qualified END,
                probability = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.probability ELSE d.probability END,
                source = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.source ELSE d.source END,
                signals = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.signals ELSE d.signals END,
                checked_at = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.checked_at ELSE d.checked_at END,
                error = EXCLUDED.error,
                updated_at = NOW()`,
            [
                agencyId,
                fresh.map((r) => r.domain),
                fresh.map((r) => (ok(r) ? r.qualified === true : null)),
                fresh.map((r) => (ok(r) && Number.isFinite(r.probability) ? r.probability : null)),
                fresh.map((r) => (ok(r) ? r.source || null : null)),
                fresh.map((r) => (ok(r) ? r.signals || null : null)),
                fresh.map((r) => (ok(r) ? null : String(r.error || 'error').slice(0, 500)))
            ]
        );
    }
    await pool.query(
        `UPDATE job_domains jd
            SET qualify_status = r.status, updated_at = NOW()
           FROM unnest($2::text[], $3::text[]) AS r(domain, status)
          WHERE jd.job_id = $1 AND jd.domain_normalized = r.domain`,
        [jobId, results.map((r) => r.domain), results.map((r) => r.status)]
    );
}

/**
 * Gate: batch domains judged "not qualified" skip founder lookup and every
 * later stage. Same mechanism as the Meta ads gate (status 'skipped'), plus a
 * flag recording why. Domains whose check failed are never gated. Reads the
 * stored verdicts, so a retried step still gates domains an earlier attempt judged.
 *
 * @returns {Promise<number>} domains newly gated
 */
export async function gateUnqualifiedJobDomains({ agencyId, jobId, domains }) {
    if (!domains?.length) return 0;
    const result = await pool.query(
        `UPDATE job_domains jd
            SET status = 'skipped',
                -- Merged by hand: jsonb_set writes nothing when _enrichment does not exist yet.
                raw_row = COALESCE(jd.raw_row, '{}'::jsonb) || jsonb_build_object(
                    '_enrichment',
                    COALESCE(jd.raw_row->'_enrichment', '{}'::jsonb) || '{"notQualified": true}'::jsonb
                ),
                updated_at = NOW()
           FROM domain_qualification d
          WHERE jd.job_id = $2
            AND jd.domain_normalized = ANY($3::text[])
            AND jd.status IN ('pending', 'processing')
            AND jd.qualify_status IN ('checked', 'reused')
            AND d.agency_id = $1
            AND d.domain_normalized = jd.domain_normalized
            AND d.qualified = false`,
        [agencyId, jobId, domains]
    );
    return result.rowCount || 0;
}

export const QUALIFY_STAT_KEYS = [
    'checked', 'reused', 'qualified', 'notQualified', 'errors', 'gated',
    'fromProducts', 'fromHomepage', 'fromContextDev', 'rateLimited', 'credits'
];

/** Atomic tally on jobs.options.storeQualifyStats (read by the Pipeline card via Realtime). */
export async function incrementQualifyStats(jobId, agencyId, delta) {
    const values = QUALIFY_STAT_KEYS.map((k) => Math.max(0, Math.round(Number(delta?.[k]) || 0)));
    if (!values.some((v) => v > 0) && !delta?.lastError) return;
    const pairs = QUALIFY_STAT_KEYS.map(
        (k, i) => `'${k}', COALESCE((options->'storeQualifyStats'->>'${k}')::numeric, 0) + $${i + 3}`
    ).join(',\n                    ');
    const errorParam = `$${QUALIFY_STAT_KEYS.length + 3}`;
    await pool.query(
        `UPDATE jobs SET options = jsonb_set(
                COALESCE(options, '{}'::jsonb),
                '{storeQualifyStats}',
                jsonb_build_object(
                    ${pairs},
                    'lastError', COALESCE(${errorParam}, options->'storeQualifyStats'->>'lastError')
                ),
                true
            ),
            updated_at = NOW()
          WHERE id = $1 AND agency_id = $2`,
        [jobId, agencyId, ...values, delta?.lastError ? String(delta.lastError).slice(0, 300) : null]
    );
}
