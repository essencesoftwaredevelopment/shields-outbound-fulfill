/**
 * SQL job orchestration — replaces Firestore jobs / activeJob / jobQueue.
 */

import { metaAdsJobState } from '../../enrichment/metaAdsOptions.js';
import { storeQualifyJobState } from '../../enrichment/storeQualifyOptions.js';
import { pool } from '../../config/db.js';
import { normalizeDomain } from '../../utils/domain.js';
import { parse as csvParse } from 'csv-parse/sync';
import { mergeEnrichmentIntoRawRow } from '../enrichmentCohort.js';
import { SIGNAL_ISSUE_LABELS } from '../shoppingAudit/constants.js';
import { formatPriceUsd, humanizeProductShort } from '../shoppingAudit/utils.js';

/** Domains eligible for enrichment stages (cohort + not founder-excluded this job). */
const COHORT_ELIGIBLE_SQL = `
    AND COALESCE(jd.raw_row->'_enrichment'->>'founderExcluded', 'false') <> 'true'
    AND COALESCE(jd.raw_row->'_enrichment'->>'inEmailCohort', 'true') = 'true'`;

/**
 * FROM/JOIN for enrichment contact queues (email / verify / personalize).
 *
 * When `domainsParamIndex` is set, drive from `unnest($n::text[])` so Postgres
 * starts at the batch domains (`idx_companies_agency_domain` → `job_domains_pkey`)
 * instead of scanning every `job_domains` row for the job and joining companies
 * via the trigram GIN index (job 1787155726011-2lozbz: ~80–90s per batch).
 *
 * Exported for unit tests that lock the join order.
 */
export function enrichmentQueueFromJoinSql(domainsParamIndex = null) {
    if (domainsParamIndex != null) {
        return `FROM unnest($${domainsParamIndex}::text[]) AS batch(domain_normalized)
         JOIN companies co ON co.agency_id = $1 AND co.domain_normalized = batch.domain_normalized
         JOIN job_domains jd ON jd.job_id = $3 AND jd.domain_normalized = co.domain_normalized
         JOIN contacts c ON c.company_id = co.id AND c.agency_id = $1`;
    }
    return `FROM contacts c
         JOIN companies co ON co.id = c.company_id AND co.agency_id = $1
         JOIN job_domains jd ON jd.job_id = $3 AND jd.domain_normalized = co.domain_normalized`;
}

/**
 * job_domains marked `skipped` must never re-enter enrichment queues — whether
 * skipped by dedupe (skip mode) or by the shopping-audit matched-only gate.
 * Reprocess mode used to bypass this, but reprocess dedupe marks nothing as
 * skipped, so the bypass only ever leaked audit-skipped (unmatched) domains
 * into email/verification queues.
 */
function skippedJobDomainSql() {
    return `AND jd.status <> 'skipped'`;
}

function resolvePipelineMode(options = {}, stages = {}) {
    if (options.pipelineMode === 'shopping_audit') return 'shopping_audit';
    if (options.nicheId === 'shopping_audit' || options.industry === 'shopping_audit') {
        return 'shopping_audit';
    }
    if (stages?.shopifyCatalog) return 'shopping_audit';
    return options.pipelineMode || 'standard';
}

export function jobRowToState(row) {
    if (!row) return null;
    const options = row.options || {};
    const stages = row.stages || {};
    return {
        id: row.id,
        status: row.status,
        error: row.error,
        paused: !!row.paused,
        pausedAt: row.paused_at ? new Date(row.paused_at).toISOString() : null,
        resumedAt: row.resumed_at ? new Date(row.resumed_at).toISOString() : null,
        cancelled: !!row.cancelled,
        fileName: row.file_name,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        stages: row.stages || {},
        activityMessage: options.activityMessage || null,
        activityUpdatedAt: options.activityUpdatedAt || null,
        timingLog: Array.isArray(options.timingLog) ? options.timingLog : [],
        timingTotals: options.timingTotals && typeof options.timingTotals === 'object'
            ? options.timingTotals
            : {},
        dedupeStats: row.dedupe_stats || null,
        dedupeStrategy: options.dedupeStrategy || 'skip',
        pipelineMode: resolvePipelineMode(options, stages),
        sqlClientId: row.client_id,
        clientId: row.client_slug,
        uid: row.agency_id,
        skipFounderFinder: !!options.skipFounderFinder,
        skipEmailFinder: !!options.skipEmailFinder,
        skipVerification: !!options.skipVerification,
        findFounder: options.findFounder !== false,
        emailVerificationProvider: options.emailVerificationProvider || 'trykitt',
        columnMapping: options.columnMapping || { domain: 'domain', founder: '', email: '' },
        industry: options.industry || null,
        nicheId: options.nicheId || null,
        nicheLabel: options.nicheLabel || null,
        personalizeFirstLine: !!options.personalizeFirstLine,
        productPromptVersion: options.productPromptVersion || 'old',
        productPromptProducts: options.productPromptProducts,
        skipDomainCheck: !!options.skipDomainCheck,
        cost: Number(row.cost) || 0,
        uploadStatus: row.upload_status,
        isActive: !!row.is_active,
        executionRunner: options.executionRunner || 'pm2',
        // Auto-add to Instantly (Pipeline tab card): target campaign + running tally.
        autoInstantly: options.autoInstantly?.campaignId
            ? {
                campaignId: options.autoInstantly.campaignId,
                campaignName: options.autoInstantly.campaignName || null
            }
            : null,
        autoInstantlyStats: options.autoInstantlyStats || null,
        // Meta ad count (Pipeline tab card): config + running tally.
        metaAds: metaAdsJobState(options),
        // Store qualification (Pipeline tab card): running tally.
        storeQualify: storeQualifyJobState(options)
    };
}

export function inMemoryJobFromRow(row, apiKeys = {}) {
    const base = jobRowToState(row);
    if (!base) return null;
    const options = row.options || {};
    const timing = {
        timingLog: Array.isArray(options.timingLog) ? options.timingLog : [],
        timingTotals: options.timingTotals && typeof options.timingTotals === 'object'
            ? options.timingTotals
            : {}
    };
    return {
        ...base,
        ...timing,
        apiKeys,
        pricing: null,
        tmpDir: null,
        paths: {},
        __persistedOnce: true,
        __updateCounter: 0,
        __lastStatus: base.status,
        dedupeStrategy: options.dedupeStrategy || 'skip',
        pipelineMode: resolvePipelineMode(options, row.stages || {}),
        skipFounderFinder: !!options.skipFounderFinder,
        skipEmailFinder: !!options.skipEmailFinder,
        skipVerification: !!options.skipVerification,
        skipDomainCheck: !!options.skipDomainCheck,
        findFounder: options.findFounder !== false,
        industry: options.industry || options.nicheId || null,
        nicheId: options.nicheId || null,
        nicheLabel: options.nicheLabel || null,
        personalizeFirstLine: !!options.personalizeFirstLine,
        productPromptVersion: options.productPromptVersion || 'old',
        productPromptProducts: Number.isFinite(options.productPromptProducts) ? options.productPromptProducts : 3,
        emailVerificationProvider: options.emailVerificationProvider || 'trykitt',
        columnMapping: options.columnMapping || { domain: 'domain', founder: '', email: '' }
    };
}

export function parseDomainsFromBuffer(buffer, domainColumn = 'domain') {
    const text = Buffer.isBuffer(buffer) ? buffer.toString('utf-8') : String(buffer || '');
    const records = csvParse(text, { columns: true, skip_empty_lines: true, trim: true });
    const seen = new Set();
    const domains = [];
    for (const row of records) {
        const domain = normalizeDomain(row[domainColumn] || row.domain);
        if (domain && !seen.has(domain)) {
            seen.add(domain);
            domains.push({ domain, raw: row });
        }
    }
    return domains;
}

export async function insertJob({
    id,
    agencyId,
    clientId,
    clientSlug,
    fileName,
    options = {},
    status = 'queued'
}) {
    await pool.query(
        `INSERT INTO jobs (
            id, agency_id, client_id, client_slug, status, file_name, options, stages
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
        [
            id,
            agencyId,
            clientId,
            clientSlug,
            status,
            fileName,
            JSON.stringify(options),
            JSON.stringify(options.initialStages || {})
        ]
    );
}

/** Rows per INSERT. One transaction, array-bound, so a 50k upload is tens of statements not hundreds. */
export const JOB_DOMAIN_INSERT_CHUNK = 2000;

const DOMAIN_STATUS_BATCH = 500;

/**
 * Insert a job's domains. Everything domain prep can know at upload is written
 * here, so prep does not rewrite every row again:
 *  - `columnMapping`: the upload column rules (`_enrichment` cohort flags) are
 *    stamped on raw_row. Leave it out and prep stamps them later.
 *  - `dnsSkipped`: the DNS check is off for this job, so the DNS cell is
 *    written as 'skipped' now.
 */
export async function bulkInsertJobDomains(jobId, agencyId, domainEntries, { columnMapping = null, dnsSkipped = false } = {}) {
    if (!domainEntries.length) return 0;
    const dnsStatus = dnsSkipped ? 'skipped' : null;
    const client = await pool.connect();
    let inserted = 0;
    try {
        await client.query('BEGIN');
        for (let i = 0; i < domainEntries.length; i += JOB_DOMAIN_INSERT_CHUNK) {
            const chunk = domainEntries.slice(i, i + JOB_DOMAIN_INSERT_CHUNK);
            const domains = new Array(chunk.length);
            const sortOrders = new Array(chunk.length);
            const rawRows = new Array(chunk.length);
            for (let j = 0; j < chunk.length; j++) {
                const entry = chunk[j];
                domains[j] = entry.domain;
                sortOrders[j] = String(i + j);
                const raw = columnMapping ? mergeEnrichmentIntoRawRow(entry.raw || {}, columnMapping) : entry.raw;
                rawRows[j] = raw ? JSON.stringify(raw) : '{}';
            }
            await client.query(
                `INSERT INTO job_domains (job_id, agency_id, domain_normalized, status, sort_order, raw_row, dns_status, dns_checked_at)
                 SELECT $1, $2, d.domain, 'pending', d.sort_order::integer, d.raw_row::jsonb,
                        $6::text, CASE WHEN $6::text IS NULL THEN NULL ELSE NOW() END
                 FROM unnest($3::text[], $4::text[], $5::text[]) AS d(domain, sort_order, raw_row)
                 ON CONFLICT (job_id, domain_normalized) DO NOTHING`,
                [jobId, agencyId, domains, sortOrders, rawRows, dnsStatus]
            );
            inserted += chunk.length;
        }
        await client.query('COMMIT');
        return inserted;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

export async function markJobDomainsSkipped(jobId, domains) {
    if (!domains?.length) return;
    for (let offset = 0; offset < domains.length; offset += DOMAIN_STATUS_BATCH) {
        const chunk = domains.slice(offset, offset + DOMAIN_STATUS_BATCH);
        await pool.query(
            `UPDATE job_domains SET status = 'skipped', updated_at = NOW()
             WHERE job_id = $1 AND domain_normalized = ANY($2::text[])`,
            [jobId, chunk]
        );
    }
}

/**
 * The batch's domains that are not marked 'skipped' (dedupe, DNS, the
 * shopping-audit matched-only gate, the Meta-ads gate), in input order.
 */
export async function filterUnskippedJobDomains(jobId, domains) {
    if (!domains?.length) return [];
    const result = await pool.query(
        `SELECT domain_normalized FROM job_domains
          WHERE job_id = $1 AND domain_normalized = ANY($2::text[]) AND status = 'skipped'`,
        [jobId, domains]
    );
    if (!result.rows.length) return domains;
    const skipped = new Set(result.rows.map((r) => r.domain_normalized));
    return domains.filter((d) => !skipped.has(d));
}

/**
 * List pending job_domains rows for a job.
 * @param {string} jobId
 * @param {number|null|undefined} [limit] - When set, caps rows returned (e.g. 1 for existence checks).
 *   Omit to return all pending domains — required for uploads larger than 10k.
 */
export async function listPendingJobDomains(jobId, limit) {
    const params = [jobId];
    let sql = `SELECT domain_normalized, raw_row, sort_order, dns_status, dns_checked_at
         FROM job_domains
         WHERE job_id = $1 AND status = 'pending'
         ORDER BY sort_order ASC`;
    if (limit != null && Number.isFinite(Number(limit)) && Number(limit) > 0) {
        sql += ' LIMIT $2';
        params.push(Number(limit));
    }
    const result = await pool.query(sql, params);
    return result.rows;
}

export async function countJobDomainsByStatus(jobId) {
    const result = await pool.query(
        `SELECT status, COUNT(*)::int AS count
         FROM job_domains WHERE job_id = $1 GROUP BY status`,
        [jobId]
    );
    const map = { pending: 0, processing: 0, done: 0, skipped: 0 };
    for (const row of result.rows) {
        map[row.status] = row.count;
    }
    return map;
}

export async function markJobDomainProcessing(jobId, domain) {
    await pool.query(
        `UPDATE job_domains SET status = 'processing', updated_at = NOW()
         WHERE job_id = $1 AND domain_normalized = $2`,
        [jobId, domain]
    );
}

export async function markJobDomainDone(jobId, domain) {
    await markJobDomainsDone(jobId, [domain]);
}

/** Mark many job_domains rows done in chunked UPDATEs. */
export async function markJobDomainsDone(jobId, domains) {
    if (!domains?.length) return;
    for (let offset = 0; offset < domains.length; offset += DOMAIN_STATUS_BATCH) {
        const chunk = domains.slice(offset, offset + DOMAIN_STATUS_BATCH);
        await pool.query(
            `UPDATE job_domains SET status = 'done', updated_at = NOW()
             WHERE job_id = $1 AND domain_normalized = ANY($2::text[])`,
            [jobId, chunk]
        );
    }
}

/** Stamp founderExcluded on many domains (CSV "Not Found" founder). */
export async function markJobDomainsFounderExcluded(jobId, domains) {
    if (!domains?.length) return;
    for (let offset = 0; offset < domains.length; offset += DOMAIN_STATUS_BATCH) {
        const chunk = domains.slice(offset, offset + DOMAIN_STATUS_BATCH);
        await pool.query(
            `UPDATE job_domains
             SET raw_row = jsonb_set(
                     COALESCE(raw_row, '{}'::jsonb),
                     '{_enrichment,founderExcluded}',
                     'true'::jsonb,
                     true
                 ),
                 updated_at = NOW()
             WHERE job_id = $1 AND domain_normalized = ANY($2::text[])`,
            [jobId, chunk]
        );
    }
}

export async function loadSerperCacheMap(jobId) {
    const result = await pool.query(
        `SELECT domain_normalized, payload FROM job_serper_cache WHERE job_id = $1`,
        [jobId]
    );
    const map = {};
    for (const row of result.rows) {
        map[row.domain_normalized] = row.payload || {};
    }
    return map;
}

export async function upsertSerperCacheBatch(jobId, entries) {
    if (!entries.length) return;
    const values = [];
    const params = [jobId];
    let idx = 2;
    for (const { domain, payload } of entries) {
        values.push(`($1, $${idx}, $${idx + 1}::jsonb)`);
        params.push(domain, JSON.stringify(payload || {}));
        idx += 2;
    }
    await pool.query(
        `INSERT INTO job_serper_cache (job_id, domain_normalized, payload)
         VALUES ${values.join(', ')}
         ON CONFLICT (job_id, domain_normalized)
         DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        params
    );
}

export async function persistJobState(job, { includeTiming = true } = {}) {
    const activityFields = {
        activityMessage: job.activity?.message || null,
        activityUpdatedAt: job.activity?.updatedAt || null
    };

    const optionsPatch = includeTiming
        ? {
            dedupeStrategy: job.dedupeStrategy,
            pipelineMode: job.pipelineMode || 'standard',
            skipFounderFinder: job.skipFounderFinder,
            skipEmailFinder: job.skipEmailFinder,
            skipVerification: job.skipVerification,
            skipDomainCheck: job.skipDomainCheck,
            findFounder: job.findFounder,
            emailVerificationProvider: job.emailVerificationProvider,
            columnMapping: job.columnMapping,
            industry: job.industry,
            nicheId: job.nicheId,
            nicheLabel: job.nicheLabel,
            personalizeFirstLine: job.personalizeFirstLine,
            productPromptVersion: job.productPromptVersion,
            productPromptProducts: job.productPromptProducts,
            ...activityFields,
            timingLog: Array.isArray(job.timingLog) ? job.timingLog : [],
            timingTotals: job.timingTotals && typeof job.timingTotals === 'object' ? job.timingTotals : {}
        }
        : activityFields;

    await pool.query(
        `UPDATE jobs SET
            status = $2,
            paused = $3,
            cancelled = $4,
            error = $5,
            cost = $6,
            stages = $7::jsonb,
            dedupe_stats = $8::jsonb,
            options = COALESCE(options, '{}'::jsonb) || $9::jsonb,
            updated_at = NOW(),
            completed_at = CASE WHEN $10::timestamptz IS NOT NULL THEN $10::timestamptz ELSE completed_at END,
            paused_at = CASE WHEN $11::timestamptz IS NOT NULL THEN $11::timestamptz ELSE paused_at END,
            resumed_at = CASE WHEN $12::timestamptz IS NOT NULL THEN $12::timestamptz ELSE resumed_at END
         WHERE id = $1
           AND (status IS DISTINCT FROM 'completed' OR $2::text = 'completed')`,
        [
            job.id,
            job.status,
            !!job.paused,
            !!job.cancelled,
            job.error || null,
            typeof job.cost === 'number' ? job.cost : 0,
            JSON.stringify(job.stages || {}),
            job.dedupeStats ? JSON.stringify(job.dedupeStats) : null,
            JSON.stringify(optionsPatch),
            job.completedAt || null,
            job.pausedAt || null,
            job.resumedAt || null
        ]
    );
}

export async function setActiveJob(jobId, agencyId, clientId) {
    await pool.query(
        `UPDATE jobs SET is_active = FALSE, updated_at = NOW()
         WHERE agency_id = $1 AND client_id = $2 AND is_active = TRUE`,
        [agencyId, clientId]
    );
    await pool.query(
        `UPDATE jobs SET is_active = TRUE, updated_at = NOW() WHERE id = $1`,
        [jobId]
    );
}

export async function updateActiveJobStatus(jobId, uploadStatus, extra = {}) {
    await pool.query(
        `UPDATE jobs SET
            upload_status = COALESCE($2, upload_status),
            upload_error = COALESCE($3, upload_error),
            upload_metrics = COALESCE($4::jsonb, upload_metrics),
            status = COALESCE($5, status),
            updated_at = NOW()
         WHERE id = $1`,
        [
            jobId,
            uploadStatus ?? null,
            extra.uploadError ?? null,
            extra.uploadMetrics ? JSON.stringify(extra.uploadMetrics) : null,
            extra.status ?? null
        ]
    );
}

export async function getJobById(jobId, agencyId = null) {
    const params = [jobId];
    let sql = `SELECT * FROM jobs WHERE id = $1`;
    if (agencyId) {
        sql += ` AND agency_id = $2`;
        params.push(agencyId);
    }
    const result = await pool.query(sql, params);
    return result.rows[0] || null;
}

export async function getActiveJobForClient(agencyId, clientId) {
    const result = await pool.query(
        `SELECT * FROM jobs
         WHERE agency_id = $1 AND client_id = $2 AND is_active = TRUE
         ORDER BY updated_at DESC LIMIT 1`,
        [agencyId, clientId]
    );
    return result.rows[0] || null;
}

/**
 * Job history rows without the heavy columns: full `stages` summaries/progress
 * and `options` (timing logs, filters, mappings) make SELECT * over 50 jobs slow
 * to query and ship. Stages keep only status/error per key (credit-exhaustion
 * notices and pipeline-mode detection need them); options keep the flags the
 * list and jobRowToState read. Open a job via getJobById for the full row.
 */
export async function listJobOverviewsForClient(agencyId, clientId, limit = 50) {
    const result = await pool.query(
        `SELECT id, status, error, paused, paused_at, resumed_at, cancelled, file_name,
                created_at, completed_at, client_id, client_slug, agency_id, cost,
                upload_status, is_active, dedupe_stats,
                jsonb_strip_nulls(jsonb_build_object(
                    'activityMessage', options->'activityMessage',
                    'activityUpdatedAt', options->'activityUpdatedAt',
                    'pipelineMode', options->'pipelineMode',
                    'nicheId', options->'nicheId',
                    'nicheLabel', options->'nicheLabel',
                    'industry', options->'industry',
                    'executionRunner', options->'executionRunner',
                    'dedupeStrategy', options->'dedupeStrategy',
                    'personalizeFirstLine', options->'personalizeFirstLine',
                    'skipFounderFinder', options->'skipFounderFinder',
                    'skipEmailFinder', options->'skipEmailFinder',
                    'skipVerification', options->'skipVerification',
                    'skipDomainCheck', options->'skipDomainCheck',
                    'autoInstantly', jsonb_build_object(
                        'campaignId', options->'autoInstantly'->'campaignId',
                        'campaignName', options->'autoInstantly'->'campaignName'
                    ),
                    'autoInstantlyStats', options->'autoInstantlyStats',
                    'metaAds', options->'metaAds',
                    'metaAdsStats', options->'metaAdsStats',
                    'storeQualify', options->'storeQualify',
                    'storeQualifyStats', options->'storeQualifyStats'
                )) AS options,
                (SELECT COALESCE(
                    jsonb_object_agg(s.key, jsonb_build_object('status', s.value->'status', 'error', s.value->'error')),
                    '{}'::jsonb
                 )
                 FROM jsonb_each(CASE WHEN jsonb_typeof(stages) = 'object' THEN stages ELSE '{}'::jsonb END) AS s
                ) AS stages
         FROM jobs
         WHERE agency_id = $1 AND client_id = $2
         ORDER BY created_at DESC LIMIT $3`,
        [agencyId, clientId, limit]
    );
    return result.rows;
}

export async function syncJobControlFromDb(job) {
    const row = await getJobById(job.id);
    if (!row) return null;
    job.paused = !!row.paused;
    job.cancelled = !!row.cancelled;
    job.status = row.status || job.status;
    return { paused: job.paused, cancelled: job.cancelled };
}

export async function updateJobControl(jobId, { paused, cancelled }) {
    const sets = [];
    const params = [jobId];
    let idx = 2;
    if (paused !== undefined) {
        sets.push(`paused = $${idx}`);
        params.push(!!paused);
        idx++;
        if (paused) {
            sets.push(`paused_at = NOW()`);
        }
    }
    if (cancelled !== undefined) {
        sets.push(`cancelled = $${idx}`);
        params.push(!!cancelled);
        idx++;
    }
    sets.push('updated_at = NOW()');
    await pool.query(`UPDATE jobs SET ${sets.join(', ')} WHERE id = $1`, params);

    await pool.query(
        `UPDATE job_queue SET
            control = control || $2::jsonb,
            updated_at = NOW()
         WHERE job_id = $1`,
        [jobId, JSON.stringify({
            ...(paused !== undefined ? { paused: !!paused } : {}),
            ...(cancelled !== undefined ? { cancelled: !!cancelled } : {})
        })]
    );
}

const COHORT_ENRICH_CHUNK = 500;

/**
 * Stamp _enrichment cohort flags on job_domains.raw_row from CSV + column mapping.
 * Rows stamped at upload (bulkInsertJobDomains with a columnMapping) are left
 * alone: the flags depend only on the row and the job's mapping, and neither
 * changes after upload. Only jobs uploaded before that existed have work here.
 *
 * @returns {Promise<number>} rows stamped by this call
 */
export async function enrichJobDomainCohortFlags(jobId, columnMapping = {}, onProgress) {
    const result = await pool.query(
        `SELECT domain_normalized, raw_row FROM job_domains
          WHERE job_id = $1
            AND raw_row->'_enrichment'->'inEmailCohort' IS NULL`,
        [jobId]
    );
    const rows = result.rows;
    if (!rows.length) return 0;

    for (let offset = 0; offset < rows.length; offset += COHORT_ENRICH_CHUNK) {
        const chunk = rows.slice(offset, offset + COHORT_ENRICH_CHUNK);
        const domains = [];
        const payloads = [];
        for (const row of chunk) {
            domains.push(row.domain_normalized);
            payloads.push(JSON.stringify(mergeEnrichmentIntoRawRow(row.raw_row || {}, columnMapping)));
        }
        await pool.query(
            `UPDATE job_domains AS jd
             SET raw_row = v.raw_row::jsonb, updated_at = NOW()
             FROM UNNEST($2::text[], $3::text[]) AS v(domain_normalized, raw_row)
             WHERE jd.job_id = $1 AND jd.domain_normalized = v.domain_normalized`,
            [jobId, domains, payloads]
        );
        if (typeof onProgress === 'function') {
            const processed = Math.min(offset + chunk.length, rows.length);
            await onProgress({ processed, total: rows.length });
        }
    }
    return rows.length;
}

export async function markJobDomainFounderExcluded(jobId, domainNormalized) {
    await markJobDomainsFounderExcluded(jobId, [domainNormalized]);
}

export async function listJobDomainsForJob(
    jobId,
    { emailCohortOnly = false, excludeSkipped = false, domains = null } = {}
) {
    const cohortFilter = emailCohortOnly
        ? `AND COALESCE(raw_row->'_enrichment'->>'inEmailCohort', 'true') = 'true'
           AND COALESCE(raw_row->'_enrichment'->>'founderExcluded', 'false') <> 'true'`
        : '';
    const skippedFilter = excludeSkipped ? `AND status <> 'skipped'` : '';
    const params = [jobId];
    let domainsFilter = '';
    if (Array.isArray(domains)) {
        if (!domains.length) return [];
        params.push(domains.map((d) => String(d).toLowerCase()));
        domainsFilter = `AND LOWER(domain_normalized) = ANY($${params.length}::text[])`;
    }
    const result = await pool.query(
        `SELECT domain_normalized, raw_row, status
         FROM job_domains
         WHERE job_id = $1 ${cohortFilter} ${skippedFilter} ${domainsFilter}
         ORDER BY sort_order ASC`,
        params
    );
    return result.rows;
}

/**
 * Close leftover pipeline work so a force-completed job cannot be revived by
 * resume or the stall reaper. Stamps remaining founder-cohort rows as attempted
 * and marks unfinished job_domains done.
 */
export async function closeRemainingPipelineWork({
    agencyId,
    clientId,
    jobId,
    leadsUntouched = false,
    skipEmailFinder = false,
    skipVerification = false,
    personalizeFirstLine = true,
    onlyStage = null
}) {
    await pool.query(
        `UPDATE job_domains
            SET status = 'done', updated_at = NOW()
          WHERE job_id = $1
            AND status IN ('pending', 'processing')`,
        [jobId]
    );
    // Ads-only runs promise not to touch the leads' data.
    if (leadsUntouched) return;
    // A stage that was off for this job is left alone: it has no work to close,
    // and stamping it would mark leads as searched / verified when they weren't.
    // Only leads the email finder would search (a real founder name): stamping a
    // no-founder lead as searched shows it as "Email Not Found" when no search
    // ever ran (9k+ ESSENCE Retention leads before this, 2026-09-24).
    if (!skipEmailFinder) {
        await pool.query(
            `UPDATE contacts c
                SET email_find_completed_at = COALESCE(c.email_find_completed_at, NOW()),
                    updated_at = NOW()
              FROM companies co
              JOIN job_domains jd
                ON jd.job_id = $3 AND jd.domain_normalized = co.domain_normalized
             WHERE c.company_id = co.id
               AND c.agency_id = $1 AND co.agency_id = $1
               AND c.client_id = $2
               AND c.role_type = 'founder'
               AND c.email_find_completed_at IS NULL
               AND c.full_name IS NOT NULL AND BTRIM(c.full_name) <> ''
               AND LOWER(BTRIM(c.full_name)) NOT IN ('not found', 'n/a', 'unknown')
               AND jd.status <> 'skipped'`,
            [agencyId, clientId, jobId]
        );
    }
    if (!skipVerification) {
        await pool.query(
            `UPDATE contacts c
                SET email_verify_completed_at = COALESCE(c.email_verify_completed_at, NOW()),
                    email_status = COALESCE(NULLIF(BTRIM(c.email_status), ''), 'unknown'),
                    updated_at = NOW()
              FROM companies co
              JOIN job_domains jd
                ON jd.job_id = $3 AND jd.domain_normalized = co.domain_normalized
             WHERE c.company_id = co.id
               AND c.agency_id = $1 AND co.agency_id = $1
               AND c.client_id = $2
               AND c.role_type = 'founder'
               AND c.email IS NOT NULL AND BTRIM(c.email) <> ''
               AND c.email_verify_completed_at IS NULL
               AND jd.status <> 'skipped'`,
            [agencyId, clientId, jobId]
        );
    }
    if (personalizeFirstLine) {
        await pool.query(
            `UPDATE contacts c
                SET personalization_completed_at = COALESCE(c.personalization_completed_at, NOW()),
                    updated_at = NOW()
              FROM companies co
              JOIN job_domains jd
                ON jd.job_id = $3 AND jd.domain_normalized = co.domain_normalized
             WHERE c.company_id = co.id
               AND c.agency_id = $1 AND co.agency_id = $1
               AND c.client_id = $2
               AND c.role_type = 'founder'
               ${onlyStage ? '' : `AND c.email IS NOT NULL AND BTRIM(c.email) <> ''`}
               AND c.personalization_completed_at IS NULL
               AND jd.status <> 'skipped'`,
            [agencyId, clientId, jobId]
        );
    }
}

/**
 * True when enrichment stages still have rows to process (resume / recovery).
 *
 * The predicates here MUST stay aligned with what the stages actually drain
 * (`emailsBatch` / `verificationBatch` / `personalizationBatch`) and with the
 * resume batch planner (`listResumeStageDomainNames`): a queue counted here
 * that no stage ever processes would strand the job at finalize forever
 * (the finalize guard refuses to mark completed while this returns true).
 * That is why skipped stages are excluded and the personalize queue uses the
 * same `requireValidEmail` rule as the stage.
 */
export async function jobHasRemainingPipelineWork({
    agencyId,
    clientId,
    jobId,
    skipEmailFinder = false,
    skipVerification = false,
    personalizeFirstLine = false,
    dedupeStrategy = 'skip',
    jobStartedAt = null,
    /** One-step run: the queues drop their name / email filters. */
    onlyStage = null
}) {
    const reprocessInclude = String(dedupeStrategy || 'skip').toLowerCase() === 'include';
    const limit = 1;
    const opts = { reprocessInclude, limit, jobStartedAt, onlyStage };
    const [emailRows, verifyRows, pending] = await Promise.all([
        skipEmailFinder
            ? Promise.resolve([])
            : getEmailFindQueue(agencyId, clientId, jobId, opts),
        skipVerification
            ? Promise.resolve([])
            : getVerifyQueue(agencyId, clientId, jobId, opts),
        listPendingJobDomains(jobId, limit)
    ]);
    if (emailRows.length || verifyRows.length || pending.length) {
        return true;
    }
    if (personalizeFirstLine) {
        const personalizeRows = await getPersonalizeQueue(agencyId, clientId, jobId, {
            ...opts,
            requireValidEmail: reprocessInclude
        });
        if (personalizeRows.length) return true;
    }
    return false;
}

/** Email-discovery row predicate. Same clauses as EMAIL_DISCOVERY_COHORT_SQL. */
const EMAIL_COHORT_FILTER = `
    c.full_name IS NOT NULL AND BTRIM(c.full_name) <> ''
    AND LOWER(BTRIM(c.full_name)) <> 'not found'
    AND COALESCE(jd.raw_row->'_enrichment'->>'inFounderCohort', 'true') = 'true'
    AND COALESCE(jd.raw_row->'_enrichment'->>'founderExcluded', 'false') <> 'true'
    AND COALESCE(jd.raw_row->'_enrichment'->>'inEmailCohort', 'true') = 'true'`;

/** Verification and personalization share this predicate. */
const VERIFY_COHORT_FILTER = `
    c.email IS NOT NULL AND BTRIM(c.email) <> ''
    AND LOWER(BTRIM(COALESCE(c.full_name, ''))) <> 'not found'
    AND COALESCE(jd.raw_row->'_enrichment'->>'founderExcluded', 'false') <> 'true'
    AND COALESCE(jd.raw_row->'_enrichment'->>'inEmailCohort', 'true') = 'true'
    AND jd.status <> 'skipped'`;

/** The same two for one-step runs, matching what their queues serve. */
const ONLY_STAGE_VERIFY_FILTER = `
    c.email IS NOT NULL AND BTRIM(c.email) <> ''
    AND jd.status <> 'skipped'`;
const ONLY_STAGE_PERSONALIZE_FILTER = `
    jd.status <> 'skipped'`;

/** Shared cohort for email discovery (scoped by this job's domains, not contacts.job_id). */
const EMAIL_DISCOVERY_COHORT_SQL = `
    FROM contacts c
    JOIN companies co ON co.id = c.company_id AND co.agency_id = $1
    JOIN job_domains jd ON jd.job_id = $3 AND jd.domain_normalized = co.domain_normalized
    WHERE c.agency_id = $1 AND c.client_id = $2
      AND c.role_type = 'founder'
      AND c.full_name IS NOT NULL AND BTRIM(c.full_name) <> ''
      AND LOWER(BTRIM(c.full_name)) <> 'not found'
      AND COALESCE(jd.raw_row->'_enrichment'->>'inFounderCohort', 'true') = 'true'
      ${COHORT_ELIGIBLE_SQL}`;

/** Founders in this job's upload cohort eligible for email discovery. */
export async function countEmailDiscoveryEligibleForJob(agencyId, clientId, jobId) {
    const result = await pool.query(
        `SELECT COUNT(DISTINCT c.id)::int AS count ${EMAIL_DISCOVERY_COHORT_SQL}`,
        [agencyId, clientId, jobId]
    );
    return result.rows[0]?.count ?? 0;
}

/** Founders in this job's cohort that already finished email discovery (any outcome). */
export async function countEmailFindCompletedForJob(agencyId, clientId, jobId) {
    const result = await pool.query(
        `SELECT COUNT(DISTINCT c.id)::int AS count ${EMAIL_DISCOVERY_COHORT_SQL}
           AND c.email_find_completed_at IS NOT NULL`,
        [agencyId, clientId, jobId]
    );
    return result.rows[0]?.count ?? 0;
}

/**
 * Queue email-finder work for a job.
 *
 * - In skip mode (`reprocessInclude=false`): exclude any contact already completed.
 * - In reprocess mode (`reprocessInclude=true`):
 *   - If `jobStartedAt` is given, exclude rows whose `email_find_completed_at` is at or
 *     after that timestamp (i.e. processed during THIS run). Stale completions from
 *     prior jobs (or NULL) are queued for refresh.
 *   - If no `jobStartedAt` is given, return everything (legacy behavior, full reprocess).
 */
export async function getEmailFindQueue(
    agencyId,
    clientId,
    jobId,
    { reprocessInclude = false, limit = 5000, jobStartedAt = null, domains = null, distinctDomains = false } = {}
) {
    const params = [agencyId, clientId, jobId, limit];
    let emailConstraint;
    if (reprocessInclude) {
        if (jobStartedAt) {
            params.push(jobStartedAt);
            emailConstraint = `AND (c.email_find_completed_at IS NULL OR c.email_find_completed_at < $${params.length}::timestamptz)`;
        } else {
            emailConstraint = '';
        }
    } else {
        emailConstraint = `AND (c.email IS NULL OR BTRIM(c.email) = '') AND c.email_find_completed_at IS NULL`;
    }

    // Batch scoping happens here in SQL (not by filtering a global queue in JS):
    // under parallel child runs a global LIMIT window can starve batches whose
    // rows sort past it while work remains for other domains (incident §5.2).
    // Drive FROM unnest(domains) so the planner cannot scan the whole job first.
    let domainsParamIndex = null;
    if (Array.isArray(domains)) {
        if (!domains.length) return [];
        params.push(domains);
        domainsParamIndex = params.length;
    }

    const result = await pool.query(
        `SELECT ${distinctDomains
            ? 'DISTINCT co.domain_normalized AS domain'
            : `DISTINCT ON (c.id)
                c.id AS contact_id,
                co.domain_normalized AS domain,
                c.full_name AS founder_name`}
         ${enrichmentQueueFromJoinSql(domainsParamIndex)}
         WHERE c.agency_id = $1 AND c.client_id = $2
           AND c.role_type = 'founder'
           ${emailConstraint}
           AND (c.full_name IS NOT NULL AND BTRIM(c.full_name) <> '' AND LOWER(BTRIM(c.full_name)) <> 'not found')
           AND COALESCE(jd.raw_row->'_enrichment'->>'inFounderCohort', 'true') = 'true'
           ${COHORT_ELIGIBLE_SQL}
           ${skippedJobDomainSql()}
         ORDER BY ${distinctDomains ? 'co.domain_normalized ASC' : 'c.id ASC'}
         LIMIT $4`,
        params
    );
    return result.rows;
}

/** Same job-scoped resume semantics as `getEmailFindQueue` for verification. */
export async function getVerifyQueue(
    agencyId,
    clientId,
    jobId,
    { reprocessInclude = false, limit = 5000, jobStartedAt = null, domains = null, distinctDomains = false, onlyStage = null } = {}
) {
    const params = [agencyId, clientId, jobId, limit];
    let freshnessConstraint;
    if (reprocessInclude) {
        if (jobStartedAt) {
            params.push(jobStartedAt);
            freshnessConstraint = `AND (c.email_verify_completed_at IS NULL OR c.email_verify_completed_at < $${params.length}::timestamptz)`;
        } else {
            freshnessConstraint = '';
        }
    } else {
        freshnessConstraint = `AND c.email_verify_completed_at IS NULL`;
    }

    // SQL batch scoping — see getEmailFindQueue for why (incident §5.2 starvation).
    let domainsParamIndex = null;
    if (Array.isArray(domains)) {
        if (!domains.length) return [];
        params.push(domains);
        domainsParamIndex = params.length;
    }

    const result = await pool.query(
        `SELECT ${distinctDomains
            ? 'DISTINCT co.domain_normalized AS domain'
            : `DISTINCT ON (c.id)
                c.id AS contact_id,
                co.domain_normalized AS domain,
                c.full_name AS founder_name,
                c.email,
                c.email_status`}
         ${enrichmentQueueFromJoinSql(domainsParamIndex)}
         WHERE c.agency_id = $1 AND c.client_id = $2
           AND c.role_type = 'founder'
           AND c.email IS NOT NULL AND BTRIM(c.email) <> ''
           ${onlyStage ? '' : `AND LOWER(BTRIM(COALESCE(c.full_name, ''))) <> 'not found'`}
           ${freshnessConstraint}
           ${COHORT_ELIGIBLE_SQL}
           ${skippedJobDomainSql()}
         ORDER BY ${distinctDomains ? 'co.domain_normalized ASC' : 'c.id ASC'}
         LIMIT $4`,
        params
    );
    return result.rows;
}

export async function getPersonalizeQueue(
    agencyId,
    clientId,
    jobId,
    { reprocessInclude = false, requireValidEmail = false, limit = 5000, jobStartedAt = null, domains = null, distinctDomains = false, onlyStage = null } = {}
) {
    const params = [agencyId, clientId, jobId, limit];
    let personalizationFilter;
    if (reprocessInclude) {
        if (jobStartedAt) {
            // Skip rows already personalized in THIS run (resume), re-do prior-run rows.
            params.push(jobStartedAt);
            personalizationFilter = `AND (c.personalization_completed_at IS NULL OR c.personalization_completed_at < $${params.length}::timestamptz)`;
        } else {
            personalizationFilter = ''; // legacy full reprocess
        }
    } else {
        // The completed_at guard matches getEmailFindQueue's skip-mode semantics:
        // a row attempted this-or-any run (any outcome — see
        // markPersonalizationAttempted) must not re-enter the queue, or a contact
        // that never yields a first line livelocks finalize's completion guard.
        personalizationFilter = `AND (c.personalization_first_line IS NULL OR BTRIM(c.personalization_first_line) = '')
           AND c.personalization_completed_at IS NULL`;
    }
    // One-step runs write a line for every lead asked for: a first line needs
    // neither a founder name nor an email (see enrichment/onlyStage.js).
    const leadFilter = onlyStage
        ? ''
        : `AND c.email IS NOT NULL AND BTRIM(c.email) <> ''
           AND LOWER(BTRIM(COALESCE(c.full_name, ''))) <> 'not found'`;
    const emailStatusFilter = requireValidEmail && !onlyStage
        // `contacts.email_status` is normalized to `risky` (see normalizeEmailStatus in `services/leads.js`),
        // but allow both labels defensively.
        ? `AND LOWER(TRIM(COALESCE(c.email_status, ''))) IN ('valid', 'valid-risky', 'risky')`
        : '';

    // SQL batch scoping — see getEmailFindQueue for why (incident §5.2 starvation).
    let domainsParamIndex = null;
    if (Array.isArray(domains)) {
        if (!domains.length) return [];
        params.push(domains);
        domainsParamIndex = params.length;
    }

    const result = await pool.query(
        `SELECT ${distinctDomains
            ? 'DISTINCT co.domain_normalized AS domain'
            : `DISTINCT ON (c.id)
                c.id AS contact_id,
                co.domain_normalized AS domain,
                c.full_name AS founder_name,
                c.email,
                c.email_status,
                c.personalization_first_line`}
         ${enrichmentQueueFromJoinSql(domainsParamIndex)}
         WHERE c.agency_id = $1 AND c.client_id = $2
           AND c.role_type = 'founder'
           ${leadFilter}
           ${personalizationFilter}
           ${emailStatusFilter}
           ${COHORT_ELIGIBLE_SQL}
           ${skippedJobDomainSql()}
         ORDER BY ${distinctDomains ? 'co.domain_normalized ASC' : 'c.id ASC'}
         LIMIT $4`,
        params
    );
    return result.rows;
}

/**
 * Stamp `personalization_completed_at` for contacts a personalization pass
 * ATTEMPTED, regardless of outcome — mirroring `email_find_completed_at`'s
 * "any outcome" semantics.
 *
 * Without this, a contact whose personalization fails or yields no line is
 * never stamped (the upsert path only stamps rows WITH a non-empty first
 * line), so `getPersonalizeQueue` re-serves it forever and finalize's
 * completion guard pauses the job with "unprocessed work remaining" on every
 * resume — a livelock (job 1785076206274-7530hn, 2026-07-26: 579 such rows).
 *
 * Failed rows are still redone by a future include-mode job: their stamp is
 * older than that job's `created_at`, so its queue picks them up again.
 */
export async function markPersonalizationAttempted(agencyId, clientId, contactIds, jobStartedAt = null) {
    if (!Array.isArray(contactIds) || contactIds.length === 0) return 0;
    const params = [agencyId, clientId, contactIds];
    let staleGuard = 'c.personalization_completed_at IS NULL';
    if (jobStartedAt) {
        params.push(jobStartedAt);
        staleGuard = `(c.personalization_completed_at IS NULL OR c.personalization_completed_at < $${params.length}::timestamptz)`;
    }
    const result = await pool.query(
        `UPDATE contacts c
            SET personalization_completed_at = NOW()
          WHERE c.agency_id = $1 AND c.client_id = $2
            AND c.id = ANY($3::bigint[])
            AND ${staleGuard}`,
        params
    );
    return result.rowCount ?? 0;
}

/** Count finished leads for a job without materializing every row. */
export async function countFinishedLeadsForJob(jobId) {
    const result = await pool.query(
        `SELECT COUNT(*)::int AS count
         FROM contacts c
         WHERE c.job_id = $1
           AND c.role_type = 'founder'
           AND c.email IS NOT NULL AND BTRIM(c.email) <> ''
           AND c.personalization_first_line IS NOT NULL
           AND BTRIM(c.personalization_first_line) <> ''`,
        [jobId]
    );
    return result.rows[0]?.count ?? 0;
}

/**
 * Ground-truth stage column counts from processing markers (not bare column values).
 * Used at job finalize to reconcile jobs.stages with the filled "spreadsheet".
 *
 * Markers:
 * - domainPrep: job_domains.status (skipped vs processable)
 * - founders: job_domains.status done/processing + founderExcluded flag
 * - emailDiscovery: contacts.email_find_completed_at (or CSV import when skipped)
 * - verification: contacts.email_verify_completed_at
 * - personalization: contacts.job_id + personalization_first_line for this run
 */
export async function countJobStageStats(agencyId, clientId, jobId, options = {}) {
    const {
        skipFounderFinder = false,
        skipEmailFinder = false,
        skipVerification = false,
        // Verification skipped but statuses came from the upload (emailStatus column):
        // still count them so the stage shows valid/risky/invalid instead of zeros.
        csvEmailStatus = false,
        personalizeFirstLine = false,
        domainCheckSkipped = false,
        // Count only completions stamped at/after this run started, so reprocess runs
        // don't show prior-run emails/verifications/personalizations as this run's work.
        // Null = legacy behaviour (count any completion). See getEmailQueue/getVerifyQueue
        // which already scope eligibility by the same boundary (jobs.created_at).
        runStartedAt = null,
        // End of domain prep: no batch has run, so the contact counts are zero.
        // Skip them — they are the multi-second scans.
        domainPrepOnly = false,
        // One-step run: count every lead its queue served (no name / email filter).
        onlyStage = null
    } = options;
    const verifyCohort = onlyStage ? ONLY_STAGE_VERIFY_FILTER : VERIFY_COHORT_FILTER;
    const personalizeCohort = onlyStage ? ONLY_STAGE_PERSONALIZE_FILTER : VERIFY_COHORT_FILTER;

    const domainCounts = await countJobDomainsByStatus(jobId);
    const domainTotal = domainCounts.pending + domainCounts.processing + domainCounts.done + domainCounts.skipped;
    const processable = domainCounts.pending + domainCounts.processing + domainCounts.done;

    if (domainPrepOnly) {
        return {
            domainPrep: {
                checked: domainCheckSkipped ? 0 : domainTotal,
                processable,
                skipped: domainCounts.skipped,
                domainCheckSkipped: !!domainCheckSkipped
            },
            founders: { processed: 0, excluded: 0, found: 0, skipped: !!skipFounderFinder },
            emailDiscovery: { processed: 0, found: 0, notFound: 0, errors: 0, skipped: !!skipEmailFinder },
            verification: {
                verified: 0, valid: 0, invalid: 0, unknown: 0, validRisky: 0,
                skipped: !!skipVerification,
                imported: !!(skipVerification && csvEmailStatus)
            },
            personalization: { processed: 0, personalized: 0, skipped: !personalizeFirstLine }
        };
    }

    const foundersResult = await pool.query(
        `SELECT
            COUNT(*) FILTER (
                WHERE jd.status IN ('done', 'processing')
            )::int AS processed,
            COUNT(*) FILTER (
                WHERE COALESCE(jd.raw_row->'_enrichment'->>'founderExcluded', 'false') = 'true'
            )::int AS excluded
         FROM job_domains jd
         WHERE jd.job_id = $1
           AND jd.status <> 'skipped'`,
        [jobId]
    );

    const foundersFoundResult = await pool.query(
        `SELECT COUNT(DISTINCT jd.domain_normalized)::int AS found
         FROM job_domains jd
         JOIN companies co ON co.domain_normalized = jd.domain_normalized
             AND co.client_id = $2 AND co.agency_id = $1
         JOIN contacts c ON c.company_id = co.id
             AND c.role_type = 'founder' AND c.agency_id = $1
         WHERE jd.job_id = $3
           AND jd.status IN ('done', 'processing')
           AND jd.status <> 'skipped'
           AND COALESCE(jd.raw_row->'_enrichment'->>'founderExcluded', 'false') <> 'true'
           AND c.full_name IS NOT NULL AND BTRIM(c.full_name) <> ''
           AND LOWER(BTRIM(c.full_name)) <> 'not found'`,
        [agencyId, clientId, jobId]
    );

    // One pass over contacts → companies → job_domains. FILTER keeps each
    // stage's old predicate, so the numbers match the three queries this replaced.
    const contactResult = await pool.query(
        `SELECT
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${EMAIL_COHORT_FILTER}
                  AND c.email_find_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_find_completed_at >= $4::timestamptz)
            )::int AS email_processed,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${EMAIL_COHORT_FILTER}
                  AND c.email_find_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_find_completed_at >= $4::timestamptz)
                  AND c.email IS NOT NULL AND BTRIM(c.email) <> ''
            )::int AS email_found,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${EMAIL_COHORT_FILTER}
                  AND c.email_find_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_find_completed_at >= $4::timestamptz)
                  AND (c.email IS NULL OR BTRIM(c.email) = '')
            )::int AS email_not_found,
            COUNT(DISTINCT c.id) FILTER (WHERE ${EMAIL_COHORT_FILTER})::int AS email_cohort,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${EMAIL_COHORT_FILTER}
                  AND c.email IS NOT NULL AND BTRIM(c.email) <> ''
            )::int AS email_cohort_found,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${verifyCohort}
                  AND c.email_verify_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_verify_completed_at >= $4::timestamptz)
            )::int AS verified,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${verifyCohort}
                  AND c.email_verify_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_verify_completed_at >= $4::timestamptz)
                  AND LOWER(TRIM(COALESCE(c.email_status, ''))) = 'valid'
            )::int AS valid,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${verifyCohort}
                  AND c.email_verify_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_verify_completed_at >= $4::timestamptz)
                  AND LOWER(TRIM(COALESCE(c.email_status, ''))) = 'invalid'
            )::int AS invalid,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${verifyCohort}
                  AND c.email_verify_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_verify_completed_at >= $4::timestamptz)
                  AND LOWER(TRIM(COALESCE(c.email_status, ''))) = 'unknown'
            )::int AS unknown,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${verifyCohort}
                  AND c.email_verify_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.email_verify_completed_at >= $4::timestamptz)
                  AND LOWER(TRIM(COALESCE(c.email_status, ''))) IN ('valid-risky', 'risky')
            )::int AS valid_risky,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${personalizeCohort}
                  AND c.personalization_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.personalization_completed_at >= $4::timestamptz)
                  AND c.personalization_first_line IS NOT NULL
                  AND BTRIM(c.personalization_first_line) <> ''
            )::int AS personalization_processed,
            COUNT(DISTINCT c.id) FILTER (
                WHERE ${personalizeCohort}
                  AND c.personalization_completed_at IS NOT NULL
                  AND ($4::timestamptz IS NULL OR c.personalization_completed_at >= $4::timestamptz)
                  AND c.personalization_first_line IS NOT NULL
                  AND BTRIM(c.personalization_first_line) <> ''
                  AND c.personalization_first_line NOT IN ('[Generation failed]', 'invalid')
            )::int AS personalized
         FROM contacts c
         JOIN companies co ON co.id = c.company_id AND co.agency_id = $1
         JOIN job_domains jd ON jd.job_id = $3 AND jd.domain_normalized = co.domain_normalized
         WHERE c.agency_id = $1 AND c.client_id = $2
           AND c.role_type = 'founder'`,
        [agencyId, clientId, jobId, runStartedAt]
    );

    const contactRow = contactResult.rows[0] || {};
    const countVerification = !skipVerification || csvEmailStatus;
    const foundersRow = foundersResult.rows[0] || {};
    const emailRow = skipEmailFinder
        ? {
            processed: contactRow.email_cohort,
            found: contactRow.email_cohort_found,
            not_found: 0,
            errors: 0
        }
        : {
            processed: contactRow.email_processed,
            found: contactRow.email_found,
            not_found: contactRow.email_not_found,
            errors: 0
        };
    const verifyRow = countVerification
        ? contactRow
        : { verified: 0, valid: 0, invalid: 0, unknown: 0, valid_risky: 0 };
    const personalizeRow = personalizeFirstLine
        ? {
            processed: contactRow.personalization_processed,
            personalized: contactRow.personalized
        }
        : { processed: 0, personalized: 0 };

    return {
        domainPrep: {
            checked: domainCheckSkipped ? 0 : domainTotal,
            processable,
            skipped: domainCounts.skipped,
            domainCheckSkipped: !!domainCheckSkipped
        },
        founders: {
            processed: Number(foundersRow.processed ?? 0),
            excluded: Number(foundersRow.excluded ?? 0),
            found: Number(foundersFoundResult.rows[0]?.found ?? 0),
            skipped: !!skipFounderFinder
        },
        emailDiscovery: {
            processed: Number(emailRow.processed ?? 0),
            found: Number(emailRow.found ?? 0),
            notFound: Number(emailRow.not_found ?? 0),
            errors: Number(emailRow.errors ?? 0),
            skipped: !!skipEmailFinder
        },
        verification: {
            verified: Number(verifyRow.verified ?? 0),
            valid: Number(verifyRow.valid ?? 0),
            invalid: Number(verifyRow.invalid ?? 0),
            unknown: Number(verifyRow.unknown ?? 0),
            validRisky: Number(verifyRow.valid_risky ?? 0),
            skipped: !!skipVerification,
            imported: !!(skipVerification && csvEmailStatus)
        },
        personalization: {
            processed: Number(personalizeRow.processed ?? 0),
            personalized: Number(personalizeRow.personalized ?? 0),
            skipped: !personalizeFirstLine
        }
    };
}

function isValidUploadEmailStatus(status) {
    return String(status || '').toLowerCase().trim() === 'valid';
}

function isRiskyUploadEmailStatus(status) {
    const normalized = String(status || '').toLowerCase().trim();
    return normalized === 'risky' || normalized === 'valid-risky';
}

export function filterUnifiedRowsByEmailStatus(rows, { includeValid = true, includeRisky = true } = {}) {
    return rows.filter((row) => {
        if (includeValid && isValidUploadEmailStatus(row.email_status)) return true;
        if (includeRisky && isRiskyUploadEmailStatus(row.email_status)) return true;
        return false;
    });
}

export function countUnifiedRowsByEmailStatus(rows) {
    return rows.reduce((counts, row) => {
        if (isValidUploadEmailStatus(row.email_status)) {
            counts.valid += 1;
        } else if (isRiskyUploadEmailStatus(row.email_status)) {
            counts.risky += 1;
        }
        return counts;
    }, { valid: 0, risky: 0 });
}

function buildUploadEmailStatusFilter({ includeValid = true, includeRisky = true } = {}) {
    const statuses = [];
    if (includeValid) statuses.push('valid');
    if (includeRisky) statuses.push('risky', 'valid-risky');
    if (statuses.length === 0) return 'AND FALSE';
    return `AND LOWER(TRIM(COALESCE(c.email_status, ''))) IN (${statuses.map((status) => `'${status}'`).join(', ')})`;
}

function buildUnifiedScopeFilter(scope, options = {}) {
    if (scope === 'valid') {
        return buildUploadEmailStatusFilter(options);
    }
    if (scope === 'complete') {
        return `AND c.email IS NOT NULL AND BTRIM(c.email) <> ''
            AND c.personalization_first_line IS NOT NULL AND BTRIM(c.personalization_first_line) <> ''`;
    }
    return '';
}

export const STANDARD_UNIFIED_HEADERS = [
    'domain',
    'founder_name',
    'email',
    'email_status',
    'first_name',
    'last_name',
    'personalization'
];

export const SHOPPING_AUDIT_UNIFIED_HEADERS = [
    'domain',
    'founder_name',
    'email',
    'email_status',
    'first_name',
    'last_name',
    'shopify_store',
    'ad_matched',
    'hero_product',
    'shopping_ad_link',
    'signal',
    'issue',
    'product_short',
    'ad_price',
    'page_price',
    'other_signals',
    'personalization'
];

const UNIFIED_ROW_BASE_SELECT = `
        co.domain_normalized AS domain,
        c.full_name AS founder_name,
        c.email,
        c.email_status,
        c.personalization_first_line AS personalization,
        c.personalization_first_line AS first_line`;

// Existence check for shopify_store. Must LIMIT 1 through
// idx_shopify_snapshots_job_domain (job_id, domain_normalized). A correlated
// EXISTS against idx_shopify_snapshots_job (job_id only) nested-looped 475k
// catalog rows per contact on Vulcan job 1787176188900-j7shhv; the export
// crossed statement_timeout and nginx returned 504.
const SHOPPING_AUDIT_ROW_JOINS = `
    LEFT JOIN LATERAL (
        SELECT true AS has_snapshot
        FROM shopify_snapshots ss
        WHERE ss.job_id = c.job_id
          AND ss.domain_normalized = co.domain_normalized
        LIMIT 1
    ) snap_any ON true
    LEFT JOIN hero_selections hs
        ON hs.job_id = c.job_id AND hs.domain_normalized = co.domain_normalized
    LEFT JOIN shopify_snapshots hero_snap
        ON hero_snap.id = hs.shopify_snapshot_id
    LEFT JOIN signal_emissions se
        ON se.job_id = c.job_id AND se.domain_normalized = co.domain_normalized
    LEFT JOIN LATERAL (
        SELECT ao.matched, ao.matched_card, ao.matched_product
        FROM ad_observations ao
        WHERE ao.job_id = c.job_id
          AND ao.domain_normalized = co.domain_normalized
        ORDER BY
            ao.matched DESC,
            CASE ao.branch WHEN 'clean' THEN 0 WHEN 'ambiguous' THEN 1 ELSE 2 END,
            ao.observed_at DESC NULLS LAST
        LIMIT 1
    ) ad ON true`;

const UNIFIED_ROW_FROM_BASE = `
    FROM contacts c
    JOIN companies co ON co.id = c.company_id`;

// Latest count for this agency+domain. Only joined once the job has actually
// run Meta ads, so other exports keep their existing columns.
const META_ADS_ROW_JOIN = `
    LEFT JOIN domain_meta_ads dma
        ON dma.agency_id = c.agency_id
       AND dma.domain_normalized = co.domain_normalized`;

// Store check verdict for this agency+domain. Only joined when a caller asks
// for it (job preview and result download), so the Instantly upload rows and
// their column mapping stay as they were.
const STORE_CHECK_ROW_JOIN = `
    LEFT JOIN domain_qualification dq
        ON dq.agency_id = c.agency_id
       AND dq.domain_normalized = co.domain_normalized`;
const STORE_CHECK_ROW_SELECT = `,
        dq.qualified AS store_check_qualified,
        dq.probability AS store_check_probability,
        dq.error AS store_check_error`;
export const STORE_CHECK_HEADERS = ['store_check', 'store_check_score'];

const UNIFIED_ROW_WHERE = `
    WHERE c.job_id = $1 AND c.role_type = 'founder'`;

const INVALID_FOUNDER_NAMES_SQL = `'not found', 'n/a', 'unknown'`;

function buildCompletenessOrderBy(shoppingAudit) {
    const adLinkScore = shoppingAudit
        ? `CASE WHEN ad.matched THEN 10000 ELSE 0 END + `
        : '';
    const founderScore = `CASE WHEN c.full_name IS NOT NULL AND BTRIM(c.full_name) <> ''
        AND LOWER(BTRIM(c.full_name)) NOT IN (${INVALID_FOUNDER_NAMES_SQL}) THEN 1000 ELSE 0 END`;
    const emailScore = `CASE WHEN c.email IS NOT NULL AND BTRIM(c.email) <> '' AND c.email LIKE '%@%'
        AND LOWER(TRIM(COALESCE(c.email_status, ''))) = 'valid' THEN 100 ELSE 0 END`;
    const personalizationScore = `CASE WHEN c.personalization_first_line IS NOT NULL AND BTRIM(c.personalization_first_line) <> ''
        AND LOWER(BTRIM(c.personalization_first_line)) <> 'invalid' THEN 10 ELSE 0 END`;

    return `ORDER BY (${adLinkScore}${founderScore} + ${emailScore} + ${personalizationScore}) DESC, co.domain_normalized ASC`;
}

function buildUnifiedOrderBy(shoppingAudit, { sortByCompleteness = false } = {}) {
    if (sortByCompleteness) {
        return buildCompletenessOrderBy(shoppingAudit);
    }
    return 'ORDER BY co.domain_normalized ASC';
}

function buildUnifiedQueryParts(shoppingAudit, metaAds = false, storeCheck = false) {
    const metaSelect = `${metaAds ? ',\n        dma.active_ads AS meta_active_ads' : ''}${storeCheck ? STORE_CHECK_ROW_SELECT : ''}`;
    const metaJoin = `${metaAds ? META_ADS_ROW_JOIN : ''}${storeCheck ? STORE_CHECK_ROW_JOIN : ''}`;
    if (!shoppingAudit) {
        return {
            select: `SELECT ${UNIFIED_ROW_BASE_SELECT}${metaSelect}`,
            from: `${UNIFIED_ROW_FROM_BASE}${metaJoin}${UNIFIED_ROW_WHERE}`
        };
    }

    return {
        select: `SELECT
        ${UNIFIED_ROW_BASE_SELECT},
        CASE
            WHEN hs.id IS NOT NULL OR snap_any.has_snapshot THEN 'Yes'
            ELSE 'No'
        END AS shopify_store,
        CASE WHEN COALESCE(ad.matched, FALSE) THEN 'Yes' ELSE 'No' END AS ad_matched,
        COALESCE(NULLIF(ad.matched_product->>'title', ''), hero_snap.title, '') AS hero_product,
        COALESCE(ad.matched_card->>'link', '') AS shopping_ad_link,
        se.signal_type,
        se.observed AS signal_observed,
        se.expected AS signal_expected,
        se.export_vars AS signal_export_vars,
        se.secondary_signals AS signal_secondary${metaSelect}`,
        from: `${UNIFIED_ROW_FROM_BASE}
    ${SHOPPING_AUDIT_ROW_JOINS}${metaJoin}${UNIFIED_ROW_WHERE}`
    };
}

export function shoppingAuditFromJobRow(row) {
    if (!row) return false;
    return resolvePipelineMode(row.options || {}, row.stages || {}) === 'shopping_audit';
}

export async function isShoppingAuditJobById(jobId) {
    const result = await pool.query(
        `SELECT options, stages FROM jobs WHERE id = $1`,
        [jobId]
    );
    const row = result.rows[0];
    if (!row) return false;
    return resolvePipelineMode(row.options || {}, row.stages || {}) === 'shopping_audit';
}

export function getUnifiedRowHeaders(shoppingAudit = false, metaAds = false, storeCheck = false) {
    const headers = shoppingAudit ? SHOPPING_AUDIT_UNIFIED_HEADERS : STANDARD_UNIFIED_HEADERS;
    if (!metaAds && !storeCheck) return headers;
    return [...headers, ...(storeCheck ? STORE_CHECK_HEADERS : []), ...(metaAds ? ['meta_active_ads'] : [])];
}

/**
 * Store check columns for one row: "passed" / "not passed", "could not be read"
 * when the only attempt failed, blank when the domain was never checked. The
 * score is the 0 to 1 value the verdict was made on (0 when a rule decided).
 */
export function formatStoreCheck(row) {
    const qualified = row.store_check_qualified;
    const score = Number(row.store_check_probability);
    return {
        store_check: qualified === true ? 'passed'
            : qualified === false ? 'not passed'
                : row.store_check_error ? 'could not be read' : '',
        store_check_score: typeof qualified === 'boolean' && Number.isFinite(score) ? score.toFixed(2) : ''
    };
}

/** True once this job's store check has written at least one domain outcome. */
export async function jobRanStoreCheck(jobId) {
    const result = await pool.query(
        `SELECT
            COALESCE((options->'storeQualify'->>'enabled') = 'true', false) AS enabled,
            EXISTS (
                SELECT 1 FROM job_domains jd
                 WHERE jd.job_id = jobs.id
                   AND jd.qualify_status IS NOT NULL
            ) AS ran
         FROM jobs
         WHERE id = $1`,
        [jobId]
    );
    const row = result.rows[0];
    return row?.enabled === true && row?.ran === true;
}

/** Blank when this domain was never successfully counted. Zero is a real count. */
export function formatMetaActiveAds(value) {
    if (value == null || value === '') return '';
    const count = Number(value);
    if (!Number.isFinite(count)) return '';
    return String(Math.trunc(count));
}

/**
 * True once this job's Meta ads stage has written at least one domain outcome.
 * Enabled-but-not-started jobs stay on the original CSV columns.
 */
export async function jobRanMetaAds(jobId) {
    const result = await pool.query(
        `SELECT
            COALESCE((options->'metaAds'->>'enabled') = 'true', false) AS enabled,
            EXISTS (
                SELECT 1 FROM job_domains jd
                 WHERE jd.job_id = jobs.id
                   AND jd.meta_ads_status IS NOT NULL
            ) AS ran
         FROM jobs
         WHERE id = $1`,
        [jobId]
    );
    const row = result.rows[0];
    return row?.enabled === true && row?.ran === true;
}

async function resolveMetaAdsFlag(jobId, options = {}) {
    if (typeof options.metaAds === 'boolean') return options.metaAds;
    return jobRanMetaAds(jobId);
}

export function formatUnifiedCsvLine(headers, row) {
    return headers.map((key) => {
        const safe = String(row[key] ?? '').replace(/"/g, '""');
        return `"${safe}"`;
    }).join(',');
}

function mapUnifiedContactRow(row, shoppingAudit = false, metaAds = false, storeCheck = false) {
    const parts = String(row.founder_name || '').trim().split(/\s+/);
    const firstName = parts[0] || '';
    const lastName = parts.length > 1 ? parts.slice(1).join(' ') : '';
    const base = {
        domain: row.domain,
        founder_name: row.founder_name || '',
        email: row.email || '',
        email_status: row.email_status || '',
        first_name: firstName,
        last_name: lastName,
        personalization: row.personalization || row.first_line || ''
    };
    if (storeCheck) Object.assign(base, formatStoreCheck(row));
    if (metaAds) {
        base.meta_active_ads = formatMetaActiveAds(row.meta_active_ads);
    }
    if (!shoppingAudit) return base;

    // Cold-email variables. export_vars is authoritative; rows emitted before the
    // export_vars column existed fall back to deriving from the raw signal fields.
    const exportVars = row.signal_export_vars || {};
    const observed = row.signal_observed || {};
    const expected = row.signal_expected || {};
    const signalType = row.signal_type || '';
    const secondary = Array.isArray(row.signal_secondary) ? row.signal_secondary : [];

    return {
        ...base,
        shopify_store: row.shopify_store || 'No',
        ad_matched: row.ad_matched || 'No',
        hero_product: row.hero_product || '',
        shopping_ad_link: row.shopping_ad_link || '',
        signal: signalType,
        issue: exportVars.issue ?? (SIGNAL_ISSUE_LABELS[signalType] || ''),
        // Humanized at read time so jobs whose emissions predate the stored
        // product_short (e.g. personalization skipped) still export one.
        product_short: humanizeProductShort(exportVars.product_short)
            || humanizeProductShort(exportVars.product)
            || humanizeProductShort(row.hero_product),
        ad_price: exportVars.ad_price || formatPriceUsd(observed.ad_price),
        page_price: exportVars.page_price || formatPriceUsd(expected.page_price),
        other_signals: secondary.map((s) => s?.signal_type).filter(Boolean).join('; ')
    };
}

async function resolveShoppingAuditFlag(jobId, options = {}) {
    if (typeof options.shoppingAudit === 'boolean') {
        return options.shoppingAudit;
    }
    return isShoppingAuditJobById(jobId);
}

export async function buildUnifiedRowsFromDb(jobId, scope = 'valid', options = {}) {
    const shoppingAudit = await resolveShoppingAuditFlag(jobId, options);
    const metaAds = await resolveMetaAdsFlag(jobId, options);
    const storeCheck = options.storeCheck === true;
    const { select, from } = buildUnifiedQueryParts(shoppingAudit, metaAds, storeCheck);
    const statusFilter = buildUnifiedScopeFilter(scope, options);
    const result = await pool.query(
        `${select}
         ${from}
         ${statusFilter}
         ORDER BY co.domain_normalized ASC`,
        [jobId]
    );

    return result.rows.map((row) => mapUnifiedContactRow(row, shoppingAudit, metaAds, storeCheck));
}

/**
 * Leads of this job that qualify for the mid-run Instantly auto-add: email
 * status in the chosen set, optionally a first line, and not already in the
 * target campaign (contact_instantly_campaigns), which makes step retries and
 * resumes idempotent. Same row shape as the manual upload (mapUnifiedContactRow)
 * plus `contact_id`.
 *
 * @param {string} jobId
 * @param {{ domains?: string[] | null, includeValid?: boolean, includeRisky?: boolean,
 *           requireFirstLine?: boolean, sqlCampaignId?: number | null }} [opts]
 */
export async function listAutoInstantlyCandidates(jobId, {
    domains = null,
    includeValid = true,
    includeRisky = false,
    requireFirstLine = true,
    sqlCampaignId = null
} = {}) {
    if (Array.isArray(domains) && !domains.length) return [];
    const shoppingAudit = await resolveShoppingAuditFlag(jobId, {});
    const metaAds = await resolveMetaAdsFlag(jobId, {});
    const { select, from } = buildUnifiedQueryParts(shoppingAudit, metaAds);
    const params = [jobId];
    let extra = `
         AND c.email IS NOT NULL AND BTRIM(c.email) <> ''`;
    if (requireFirstLine) {
        extra += `
         AND c.personalization_first_line IS NOT NULL AND BTRIM(c.personalization_first_line) <> ''
         AND LOWER(BTRIM(c.personalization_first_line)) <> 'invalid'`;
    }
    if (Array.isArray(domains)) {
        params.push(domains);
        extra += `
         AND co.domain_normalized = ANY($${params.length}::text[])`;
    }
    if (sqlCampaignId) {
        params.push(sqlCampaignId);
        extra += `
         AND NOT EXISTS (
             SELECT 1 FROM contact_instantly_campaigns cic
             WHERE cic.contact_id = c.id AND cic.campaign_id = $${params.length}
         )`;
    }
    const result = await pool.query(
        `${select},
         c.id AS contact_id
         ${from}
         ${buildUploadEmailStatusFilter({ includeValid, includeRisky })}
         ${extra}
         ORDER BY co.domain_normalized ASC`,
        params
    );
    return result.rows.map((row) => ({
        ...mapUnifiedContactRow(row, shoppingAudit, metaAds),
        contact_id: String(row.contact_id)
    }));
}

export async function listUnifiedRowsFromDb(jobId, {
    scope = 'all',
    limit = 100,
    offset = 0,
    sortByCompleteness = false,
    ...options
} = {}) {
    const shoppingAudit = await resolveShoppingAuditFlag(jobId, options);
    const metaAds = await resolveMetaAdsFlag(jobId, options);
    const storeCheck = options.storeCheck === true;
    const { select, from } = buildUnifiedQueryParts(shoppingAudit, metaAds, storeCheck);
    const statusFilter = buildUnifiedScopeFilter(scope, options);
    const orderBy = buildUnifiedOrderBy(shoppingAudit, { sortByCompleteness });
    const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);

    const result = await pool.query(
        `${select},
         COUNT(*) OVER()::int AS _total_count
         ${from}
         ${statusFilter}
         ${orderBy}
         LIMIT $2 OFFSET $3`,
        [jobId, parsedLimit, parsedOffset]
    );

    const total = result.rows[0]?._total_count ?? 0;
    const rows = result.rows.map((row) => {
        const { _total_count: _ignored, ...dataRow } = row;
        return mapUnifiedContactRow(dataRow, shoppingAudit, metaAds, storeCheck);
    });
    return {
        rows,
        total,
        limit: parsedLimit,
        offset: parsedOffset,
        hasMore: parsedOffset + rows.length < total,
        shoppingAudit,
        metaAds,
        storeCheck,
        headers: getUnifiedRowHeaders(shoppingAudit, metaAds, storeCheck)
    };
}

export async function deleteJobFromDb(jobId, agencyId) {
    await pool.query(`DELETE FROM job_domains WHERE job_id = $1`, [jobId]);
    await pool.query(`DELETE FROM job_serper_cache WHERE job_id = $1`, [jobId]);
    await pool.query(`DELETE FROM job_queue WHERE job_id = $1`, [jobId]);
    await pool.query(`DELETE FROM jobs WHERE id = $1 AND agency_id = $2`, [jobId, agencyId]);
}

export async function clearActiveJobForClient(agencyId, clientId, { jobId = null, uploadStatus = null } = {}) {
    if (jobId) {
        await pool.query(
            `UPDATE jobs SET
                is_active = false,
                upload_status = COALESCE($4, upload_status),
                upload_error = NULL,
                upload_metrics = NULL,
                updated_at = NOW()
             WHERE agency_id = $1 AND client_id = $2 AND id = $3`,
            [agencyId, clientId, jobId, uploadStatus]
        );
    }
    await pool.query(
        `UPDATE jobs SET is_active = false, updated_at = NOW()
         WHERE agency_id = $1 AND client_id = $2 AND is_active = TRUE`,
        [agencyId, clientId]
    );
}
