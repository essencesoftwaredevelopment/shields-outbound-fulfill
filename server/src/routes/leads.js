/**
 * Leads API endpoints (SQL-only, no Firestore)
 *
 * CANONICAL AGENCY IDENTIFIER RULE:
 * Firebase uid = agency_id directly, no mapping table.
 * All endpoints require Firebase ID token authentication.
 * agency_id is ALWAYS derived from verified token, never from client input.
 *
 * All data operations use Cloud SQL (Postgres) as the single source of truth.
 * No Firestore lead storage.
 */

import { ASSESSMENT_TIMELINE_SQL } from '../services/assessmentAnswers.js';
import crypto from 'crypto';
import express from 'express';
import multer from 'multer';
import { parse as csvParse } from 'csv-parse';
import { verifyFirebaseToken } from '../middleware/auth.js';
import * as leadsService from '../services/leads.js';
import * as leadImportService from '../services/leadImport.js';
import { listLeadLists, parseLeadListId } from '../services/leadLists.js';
import {
    LEAD_ACTIVITY_FIELD_KEY,
    buildLeadActivityFilterSql,
    getLeadActivityFilterField,
    leadActivityFilterNeedsJoins
} from '../services/leadActivityFilter.js';
import { annotateLeadFilterField } from '../services/leadFilterFieldGroups.js';
import { isLeadListTableView, mapLeadListRow, leadListNeedsWarmFollowUpConfig } from '../services/leadListView.js';
import { buildLeadExportProjection, mapLeadExportRow } from '../services/leadExportFields.js';
import {
    NARROW_COMPANY_COLUMNS,
    WIDE_COMPANY_COLUMNS,
    hoistSalesCompanyFilter,
    scopedCampaignCountSql,
    textHitsCteSql
} from '../services/leadListSql.js';
import * as queries from '../services/db/queries.js';
import { pool } from '../lib/db.js';
import { INTERACTIVE_STATEMENT_TIMEOUT_MS, queryWithStatementTimeout, requestAbortSignal } from '../config/db.js';
import { batchDetectKlaviyo } from '../services/detectKlaviyo.js';
import { normalizeDomain } from '../utils/domain.js';
import { SIGNAL_TYPES } from '../services/shoppingAudit/constants.js';
import {
    mapInterestStatusToEventType,
    updateInstantlyLeadInterestStatus
} from '../services/instantlyState.js';
import {
    LEAD_REPLY_IMAGE_MAX_BYTES,
    LEAD_REPLY_IMAGE_MIME_TYPES,
    resolveLeadCampaignMembership,
    resolveLeadReplyThread,
    sendLeadManualReply,
    uploadLeadReplyImage
} from '../services/leadManualReply.js';
import { getWarmFollowUpState, removeContactFromWarmFollowUps } from '../services/followUpSender.js';
import {
    createInterestedAutoResponderDraftFromEvent,
    hasOpenInterestedAutoresponderDraft
} from '../services/interestedAutoResponder.js';

const uploadVerification = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (file.mimetype === 'text/csv' || file.mimetype === 'application/vnd.ms-excel' || file.originalname.toLowerCase().endsWith('.csv')) {
            cb(null, true);
        } else {
            cb(new Error('Only CSV files are allowed'));
        }
    }
});

const uploadReplyImage = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: LEAD_REPLY_IMAGE_MAX_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => {
        if (LEAD_REPLY_IMAGE_MIME_TYPES.has(String(file.mimetype || '').toLowerCase())) {
            cb(null, true);
        } else {
            cb(new Error('Only PNG, JPEG, GIF or WebP images can be attached'));
        }
    }
});

function parseCsvBuffer(buffer) {
    return new Promise((resolve, reject) => {
        const rows = [];
        const parser = csvParse({ columns: true, trim: true, skip_empty_lines: true, bom: true });
        parser.on('readable', () => {
            let row;
            while ((row = parser.read()) !== null) {
                rows.push(row);
            }
        });
        parser.on('end', () => resolve(rows));
        parser.on('error', reject);
        parser.write(buffer);
        parser.end();
    });
}

const router = express.Router();

function setNoStoreHeaders(res) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.set('Surrogate-Control', 'no-store');
}

function safeDecodeURIComponent(value = '') {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function safeEncodeURIComponent(value = '') {
    try {
        return encodeURIComponent(value);
    } catch {
        return value;
    }
}

function normalizeOptionalText(value) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const normalized = String(value).trim();
    return normalized || null;
}

function isEmailLikeSearch(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

// Looks like "example.com" / "shop.co.uk" — no @, no spaces, at least one dot,
// every label is a valid host label. Used to short-circuit the search bar onto
// the (client_id, domain_normalized) index when the user pastes a domain.
function isDomainLikeSearch(value) {
    const trimmed = String(value || '').trim();
    if (!trimmed || trimmed.includes('@') || /\s/.test(trimmed)) return false;
    if (!trimmed.includes('.')) return false;
    return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(trimmed);
}

// Classify whatever the user typed in the lead search bar so the SQL planner
// can route to the most selective index.
//   - email  -> idx_contacts_client_email_lower
//   - domain -> idx_companies_client_domain
//   - text   -> trigram GIN on full_name / email
function classifyLeadSearch(value) {
    const trimmed = String(value || '').trim();
    if (!trimmed) return { kind: 'empty', value: '' };
    if (isEmailLikeSearch(trimmed)) return { kind: 'email', value: trimmed.toLowerCase() };
    if (isDomainLikeSearch(trimmed)) return { kind: 'domain', value: trimmed.toLowerCase() };
    return { kind: 'text', value: trimmed.toLowerCase() };
}

// Free-text search over ~1M contacts per client: the planner prices
// LIKE '%x%' at a few hundred rows and walks idx_contacts_agency_client_created_at,
// filtering every row. Probe the trigram GIN indexes first, scoped to this
// client. When the term is rare enough to come back in full, the list filters
// on those ids. When it overflows, a fenced client-scoped subquery keeps the
// trigram indexes instead of walking created_at.
const TEXT_SEARCH_ID_PROBE_LIMIT = 2000;
const TRIGRAM_MIN_TERM_LENGTH = 3;

export async function probeTextSearchContactIds(term, { db = pool, limit = TEXT_SEARCH_ID_PROBE_LIMIT, clientId = null } = {}) {
    if (String(term || '').length < TRIGRAM_MIN_TERM_LENGTH || clientId == null) return { status: 'skip' };
    const result = await db.query(
        `SELECT
            ARRAY(
                SELECT id FROM contacts
                WHERE client_id = $3 AND lower(email) LIKE $1 AND email IS NOT NULL
                LIMIT $2
            ) AS email_ids,
            ARRAY(
                SELECT id FROM contacts
                WHERE client_id = $3 AND lower(full_name) LIKE $1 AND full_name IS NOT NULL
                LIMIT $2
            ) AS name_ids`,
        [`%${term}%`, limit + 1, clientId]
    );
    const emailIds = result.rows[0]?.email_ids || [];
    const nameIds = result.rows[0]?.name_ids || [];
    if (emailIds.length > limit || nameIds.length > limit) return { status: 'overflow' };
    return {
        status: 'ids',
        ids: [...new Set([...emailIds, ...nameIds].map(String))]
    };
}

function normalizeOptionalNumber(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeOptionalBoolean(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === '1' || value === 1) return true;
    if (value === 'false' || value === '0' || value === 0) return false;
    return undefined;
}

function normalizeOptionalTimestamp(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return undefined;
    return parsed.toISOString();
}

function normalizeOptionalObject(value) {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return value;
}

function extractNormalizedDomains(payload) {
    const directDomains = Array.isArray(payload?.domains) ? payload.domains : [];
    const leadRows = Array.isArray(payload?.leads) ? payload.leads : [];

    const rawDomains = [
        ...directDomains,
        ...leadRows.map((row) => row?.domain)
    ];

    const seen = new Set();
    const normalized = [];
    for (const rawDomain of rawDomains) {
        const domain = normalizeDomain(rawDomain);
        if (!domain || seen.has(domain)) continue;
        seen.add(domain);
        normalized.push(domain);
    }

    return normalized;
}

async function runKlaviyoInsightsSync({ agencyId, clientSlug, domains, concurrency = 50, onlyNullUsesKlaviyo = false }) {
    const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
    const normalizedDomains = Array.from(new Set((domains || []).map((domain) => normalizeOptionalText(domain)).filter(Boolean)));

    let domainsToCheck = normalizedDomains;
    if (onlyNullUsesKlaviyo) {
        const nullOnlyResult = await pool.query(
            `SELECT DISTINCT co.domain_normalized AS domain
             FROM companies co
             JOIN contacts c
               ON c.company_id = co.id
              AND c.agency_id = $1
             LEFT JOIN contact_insights ci
               ON ci.contact_id = c.id
             WHERE co.agency_id = $1
             AND co.client_id = $2
             AND co.domain_normalized = ANY($3::text[])
             AND ci.uses_klaviyo IS NULL`,
            [agencyId, clientId, normalizedDomains]
        );

        const nullOnlySet = new Set(
            nullOnlyResult.rows
                .map((row) => String(row.domain || '').trim())
                .filter(Boolean)
        );
        domainsToCheck = normalizedDomains.filter((domain) => nullOnlySet.has(domain));
    }

    if (domainsToCheck.length === 0) {
        return {
            clientId: clientSlug,
            requestedDomainCount: normalizedDomains.length,
            checkedDomainCount: 0,
            skippedAlreadyScoredCount: normalizedDomains.length,
            matchedDomainCount: 0,
            matchedContactCount: 0,
            upsertedCount: 0,
            klaviyoDetectedCount: 0,
            klaviyoDetectedDomains: [],
            unresolvedDomains: [],
            notFoundDomains: []
        };
    }

    const detectionMap = await batchDetectKlaviyo(
        domainsToCheck.map((domain) => ({ domain })),
        null,
        concurrency
    );

    const detectionRows = domainsToCheck.map((domain) => ({
        domain,
        usesKlaviyo: detectionMap.get(domain)
    }));

    const resolvedDetectionRows = detectionRows.filter((row) => typeof row.usesKlaviyo === 'boolean');
    const unresolvedDomains = detectionRows
        .filter((row) => row.usesKlaviyo === null || row.usesKlaviyo === undefined)
        .map((row) => row.domain);

    if (resolvedDetectionRows.length === 0) {
        return {
            clientId: clientSlug,
            requestedDomainCount: normalizedDomains.length,
            checkedDomainCount: domainsToCheck.length,
            skippedAlreadyScoredCount: Math.max(normalizedDomains.length - domainsToCheck.length, 0),
            matchedDomainCount: 0,
            matchedContactCount: 0,
            upsertedCount: 0,
            klaviyoDetectedCount: 0,
            klaviyoDetectedDomains: [],
            unresolvedDomains,
            notFoundDomains: []
        };
    }

    const domainArray = resolvedDetectionRows.map((row) => row.domain);
    const usesKlaviyoArray = resolvedDetectionRows.map((row) => row.usesKlaviyo);

    const matchedDomainsResult = await pool.query(
        `SELECT DISTINCT co.domain_normalized AS domain
         FROM companies co
         WHERE co.agency_id = $1
         AND co.client_id = $2
         AND co.domain_normalized = ANY($3::text[])`,
        [agencyId, clientId, domainArray]
    );

    const matchedDomainSet = new Set(
        matchedDomainsResult.rows.map((row) => String(row.domain || '').trim()).filter(Boolean)
    );

    const updateResult = await pool.query(
        `WITH input_domains AS (
            SELECT *
            FROM UNNEST($3::text[], $4::boolean[]) AS t(domain_normalized, uses_klaviyo)
        ),
        matched_contacts AS (
            SELECT
                c.id AS contact_id,
                c.agency_id,
                co.client_id,
                i.uses_klaviyo
            FROM contacts c
            JOIN companies co ON co.id = c.company_id
            JOIN input_domains i ON i.domain_normalized = co.domain_normalized
            WHERE c.agency_id = $1
            AND co.client_id = $2
        ),
        upserted AS (
            INSERT INTO contact_insights (
                contact_id,
                agency_id,
                client_id,
                uses_klaviyo,
                source,
                source_payload
            )
            SELECT
                mc.contact_id,
                mc.agency_id,
                mc.client_id,
                mc.uses_klaviyo,
                'klaviyo_dns_lookup',
                jsonb_build_object(
                    'checked_at', NOW(),
                    'method', 'dns_txt_klaviyo_site_verification'
                )
            FROM matched_contacts mc
            ON CONFLICT (contact_id)
            DO UPDATE SET
                uses_klaviyo = EXCLUDED.uses_klaviyo,
                source = COALESCE(contact_insights.source, EXCLUDED.source),
                source_payload = COALESCE(contact_insights.source_payload, '{}'::jsonb)
                    || jsonb_build_object(
                        'klaviyo_check', jsonb_build_object(
                            'checked_at', NOW(),
                            'method', 'dns_txt_klaviyo_site_verification'
                        )
                    ),
                updated_at = NOW()
            RETURNING contact_id
        )
        SELECT
            (SELECT COUNT(*)::int FROM matched_contacts) AS matched_contact_count,
            (SELECT COUNT(*)::int FROM upserted) AS upserted_count`,
        [agencyId, clientId, domainArray, usesKlaviyoArray]
    );

    const summary = updateResult.rows[0] || {
        matched_contact_count: 0,
        upserted_count: 0
    };

    const notFoundDomains = normalizedDomains.filter((domain) => !matchedDomainSet.has(domain));
    const klaviyoDetectedDomains = resolvedDetectionRows
        .filter((row) => row.usesKlaviyo === true)
        .map((row) => row.domain);

    return {
        clientId: clientSlug,
        requestedDomainCount: normalizedDomains.length,
        checkedDomainCount: domainsToCheck.length,
        skippedAlreadyScoredCount: Math.max(normalizedDomains.length - domainsToCheck.length, 0),
        matchedDomainCount: matchedDomainSet.size,
        matchedContactCount: Number(summary.matched_contact_count) || 0,
        upsertedCount: Number(summary.upserted_count) || 0,
        klaviyoDetectedCount: klaviyoDetectedDomains.length,
        klaviyoDetectedDomains,
        unresolvedDomains,
        notFoundDomains
    };
}

function buildClientMatchers(...values) {
    const textVariants = new Set();
    const slugVariants = new Set();
    const compactVariants = new Set();

    const addValue = (input) => {
        const raw = String(input || '').trim();
        if (!raw) return;

        const decoded = safeDecodeURIComponent(raw);
        const encodedRaw = safeEncodeURIComponent(raw);
        const encodedDecoded = safeEncodeURIComponent(decoded);

        const variants = [raw, decoded, encodedRaw, encodedDecoded]
            .map((variant) => String(variant || '').trim().toLowerCase())
            .filter(Boolean);

        for (const variant of variants) {
            textVariants.add(variant);

            const slug = variant
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '');
            if (slug) slugVariants.add(slug);

            const compact = variant.replace(/[^a-z0-9]+/g, '');
            if (compact) compactVariants.add(compact);
        }
    };

    values.forEach(addValue);

    return {
        textVariants: Array.from(textVariants),
        slugVariants: Array.from(slugVariants),
        compactVariants: Array.from(compactVariants),
        sets: {
            text: textVariants,
            slug: slugVariants,
            compact: compactVariants
        }
    };
}

function setsIntersect(leftSet, rightSet) {
    for (const value of leftSet) {
        if (rightSet.has(value)) return true;
    }
    return false;
}

function clientMatchersOverlap(left, right) {
    return setsIntersect(left.sets.text, right.sets.text)
        || setsIntersect(left.sets.slug, right.sets.slug)
        || setsIntersect(left.sets.compact, right.sets.compact);
}

/** Matches UI email-discovery state (hasDiscoveredEmail / email_find_completed_at). */
function sqlEmailHasDiscovered(alias = 'c') {
    return `(
        ${alias}.email IS NOT NULL
        AND BTRIM(${alias}.email) <> ''
        AND LOWER(${alias}.email) NOT LIKE '%not found%'
        AND LOWER(${alias}.email) != 'not_found'
    )`;
}

function sqlEmailFindStateClause(state) {
    switch (state) {
        case 'found':
            return sqlEmailHasDiscovered();
        case 'not_found':
            return `(c.email_find_completed_at IS NOT NULL AND NOT ${sqlEmailHasDiscovered()})`;
        case 'not_run':
            return `(c.email_find_completed_at IS NULL AND NOT ${sqlEmailHasDiscovered()})`;
        default:
            return null;
    }
}

/** Matches UI founder-discovery state (valid full_name / founder_find_completed_at). */
function sqlFounderHasValidName(alias = 'c') {
    return `(
        ${alias}.full_name IS NOT NULL
        AND BTRIM(${alias}.full_name) <> ''
        AND LOWER(BTRIM(${alias}.full_name)) <> 'not found'
        AND LOWER(BTRIM(${alias}.full_name)) NOT LIKE '%not found%'
        AND LOWER(BTRIM(${alias}.full_name)) <> 'not_found'
    )`;
}

/** Legacy rows stored "Not Found" in full_name before founder_find_completed_at existed. */
function sqlFounderHasLegacyNotFoundName(alias = 'c') {
    return `(
        ${alias}.full_name IS NOT NULL
        AND BTRIM(${alias}.full_name) <> ''
        AND (
            LOWER(BTRIM(${alias}.full_name)) = 'not found'
            OR LOWER(BTRIM(${alias}.full_name)) = 'not_found'
            OR LOWER(BTRIM(${alias}.full_name)) LIKE '%not found%'
        )
    )`;
}

function sqlFounderFindCompleted(alias = 'c') {
    return `(${alias}.founder_find_completed_at IS NOT NULL OR ${sqlFounderHasLegacyNotFoundName(alias)})`;
}

function sqlFounderFindStateClause(state) {
    switch (state) {
        case 'found':
            return sqlFounderHasValidName();
        case 'not_found':
            return `(${sqlFounderFindCompleted()} AND NOT ${sqlFounderHasValidName()})`;
        case 'not_run':
            return `(NOT ${sqlFounderFindCompleted()} AND NOT ${sqlFounderHasValidName()})`;
        default:
            return null;
    }
}

// ── Serper Shopping Audit helpers ───────────────────────────────────────────
// Audit results are keyed by (job_id, domain_normalized), not by contact —
// same join as SHOPPING_AUDIT_ROW_JOINS in services/db/jobs.js.
const SQL_SHOPPING_AUDIT_RAN = `EXISTS (
    SELECT 1 FROM ad_observations ao
    WHERE ao.job_id = c.job_id AND ao.domain_normalized = co.domain_normalized
)`;

const SQL_SHOPPING_AUDIT_MATCHED = `EXISTS (
    SELECT 1 FROM ad_observations ao
    WHERE ao.job_id = c.job_id AND ao.domain_normalized = co.domain_normalized
        AND ao.matched IS TRUE
)`;

function sqlShoppingAuditStateClause(state) {
    switch (state) {
        case 'ad_matched':
            return SQL_SHOPPING_AUDIT_MATCHED;
        case 'not_matched':
            return `(${SQL_SHOPPING_AUDIT_RAN} AND NOT ${SQL_SHOPPING_AUDIT_MATCHED})`;
        case 'not_run':
            return `NOT ${SQL_SHOPPING_AUDIT_RAN}`;
        default:
            return null;
    }
}

const SHOPPING_AUDIT_SIGNAL_VALUES = Object.values(SIGNAL_TYPES);

const STORE_COUNTRY_OPTIONS = [
    ['US', 'United States'], ['CA', 'Canada'], ['GB', 'United Kingdom'], ['AU', 'Australia'],
    ['NZ', 'New Zealand'], ['IE', 'Ireland'], ['DE', 'Germany'], ['FR', 'France'],
    ['NL', 'Netherlands'], ['BE', 'Belgium'], ['ES', 'Spain'], ['IT', 'Italy'],
    ['SE', 'Sweden'], ['DK', 'Denmark'], ['NO', 'Norway'], ['FI', 'Finland'],
    ['CH', 'Switzerland'], ['AT', 'Austria'], ['PT', 'Portugal'], ['PL', 'Poland'],
    ['AE', 'United Arab Emirates'], ['SG', 'Singapore'], ['HK', 'Hong Kong'], ['JP', 'Japan'],
    ['IN', 'India'], ['MX', 'Mexico'], ['BR', 'Brazil'], ['ZA', 'South Africa']
].map(([value, name]) => ({ value, label: `${name} (${value})` }));

/**
 * True when co.domain_normalized has a label in front of its registrable
 * domain ("store.brand.com", "de.brand.co.uk"). "www." is already stripped by
 * normalizeDomain. The base is two labels, or three for country second-level
 * endings ("brand.co.uk", "brand.com.au") and CentralNic-style ones
 * ("brand.uk.com"). A heuristic, not the full public-suffix list: checked on
 * ESSENCE Retention's 1.33M domains (2026-11-18), the matches are real
 * subdomains and co.uk / com.au stores are not flagged.
 */
const DOMAIN_HAS_SUBDOMAIN_SQL = `(
    array_length(string_to_array(co.domain_normalized, '.'), 1) > CASE
        WHEN co.domain_normalized ~ '\\.(co|com|net|org|gov|edu|ac|ltd|plc|gen|ne|or|go|nom|sch|mil|biz|info)\\.[a-z]{2}$'
          OR co.domain_normalized ~ '\\.(uk|us|eu|gb|za|co|ru|cn|jp|de|br|sa|se|hu|no|kr|qc)\\.(com|net)$'
        THEN 3 ELSE 2 END
)`;

const LEAD_FILTER_FIELDS = [
    // ── Contact fields ──────────────────────────────────────────────────────
    {
        key: 'full_name',
        label: 'Founder Name',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Contains' },
            { key: 'not_contains', label: 'Does Not Contain' },
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'starts_with', label: 'Starts With' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' },
            { key: 'found_and_valid', label: 'Found and Valid' }
        ]
    },
    {
        key: 'founder_find_state',
        label: 'Founder Discovery',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' }
        ],
        options: [
            { value: 'found', label: 'Found' },
            { value: 'not_found', label: 'No Founder Found' },
            { value: 'not_run', label: 'Not Searched' }
        ]
    },
    {
        key: 'email',
        label: 'Email',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Contains' },
            { key: 'not_contains', label: 'Does Not Contain' },
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'starts_with', label: 'Starts With' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'phone',
        label: 'Phone',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Contains' },
            { key: 'not_contains', label: 'Does Not Contain' },
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'starts_with', label: 'Starts With' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'email_status',
        label: 'Email Status',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ],
        options: [
            { value: 'valid', label: 'Valid' },
            { value: 'risky', label: 'Valid-Risky' },
            { value: 'invalid', label: 'Invalid' },
            { value: 'unknown', label: 'Unknown' }
        ]
    },
    {
        key: 'email_find_state',
        label: 'Email Discovery',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' }
        ],
        options: [
            { value: 'found', label: 'Found' },
            { value: 'not_found', label: 'No Email Found' },
            { value: 'not_run', label: 'Not Searched' }
        ]
    },
    {
        key: 'domain',
        label: 'Domain',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Contains' },
            { key: 'not_contains', label: 'Does Not Contain' },
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'starts_with', label: 'Starts With' },
            { key: 'ends_with', label: 'Ends With' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' },
            { key: 'has_subdomain', label: 'Contains a Subdomain' },
            { key: 'no_subdomain', label: "Doesn't Contain a Subdomain" }
        ]
    },
    {
        // Character count of the normalized domain incl. TLD ("abc.com" = 7).
        key: 'domain_length',
        label: 'Domain Length (Characters)',
        type: 'number',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' },
            { key: 'gt', label: 'Greater Than' },
            { key: 'gte', label: 'Greater Than Or Equal' }
        ]
    },
    {
        key: 'role_type',
        label: 'Role Type',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Contains' },
            { key: 'not_contains', label: 'Does Not Contain' },
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'job_id',
        label: 'Job ID',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Contains' },
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'first_line',
        label: 'First Line',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Contains' },
            { key: 'not_contains', label: 'Does Not Contain' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    // ── Date fields ─────────────────────────────────────────────────────────
    {
        key: 'created_at',
        label: 'Created At',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'between', label: 'Between' },
            { key: 'older_than_days', label: 'Older Than Days' }
        ]
    },
    {
        key: 'updated_at',
        label: 'Last Updated',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'between', label: 'Between' },
            { key: 'older_than_days', label: 'Older Than Days' }
        ]
    },
    {
        key: 'last_contacted_at',
        label: 'Last Contacted',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'between', label: 'Between' },
            { key: 'older_than_days', label: 'Older Than Days' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'email_find_completed_at',
        label: 'Email Find Completed',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'email_verify_completed_at',
        label: 'Email Verify Completed',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'enrow_verify_attempted_at',
        label: 'Enrow Verify Attempted',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'between', label: 'Between' },
            { key: 'older_than_days', label: 'Older Than Days' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    // ── Campaign / pipeline fields ───────────────────────────────────────────
    {
        key: 'added_to_campaign_at',
        label: 'Added To Campaign',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'between', label: 'Between' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'last_reply_at',
        label: 'Last Reply',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    getLeadActivityFilterField(),
    {
        key: 'instantly_status',
        label: 'Instantly Status',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' }
        ],
        options: [
            { value: 'active', label: 'Active' },
            { value: 'paused', label: 'Paused' },
            { value: 'completed', label: 'Completed' },
            { value: 'bounced', label: 'Bounced' },
            { value: 'unsubscribed', label: 'Unsubscribed' },
            { value: 'skipped', label: 'Skipped' },
            { value: 'interested', label: 'Interested' },
            { value: 'warm follow up', label: 'Warm Follow Up' },
            { value: 'meeting_booked', label: 'Meeting Booked' },
            { value: 'meeting_completed', label: 'Meeting Completed' },
            { value: 'won', label: 'Won' },
            { value: 'out_of_office', label: 'Out Of Office' },
            { value: 'not_interested', label: 'Not Interested' },
            { value: 'bad fit', label: 'Bad Fit' },
            { value: 'wrong_person', label: 'Wrong Person' },
            { value: 'lost', label: 'Lost' },
            { value: 'no_show', label: 'No Show' }
        ]
    },
    {
        key: 'has_replied',
        label: 'Has Replied',
        type: 'boolean',
        operators: [
            { key: 'is_true', label: 'Has Replied' },
            { key: 'is_false', label: 'Has Not Replied' }
        ]
    },
    {
        key: 'campaign_count_all_time',
        label: 'Campaign Count (All Time)',
        type: 'number',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'gt', label: 'Greater Than' },
            { key: 'gte', label: 'Greater Than Or Equal' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' }
        ]
    },
    {
        key: 'campaign_count_active',
        label: 'Active Campaign Count',
        type: 'number',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'gt', label: 'Greater Than' },
            { key: 'gte', label: 'Greater Than Or Equal' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' }
        ]
    },
    // ── Insight fields (contact_insights) ────────────────────────────────────
    {
        key: 'uses_klaviyo',
        label: 'Uses Klaviyo',
        type: 'boolean',
        operators: [
            { key: 'is_true', label: 'Yes' },
            { key: 'is_false', label: 'No' },
            { key: 'is_empty', label: 'Not Checked' }
        ]
    },
    {
        key: 'uses_shopify',
        label: 'Uses Shopify',
        type: 'boolean',
        operators: [
            { key: 'is_true', label: 'Yes' },
            { key: 'is_false', label: 'No' },
            { key: 'is_empty', label: 'Not Checked' }
        ]
    },
    {
        key: 'discovery_call_held',
        label: 'Discovery Call Held',
        type: 'boolean',
        operators: [
            { key: 'is_true', label: 'Yes' },
            { key: 'is_false', label: 'No' },
            { key: 'is_empty', label: 'Not Checked' }
        ]
    },
    {
        key: 'annual_revenue_min',
        label: 'Annual Revenue (Min $)',
        type: 'number',
        operators: [
            { key: 'gt', label: 'Greater Than' },
            { key: 'gte', label: 'Greater Than Or Equal' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' },
            { key: 'is_empty', label: 'Not Set' },
            { key: 'not_empty', label: 'Is Set' }
        ]
    },
    {
        key: 'annual_revenue_max',
        label: 'Annual Revenue (Max $)',
        type: 'number',
        operators: [
            { key: 'gt', label: 'Greater Than' },
            { key: 'gte', label: 'Greater Than Or Equal' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' },
            { key: 'is_empty', label: 'Not Set' },
            { key: 'not_empty', label: 'Is Set' }
        ]
    },
    // ── Store fields (companies, from Store Leads) ───────────────────────────
    {
        key: 'est_monthly_sales_usd',
        label: 'Est. Monthly Sales ($)',
        type: 'number',
        operators: [
            { key: 'gt', label: 'Greater Than' },
            { key: 'gte', label: 'Greater Than Or Equal' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' },
            { key: 'is_empty', label: 'Not Set' },
            { key: 'not_empty', label: 'Is Set' }
        ]
    },
    // ── Meta ads (domain_meta_ads, from the run modal's Meta ad count) ───────
    {
        key: 'meta_active_ads',
        label: 'Active Meta Ads',
        type: 'number',
        operators: [
            { key: 'gt', label: 'Greater Than' },
            { key: 'gte', label: 'Greater Than Or Equal' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' },
            { key: 'eq', label: 'Equals' },
            { key: 'is_empty', label: 'Never Counted' },
            { key: 'not_empty', label: 'Counted' },
            { key: 'last_count_failed', label: 'Last Count Failed' }
        ]
    },
    // ── Store check (domain_qualification, from the run modal's "Check each store first") ──
    {
        key: 'store_check_score',
        label: 'Store Check Score (0 to 1)',
        type: 'number',
        operators: [
            { key: 'gte', label: 'Greater Than Or Equal' },
            { key: 'gt', label: 'Greater Than' },
            { key: 'lt', label: 'Less Than' },
            { key: 'lte', label: 'Less Than Or Equal' },
            { key: 'is_empty', label: 'Never Checked' },
            { key: 'not_empty', label: 'Checked' }
        ]
    },
    {
        key: 'country_code',
        label: 'Store Country',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' },
            { key: 'is_empty', label: 'Not Set' },
            { key: 'not_empty', label: 'Is Set' }
        ],
        options: STORE_COUNTRY_OPTIONS
    },
    {
        key: 'store_platform',
        label: 'Store Platform',
        type: 'text',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'contains', label: 'Contains' },
            { key: 'is_empty', label: 'Is Empty' },
            { key: 'not_empty', label: 'Is Not Empty' }
        ]
    },
    {
        key: 'store_technology',
        label: 'Store App / Technology',
        type: 'text',
        operators: [
            { key: 'contains', label: 'Uses (Name Contains)' },
            { key: 'not_contains', label: 'Does Not Use' }
        ]
    },
    {
        key: 'store_state',
        label: 'Store Status',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' },
            { key: 'is_empty', label: 'Not Synced' }
        ],
        options: [
            { value: 'Active', label: 'Active' },
            { value: 'Inactive', label: 'Inactive' },
            { value: 'Password Protected', label: 'Password Protected' },
            { value: 'Redirect', label: 'Redirect' },
            { value: 'Not Found', label: 'Not Found In Store Leads' }
        ]
    },
    {
        key: 'storeleads_synced_at',
        label: 'Store Leads Synced',
        type: 'date',
        operators: [
            { key: 'on_or_after', label: 'On Or After' },
            { key: 'on_or_before', label: 'On Or Before' },
            { key: 'is_empty', label: 'Never' },
            { key: 'not_empty', label: 'Any Time' }
        ]
    },
    // ── Import tracking ──────────────────────────────────────────────────────
    {
        key: 'import_batch',
        label: 'Import Batch',
        type: 'enum',
        // Options are per-client (lead_import_batches) — injected by the
        // filter-fields endpoint when a clientId is provided.
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' },
            { key: 'is_empty', label: 'Not Imported' },
            { key: 'not_empty', label: 'Any Import' }
        ]
    },
    {
        key: 'list',
        label: 'List',
        type: 'enum',
        // Options are per-client (lead_lists) — injected by the filter-fields
        // endpoint when a clientId is provided.
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' },
            { key: 'is_empty', label: 'Not On A List' },
            { key: 'not_empty', label: 'On Any List' }
        ]
    },
    // ── Serper Shopping Audit (ad_observations / signal_emissions) ──────────
    {
        key: 'shopping_audit_state',
        label: 'Serper Shopping Audit',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' }
        ],
        options: [
            { value: 'ad_matched', label: 'Ad Matched' },
            { value: 'not_matched', label: 'Ran — No Ad Match' },
            { value: 'not_run', label: 'Not Run' }
        ]
    },
    {
        key: 'shopping_audit_signal',
        label: 'Shopping Audit Signal',
        type: 'enum',
        operators: [
            { key: 'eq', label: 'Equals' },
            { key: 'neq', label: 'Does Not Equal' },
            { key: 'in', label: 'Is Any Of' },
            { key: 'not_in', label: 'Is None Of' },
            { key: 'is_empty', label: 'No Signal' },
            { key: 'not_empty', label: 'Any Signal' }
        ],
        options: [
            { value: 'price_mismatch', label: 'Price Mismatch' },
            { value: 'stock_mismatch', label: 'Stock Mismatch' },
            { value: 'broken_page', label: 'Broken Page' },
            { value: 'review_syndication_gap', label: 'Review Syndication Gap' },
            { value: 'no_stars_vs_competitor', label: 'No Stars vs Competitor' },
            { value: 'no_sale_vs_competitor', label: 'No Sale Price vs Competitor' },
            { value: 'no_shipping_vs_competitor', label: 'No Shipping Info vs Competitor' },
            { value: 'title_quality', label: 'Weak Product Title' },
            { value: 'ad_match', label: 'Ad Match (No Issue Found)' }
        ]
    }
];

const LEAD_FILTER_FIELD_MAP = new Map(LEAD_FILTER_FIELDS.map((field) => [field.key, field]));

function getLeadFilterFieldsPayload(dynamicOptions = {}) {
    return LEAD_FILTER_FIELDS.map((field) => {
        const resolved = field.key === LEAD_ACTIVITY_FIELD_KEY
            ? getLeadActivityFilterField(dynamicOptions)
            : field;
        return annotateLeadFilterField({
            key: resolved.key,
            label: resolved.label,
            type: resolved.type,
            operators: resolved.operators,
            options: dynamicOptions[resolved.key] || resolved.options || [],
            ...(resolved.timeframes ? { timeframes: resolved.timeframes } : {}),
            ...(resolved.units ? { units: resolved.units } : {}),
            ...(resolved.whereDimensions ? { whereDimensions: resolved.whereDimensions } : {})
        });
    });
}

function parseLeadFiltersQuery(rawFilters) {
    if (typeof rawFilters !== 'string' || !rawFilters.trim()) return { clauses: [] };

    let parsed;
    try {
        parsed = JSON.parse(rawFilters);
    } catch {
        const error = new Error('Invalid filters JSON.');
        error.statusCode = 400;
        throw error;
    }

    // Backward compat: accept old flat array format (all AND)
    if (Array.isArray(parsed)) {
        return { clauses: parsed.slice(0, 25).map((c) => ({ ...c, joinOp: 'AND' })) };
    }

    if (parsed && typeof parsed === 'object') {
        // Old format: { logic, clauses } — spread joinOp from global logic
        if (parsed.logic) {
            const logic = String(parsed.logic || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';
            const clauses = Array.isArray(parsed.clauses) ? parsed.clauses.slice(0, 25) : [];
            return { clauses: clauses.map((c) => ({ ...c, joinOp: logic })) };
        }
        // New format: { clauses: [{...clause, joinOp}] }
        const clauses = Array.isArray(parsed.clauses) ? parsed.clauses.slice(0, 25) : [];
        return {
            clauses: clauses.map((c) => ({
                ...c,
                joinOp: String(c.joinOp || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND'
            }))
        };
    }

    const error = new Error('filters must be a JSON object or array.');
    error.statusCode = 400;
    throw error;
}

function parseLeadFiltersInput(rawFilters) {
    if (typeof rawFilters === 'string') {
        return parseLeadFiltersQuery(rawFilters);
    }
    if (Array.isArray(rawFilters)) {
        return { clauses: rawFilters.slice(0, 25).map((c) => ({ ...c, joinOp: 'AND' })) };
    }
    if (rawFilters && typeof rawFilters === 'object' && Array.isArray(rawFilters.clauses)) {
        return {
            clauses: rawFilters.clauses.slice(0, 25).map((c) => ({
                ...c,
                joinOp: String(c.joinOp || rawFilters.logic || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND'
            }))
        };
    }
    return { clauses: [] };
}

/**
 * `filter_campaign_stats` aggregates every campaign membership for the tenant
 * (78k contacts / 116k rows on the largest client), so its shape decides the cost
 * of the whole leads list. Two things keep it cheap:
 *
 * 1. `COUNT(*)` instead of `COUNT(DISTINCT cic.campaign_id)`. The primary key is
 *    `(contact_id, campaign_id)`, so within a `GROUP BY cic.contact_id` group
 *    campaign_id is already unique — the DISTINCT is provably redundant, and it
 *    was forcing a sort.
 * 2. The two `ARRAY_AGG(DISTINCT LOWER(...))` columns are built only when an
 *    `instantly_status` filter actually reads them. They are the only other
 *    per-group sort in the aggregate.
 *
 * Together those flip the plan from a disk-spilling GroupAggregate to a
 * HashAggregate: measured 3,559 ms → 586 ms on agency HoPJjMpaKjMqw6TCjlzz9jYEoFM2
 * / client 2, identical 78,277 output rows.
 *
 * MATERIALIZED is load-bearing: the CTE is referenced once, so without it the
 * planner inlines the aggregate — and when the outer row estimate collapses to 1
 * (e.g. expression filters it has no stats for), it happily nested-loops the
 * whole aggregate per outer row. That exact plan took the vulcan-digital export
 * from ~190 ms to 41.7 s (statement timeout).
 */
function buildLeadListBaseWithClause(
    requiresFilterCampaignStats,
    requiresFilterInsights,
    {
        requiresStatusLabels = true,
        includeScopedCompanies = true,
        companyColumns = NARROW_COMPANY_COLUMNS,
        companyPrefilterSql = null,
        textHitsCte = null,
        insightFlagSetCtes = ''
    } = {}
) {
    return `
            WITH ${includeScopedCompanies ? `scoped_companies AS (
                SELECT${companyColumns}
                FROM companies
                WHERE agency_id = $1
                AND client_id = $2
            ),` : ''}
            scoped_campaigns AS (
                SELECT
                    id,
                    instantly_campaign_id,
                    name
                FROM instantly_campaigns
                WHERE agency_id = $1
                AND client_id = $2
            )
            ${companyPrefilterSql ? `,
            matching_companies AS MATERIALIZED (
                SELECT co.id
                FROM companies co
                WHERE co.agency_id = $1
                AND co.client_id = $2
                AND (${companyPrefilterSql})
            )` : ''}
            ${textHitsCte ? `,
            ${textHitsCte}` : ''}
            ${requiresFilterCampaignStats ? `,
            filter_campaign_stats AS MATERIALIZED (
                SELECT
                    cic.contact_id,
                    COUNT(*)::int AS campaign_count_all_time,
                    COUNT(*) FILTER (WHERE cic.active = TRUE)::int AS campaign_count_active,
                    MAX(cic.added_at) AS last_campaign_added_at,
                    MAX(cic.timestamp_last_reply) AS last_reply_at,
                    BOOL_OR(cic.email_reply_count > 0) AS has_replied${requiresStatusLabels ? `,
                    ARRAY_REMOVE(
                        ARRAY_AGG(DISTINCT LOWER(cic.lead_status_label)) FILTER (
                            WHERE cic.active = TRUE
                            AND cic.lead_status_label IS NOT NULL
                        ),
                        NULL
                    ) AS active_lead_status_labels,
                    ARRAY_REMOVE(
                        ARRAY_AGG(DISTINCT LOWER(cic.interest_status_label)) FILTER (
                            WHERE cic.active = TRUE
                            AND cic.interest_status_label IS NOT NULL
                        ),
                        NULL
                    ) AS active_interest_status_labels,
                    ARRAY_REMOVE(
                        ARRAY_AGG(DISTINCT cic.interest_status) FILTER (
                            WHERE cic.active = TRUE
                            AND cic.interest_status IS NOT NULL
                        ),
                        NULL
                    ) AS active_interest_status_values` : ''}
                FROM contact_instantly_campaigns cic
                JOIN scoped_campaigns sc_scope ON sc_scope.id = cic.campaign_id
                GROUP BY cic.contact_id
            )` : ''}
            ${requiresFilterInsights ? `,
            filter_insights AS (
                SELECT
                    contact_id,
                    uses_klaviyo,
                    uses_shopify,
                    discovery_call_held,
                    last_discovery_call_at,
                    annual_revenue_min,
                    annual_revenue_max
                FROM contact_insights
                WHERE agency_id = $1
                AND client_id = $2
            )` : ''}${insightFlagSetCtes}
        `;
}

/** Normalize Instantly status filter tokens ("Warm_Follow-Up" → "warm follow up"). */
function normalizeInstantlyStatusFilterToken(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ');
}

function isWarmFollowUpFilterValue(value) {
    return normalizeInstantlyStatusFilterToken(value) === 'warm follow up';
}

function emptyEnrichPreview() {
    return {
        totalContacts: 0,
        totalDomains: 0,
        founderContacts: 0,
        nonFounderContacts: 0,
        withEmail: 0,
        withoutEmail: 0,
        withFounderName: 0,
        verifiedValid: 0,
        withFirstLine: 0
    };
}

/** Per-stage eligibility stats for the filtered set (enrich-filtered preview). */
async function queryFilteredLeadEnrichStats(filterContext) {
    const { whereClause, filterParams, baseWithClause, filterJoins } = filterContext;
    const result = await pool.query(
        `${baseWithClause}
        SELECT
            COUNT(*)::int AS total_contacts,
            COUNT(DISTINCT co.domain_normalized)::int AS total_domains,
            COUNT(*) FILTER (WHERE c.role_type = 'founder')::int AS founder_contacts,
            COUNT(*) FILTER (WHERE c.role_type = 'founder'
                AND c.email IS NOT NULL AND BTRIM(c.email) <> '')::int AS with_email,
            COUNT(*) FILTER (WHERE c.role_type = 'founder'
                AND (c.email IS NULL OR BTRIM(c.email) = ''))::int AS without_email,
            COUNT(*) FILTER (WHERE c.role_type = 'founder'
                AND c.full_name IS NOT NULL AND BTRIM(c.full_name) <> ''
                AND LOWER(BTRIM(c.full_name)) <> 'not found')::int AS with_founder_name,
            COUNT(*) FILTER (WHERE c.role_type = 'founder'
                AND LOWER(COALESCE(c.email_status, '')) = 'valid')::int AS verified_valid,
            COUNT(*) FILTER (WHERE c.role_type = 'founder'
                AND c.personalization_first_line IS NOT NULL
                AND BTRIM(c.personalization_first_line) <> '')::int AS with_first_line
        FROM contacts c
        JOIN scoped_companies co ON c.company_id = co.id
        ${filterJoins}
        WHERE ${whereClause}`,
        filterParams
    );
    const row = result.rows[0] || {};
    return {
        totalContacts: row.total_contacts || 0,
        totalDomains: row.total_domains || 0,
        founderContacts: row.founder_contacts || 0,
        nonFounderContacts: Math.max(0, (row.total_contacts || 0) - (row.founder_contacts || 0)),
        withEmail: row.with_email || 0,
        withoutEmail: row.without_email || 0,
        withFounderName: row.with_founder_name || 0,
        verifiedValid: row.verified_valid || 0,
        withFirstLine: row.with_first_line || 0
    };
}

/**
 * Materialize the filtered lead set into pipeline seed rows — one per domain,
 * preferring the founder contact. Consumed by POST /api/jobs (leadFilter mode).
 * Ordering matches the leads list (newest contact first) so an optional
 * rowLimit means "the first N leads you see in the table".
 */
export async function queryFilteredLeadSeedRows(agencyId, clientId, queryInput = {}, { rowLimit = null } = {}) {
    const filterContext = await buildLeadListFilterContext(agencyId, clientId, queryInput);
    if (filterContext.emptyResult) return [];
    const { whereClause, filterParams, baseWithClause, filterJoins } = filterContext;

    const params = [...filterParams];
    let limitSql = '';
    const parsedLimit = Number.parseInt(rowLimit, 10);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
        params.push(parsedLimit);
        limitSql = `LIMIT $${params.length}`;
    }

    const result = await pool.query(
        `${baseWithClause}
        SELECT domain, full_name, email
        FROM (
            SELECT DISTINCT ON (co.domain_normalized)
                co.domain_normalized AS domain,
                c.full_name,
                c.email,
                c.created_at,
                c.id
            FROM contacts c
            JOIN scoped_companies co ON c.company_id = co.id
            ${filterJoins}
            WHERE ${whereClause}
            ORDER BY co.domain_normalized, (c.role_type = 'founder') DESC, c.created_at DESC, c.id DESC
        ) seed
        ORDER BY seed.created_at DESC, seed.id DESC
        ${limitSql}`,
        params
    );
    return result.rows;
}

export async function buildLeadListFilterContext(agencyId, clientId, queryInput = {}) {
    const {
        emailStatus,
        emailStatusMulti,
        roleType,
        search,
        fullName,
        founderFilter,
        emailFilter,
        instantlyStatus,
        filters: rawFilters,
        jobId,
        createdAfter,
        createdBefore,
        instantlyCampaignId,
        listId,
        searchField: explicitSearchFieldRaw
    } = queryInput;

    const { clauses: dynamicFilters } = parseLeadFiltersInput(rawFilters);
    let warmFollowUpInterestValue = null;
    if (leadListNeedsWarmFollowUpConfig({ instantlyStatus, filters: dynamicFilters })) {
        const warmFollowUpConfigResult = await pool.query(
            `SELECT warm_follow_up_interest_value
             FROM clients
             WHERE id = $1
             LIMIT 1`,
            [clientId]
        );
        const warmFollowUpInterestValueRaw = warmFollowUpConfigResult.rows[0]?.warm_follow_up_interest_value;
        warmFollowUpInterestValue = Number.isFinite(Number(warmFollowUpInterestValueRaw))
            ? Number(warmFollowUpInterestValueRaw)
            : null;
    }

    const rawSearchTerm = typeof search === 'string' ? search.trim() : '';
    const searchClassification = classifyLeadSearch(rawSearchTerm);
    const explicitSearchField = typeof explicitSearchFieldRaw === 'string'
        ? explicitSearchFieldRaw.trim().toLowerCase()
        : '';
    let searchKind = searchClassification.kind;
    const searchValue = searchClassification.value;
    let textHitsCte = null;
    if (explicitSearchField === 'email' && searchValue) searchKind = 'email';
    else if (explicitSearchField === 'domain' && searchValue) searchKind = 'domain';
    else if (explicitSearchField === 'text' && searchValue) searchKind = 'text';
    const searchTerm = searchValue;
    const requiresFilterCampaignStats = leadFiltersRequireCampaignStats(dynamicFilters);
    const requiresFilterInsights = leadFiltersRequireInsights(dynamicFilters);
    const hasAnyLeadFilters = Boolean(
        emailStatus
        || emailStatusMulti
        || roleType
        || searchTerm
        || (typeof fullName === 'string' && fullName.trim())
        || founderFilter
        || emailFilter
        || instantlyStatus
        || (typeof jobId === 'string' && jobId.trim())
        || createdAfter
        || createdBefore
        || instantlyCampaignId
        || listId
        || dynamicFilters.length > 0
    );

    let whereClause = 'c.agency_id = $1 AND c.client_id = $2';
    const paramsState = {
        params: [agencyId, clientId],
        paramIndex: 3
    };
    const params = paramsState.params;
    let paramIndex = paramsState.paramIndex;

    if (emailStatus) {
        if (emailStatus === 'not_run') {
            whereClause += ` AND (c.email_status IS NULL OR c.email_status = '')`;
        } else {
            whereClause += ` AND c.email_status = $${paramIndex}`;
            params.push(emailStatus);
            paramIndex++;
        }
        paramsState.paramIndex = paramIndex;
    }

    if (emailStatusMulti) {
        const statuses = String(emailStatusMulti).split(',').filter((s) => s.trim());
        if (statuses.length > 0) {
            const placeholders = statuses.map((_, i) => `$${paramIndex + i}`).join(',');
            whereClause += ` AND c.email_status IN (${placeholders})`;
            params.push(...statuses);
            paramIndex += statuses.length;
            paramsState.paramIndex = paramIndex;
        }
    }

    if (roleType) {
        whereClause += ` AND c.role_type = $${paramIndex}`;
        params.push(roleType);
        paramIndex++;
        paramsState.paramIndex = paramIndex;
    }

    if (searchTerm) {
        if (searchKind === 'email') {
            whereClause += ` AND LOWER(c.email) = $${paramIndex}`;
            params.push(searchTerm);
            paramIndex++;
        } else if (searchKind === 'domain') {
            whereClause += ` AND co.domain_normalized = $${paramIndex}`;
            params.push(searchTerm);
            paramIndex++;
        } else {
            const probed = await probeTextSearchContactIds(searchTerm, { clientId });
            if (probed.status === 'ids') {
                whereClause += ` AND c.id = ANY($${paramIndex}::bigint[])`;
                params.push(probed.ids);
                paramIndex++;
            } else if (probed.status === 'overflow') {
                // The term matches too many rows to ship as an id list. Keep the
                // trigram indexes on a fenced, client-scoped subquery instead of
                // walking created_at and applying LIKE to every lead.
                textHitsCte = textHitsCteSql(`$${paramIndex}`);
                params.push(`%${searchTerm}%`);
                paramIndex++;
                whereClause += ` AND c.id IN (SELECT id FROM text_hits)`;
            } else {
                whereClause += ` AND (
                    LOWER(c.full_name) LIKE $${paramIndex}
                    OR LOWER(c.email) LIKE $${paramIndex}
                )`;
                params.push(`%${searchTerm}%`);
                paramIndex++;
            }
        }
        paramsState.paramIndex = paramIndex;
    }

    if (fullName) {
        const nameTerm = `%${String(fullName).toLowerCase()}%`;
        whereClause += ` AND LOWER(c.full_name) LIKE $${paramIndex}`;
        params.push(nameTerm);
        paramIndex++;
        paramsState.paramIndex = paramIndex;
    }

    if (founderFilter === 'exists') {
        whereClause += ` AND c.full_name IS NOT NULL AND c.full_name != '' AND LOWER(c.full_name) NOT LIKE '%not found%' AND LOWER(c.full_name) != 'not_found'`;
    } else if (founderFilter === 'not_found') {
        whereClause += ` AND (c.full_name IS NULL OR c.full_name = '' OR LOWER(c.full_name) LIKE '%not found%' OR LOWER(c.full_name) = 'not_found')`;
    }

    if (emailFilter === 'exists' || emailFilter === 'found') {
        const findClause = sqlEmailFindStateClause('found');
        if (findClause) whereClause += ` AND ${findClause}`;
    } else if (emailFilter === 'not_found') {
        const findClause = sqlEmailFindStateClause('not_found');
        if (findClause) whereClause += ` AND ${findClause}`;
    } else if (emailFilter === 'not_run') {
        const findClause = sqlEmailFindStateClause('not_run');
        if (findClause) whereClause += ` AND ${findClause}`;
    }

    if (typeof instantlyStatus === 'string' && instantlyStatus.trim()) {
        const normalizedInstantlyStatus = instantlyStatus.trim().toLowerCase();
        const matchWarmFollowUpValue = isWarmFollowUpFilterValue(normalizedInstantlyStatus)
            && warmFollowUpInterestValue !== null;
        whereClause += ` AND EXISTS (
                SELECT 1
                FROM contact_instantly_campaigns cic_status
                WHERE cic_status.contact_id = c.id
                AND cic_status.active = TRUE
                AND (
                    LOWER(COALESCE(cic_status.interest_status_label, '')) = $${paramIndex}
                    OR LOWER(COALESCE(cic_status.lead_status_label, '')) = $${paramIndex}
                    ${matchWarmFollowUpValue ? `OR cic_status.interest_status = $${paramIndex + 1}` : ''}
                )
            )`;
        params.push(normalizedInstantlyStatus);
        paramIndex++;
        if (matchWarmFollowUpValue) {
            params.push(warmFollowUpInterestValue);
            paramIndex++;
        }
        paramsState.paramIndex = paramIndex;
    }

    if (typeof jobId === 'string' && jobId.trim()) {
        const ref = `$${paramIndex}`;
        whereClause += ` AND ${sqlLeadIdsMatchingJob(
            `c_job.job_id = ${ref}`,
            `j_meta.id = ${ref}`
        )}`;
        params.push(jobId.trim());
        paramIndex++;
        paramsState.paramIndex = paramIndex;
    }

    if (createdAfter) {
        whereClause += ` AND c.created_at >= $${paramIndex}::timestamp`;
        params.push(createdAfter);
        paramIndex++;
        paramsState.paramIndex = paramIndex;
    }

    if (createdBefore) {
        whereClause += ` AND c.created_at <= $${paramIndex}::timestamp`;
        params.push(createdBefore);
        paramIndex++;
        paramsState.paramIndex = paramIndex;
    }

    if (instantlyCampaignId) {
        const campaignResult = await pool.query(
            `SELECT id
                 FROM instantly_campaigns
                 WHERE agency_id = $1
                 AND client_id = $2
                 AND instantly_campaign_id = $3
                 LIMIT 1`,
            [agencyId, clientId, instantlyCampaignId]
        );

        const sqlInstantlyCampaignId = campaignResult.rows[0]?.id || null;
        if (!sqlInstantlyCampaignId) {
            return { emptyResult: true, hasAnyLeadFilters, requiresFilterCampaignStats, requiresFilterInsights };
        }

        whereClause += ` AND EXISTS (
                SELECT 1
                FROM contact_instantly_campaigns cic_filter
                WHERE cic_filter.contact_id = c.id
                AND cic_filter.campaign_id = $${paramIndex}
                AND cic_filter.active = TRUE
            )`;
        params.push(sqlInstantlyCampaignId);
        paramIndex++;
        paramsState.paramIndex = paramIndex;
    }

    const parsedListId = parseLeadListId(listId);
    if (listId != null && String(listId).trim() !== '' && !parsedListId) {
        return { emptyResult: true, hasAnyLeadFilters, requiresFilterCampaignStats, requiresFilterInsights };
    }
    if (parsedListId) {
        const listRow = await pool.query(
            `SELECT id FROM lead_lists WHERE agency_id = $1 AND client_id = $2 AND id = $3 LIMIT 1`,
            [agencyId, clientId, parsedListId]
        );
        if (!listRow.rows[0]) {
            return { emptyResult: true, hasAnyLeadFilters, requiresFilterCampaignStats, requiresFilterInsights };
        }
        whereClause += ` AND EXISTS (
                SELECT 1
                FROM lead_list_members llm_filter
                WHERE llm_filter.list_id = $${paramIndex}::bigint
                AND llm_filter.contact_id = c.id
            )`;
        params.push(parsedListId);
        paramIndex++;
        paramsState.paramIndex = paramIndex;
    }

    const { clauses: dynamicClauses, joinAfter } = buildDynamicLeadFilterClauses(dynamicFilters, paramsState, {
        warmFollowUpInterestValue,
        campaignStatsFromCte: requiresFilterCampaignStats
    });
    const salesHoist = hoistSalesCompanyFilter(dynamicClauses, joinAfter);
    const contactDynamicClauses = salesHoist ? salesHoist.contactClauses : dynamicClauses;
    const companyPrefilterSql = salesHoist ? salesHoist.companySql : null;
    const dynamicWhere = salesHoist
        ? joinAndClauses(contactDynamicClauses)
        : joinDynamicClauses(dynamicClauses, dynamicFilters);
    if (dynamicWhere) {
        whereClause += ` AND ${dynamicWhere}`;
    }
    if (companyPrefilterSql) {
        whereClause += ` AND c.company_id IN (SELECT id FROM matching_companies)`;
    }
    paramIndex = paramsState.paramIndex;

    const filterParams = [...params];
    const requiresStatusLabels = leadFiltersRequireStatusLabels(dynamicFilters);
    const companyColumns = dynamicFilters.some(
        (filter) => normalizeOptionalText(filter?.field)?.toLowerCase() === 'store_technology'
    ) ? WIDE_COMPANY_COLUMNS : NARROW_COMPANY_COLUMNS;
    const withOptions = {
        requiresStatusLabels,
        companyColumns,
        companyPrefilterSql,
        textHitsCte,
        insightFlagSetCtes: buildInsightFlagSetCtes(dynamicFilters)
    };
    const baseWithClause = buildLeadListBaseWithClause(
        requiresFilterCampaignStats,
        requiresFilterInsights,
        withOptions
    );
    // The page query joins companies by primary key after LIMIT. It must not
    // carry scoped_companies: store_apps and store_technologies live on that
    // row, and an inlined copy is read for every candidate an activity filter
    // rejects. Sales predicates use matching_companies instead.
    const pageWithClause = buildLeadListBaseWithClause(
        requiresFilterCampaignStats,
        requiresFilterInsights,
        { ...withOptions, includeScopedCompanies: false }
    );
    const filterJoins = `
            ${requiresFilterCampaignStats ? 'LEFT JOIN filter_campaign_stats cs ON cs.contact_id = c.id' : ''}
            ${requiresFilterInsights ? 'LEFT JOIN filter_insights fi ON fi.contact_id = c.id' : ''}`;

    return {
        emptyResult: false,
        whereClause,
        filterParams,
        baseWithClause,
        pageWithClause,
        filterJoins,
        requiresFilterCampaignStats,
        requiresFilterInsights,
        hasAnyLeadFilters,
        hasDynamicFilters: dynamicFilters.length > 0,
        driveFromMatchingCompanies: Boolean(companyPrefilterSql)
    };
}

const CAMPAIGN_STATS_FILTER_FIELDS = new Set([
    'added_to_campaign_at', 'instantly_status', 'last_reply_at', 'has_replied'
]);

const INSIGHTS_FILTER_FIELDS = new Set([
    'uses_klaviyo', 'uses_shopify', 'discovery_call_held',
    'annual_revenue_min', 'annual_revenue_max'
]);

function leadFiltersRequireCampaignStats(filters) {
    return filters.some((filter) => {
        const fieldKey = normalizeOptionalText(filter?.field)?.toLowerCase() || '';
        if (CAMPAIGN_STATS_FILTER_FIELDS.has(fieldKey)) return true;
        if (fieldKey === LEAD_ACTIVITY_FIELD_KEY) {
            return leadActivityFilterNeedsJoins(filter?.op, filter?.value).campaignStats;
        }
        return false;
    });
}

/**
 * Only an `instantly_status` filter reads `active_lead_status_labels` /
 * `active_interest_status_labels`. Every other campaign-stats filter can skip
 * the two ARRAY_AGG(DISTINCT …) columns — see buildLeadListBaseWithClause.
 */
function leadFiltersRequireStatusLabels(filters) {
    return filters.some(
        (filter) => normalizeOptionalText(filter?.field)?.toLowerCase() === 'instantly_status'
    );
}

/**
 * Yes / No on a contact_insights flag (Uses Klaviyo, Uses Shopify, Discovery
 * Call Held) matches against a set of contact ids built once per query:
 *
 *   insight_uses_klaviyo_yes AS MATERIALIZED (SELECT contact_id FROM contact_insights …)
 *   … AND c.id IN (SELECT contact_id FROM insight_uses_klaviyo_yes)
 *
 * Read through the filter_insights LEFT JOIN, Postgres probed contact_insights
 * once per candidate contact: it guessed ~7k candidates where there were 275k,
 * so "Uses Klaviyo + Store Country + Est. Monthly Sales" on ESSENCE Retention
 * took 50.8s and hit the 45s statement timeout (2026-12-14). A plain
 * `IN (SELECT … FROM contact_insights)` gets the same per-row plan. A
 * MATERIALIZED set cannot be probed per row, so it is hashed once: 17.5s cold,
 * 6s warm before idx_contact_insights_client_klaviyo_yes (migration 0087).
 * "Is Empty" still reads fi: it must also match contacts with no insights row.
 */
const INSIGHT_FLAG_FIELDS = new Set(['uses_klaviyo', 'uses_shopify', 'discovery_call_held']);
const INSIGHT_FLAG_OPS = { is_true: 'yes', is_false: 'no' };

function insightFlagSetName(fieldKey, operatorKey) {
    return `insight_${fieldKey}_${INSIGHT_FLAG_OPS[operatorKey]}`;
}

function isInsightFlagSetFilter(fieldKey, operatorKey) {
    return INSIGHT_FLAG_FIELDS.has(fieldKey) && Boolean(INSIGHT_FLAG_OPS[operatorKey]);
}

/** `, name AS MATERIALIZED (…)` for each Yes / No flag filter. $1 agency, $2 client. */
function buildInsightFlagSetCtes(filters) {
    const sets = new Map();
    for (const filter of filters) {
        const fieldKey = normalizeOptionalText(filter?.field)?.toLowerCase() || '';
        const operatorKey = normalizeOptionalText(filter?.op)?.toLowerCase() || '';
        if (!isInsightFlagSetFilter(fieldKey, operatorKey)) continue;
        const condition = operatorKey === 'is_true' ? 'IS TRUE' : 'IS FALSE';
        sets.set(insightFlagSetName(fieldKey, operatorKey), `${fieldKey} ${condition}`);
    }
    return Array.from(sets, ([name, condition]) => `,
            ${name} AS MATERIALIZED (
                SELECT contact_id
                FROM contact_insights
                WHERE agency_id = $1
                AND client_id = $2
                AND ${condition}
            )`).join('');
}

function leadFiltersRequireInsights(filters) {
    return filters.some((filter) => {
        const fieldKey = normalizeOptionalText(filter?.field)?.toLowerCase() || '';
        const operatorKey = normalizeOptionalText(filter?.op)?.toLowerCase() || '';
        if (isInsightFlagSetFilter(fieldKey, operatorKey)) return false;
        if (INSIGHTS_FILTER_FIELDS.has(fieldKey)) return true;
        if (fieldKey === LEAD_ACTIVITY_FIELD_KEY) {
            return leadActivityFilterNeedsJoins(filter?.op, filter?.value).insights;
        }
        return false;
    });
}

const DATE_FILTER_FIELDS = new Set([
    'created_at', 'updated_at', 'last_contacted_at', 'added_to_campaign_at', 'email_find_completed_at', 'email_verify_completed_at', 'enrow_verify_attempted_at', 'last_reply_at',
    'storeleads_synced_at'
]);
const NUMERIC_FILTER_FIELDS = new Set([
    'campaign_count_all_time', 'campaign_count_active', 'annual_revenue_min', 'annual_revenue_max',
    'est_monthly_sales_usd', 'domain_length', 'meta_active_ads', 'store_check_score'
]);

function normalizeLeadFilterValue(fieldKey, operatorKey, rawValue) {
    // Operators that need no value
    if (operatorKey === 'is_empty' || operatorKey === 'not_empty'
        || operatorKey === 'is_true' || operatorKey === 'is_false'
        || operatorKey === 'found_and_valid' || operatorKey === 'last_count_failed'
        || operatorKey === 'has_subdomain' || operatorKey === 'no_subdomain') return null;

    // Multi-value operators — value is a JSON array string
    if (operatorKey === 'in' || operatorKey === 'not_in' || operatorKey === 'between') {
        let arr;
        try { arr = JSON.parse(rawValue); } catch { return null; }
        if (!Array.isArray(arr) || arr.length === 0) return null;
        if (operatorKey === 'between' && arr.length < 2) return null;
        return arr.map((v) => String(v ?? '').trim()).filter(Boolean);
    }

    if (NUMERIC_FILTER_FIELDS.has(fieldKey) || operatorKey === 'older_than_days') {
        const parsed = Number(rawValue);
        return Number.isFinite(parsed) ? parsed : null;
    }

    if (DATE_FILTER_FIELDS.has(fieldKey)) {
        const normalized = normalizeOptionalTimestamp(rawValue);
        return normalized || null;
    }

    const normalizedText = normalizeOptionalText(rawValue);
    if (!normalizedText) return null;

    if (fieldKey === 'email_status') {
        const lowered = normalizedText.toLowerCase();
        return lowered === 'valid-risky' ? 'risky' : lowered;
    }

    if (fieldKey === 'email_find_state') {
        return normalizedText.toLowerCase();
    }

    if (fieldKey === 'founder_find_state') {
        return normalizedText.toLowerCase();
    }

    if (fieldKey === 'instantly_status') {
        return normalizedText.toLowerCase();
    }

    if (fieldKey === 'shopping_audit_state' || fieldKey === 'shopping_audit_signal') {
        return normalizedText.toLowerCase();
    }

    return normalizedText;
}

/**
 * Leads written by a job, plus existing leads on domains an ads-only Meta ad
 * run counted or reused. Ads-only never sets contacts.job_id, so a Job ID
 * filter on that column alone returns nothing.
 *
 * Both predicates are caller-bound (`$n` refs). `$1` / `$2` are the list
 * query's agency and client. The union starts from the job, not from every
 * contact: a correlated EXISTS here planned as a scan of the whole client.
 */
function sqlLeadIdsMatchingJob(contactPredicate, jobPredicate) {
    return `c.id IN (
        SELECT c_job.id
          FROM contacts c_job
         WHERE c_job.agency_id = $1
           AND c_job.client_id = $2
           AND (${contactPredicate})
        UNION
        SELECT c_ads.id
          FROM jobs j_meta
          JOIN job_domains jd_meta
            ON jd_meta.job_id = j_meta.id
           AND jd_meta.agency_id = j_meta.agency_id
          JOIN companies co_meta
            ON co_meta.client_id = j_meta.client_id
           AND co_meta.agency_id = j_meta.agency_id
           AND co_meta.domain_normalized = jd_meta.domain_normalized
          JOIN contacts c_ads
            ON c_ads.company_id = co_meta.id
           AND c_ads.agency_id = co_meta.agency_id
           AND c_ads.client_id = co_meta.client_id
         WHERE j_meta.agency_id = $1
           AND j_meta.client_id = $2
           AND (j_meta.options->'metaAds'->>'only') = 'true'
           AND jd_meta.meta_ads_status IN ('counted', 'reused')
           AND (${jobPredicate})
    )`;
}

/**
 * Build a WHERE fragment from per-clause joinOp.
 * Clauses connected by AND are grouped together; OR separates groups.
 * Result: AND (groupA_clause1 AND groupA_clause2) OR (groupB_clause1) ...
 * wrapped appropriately so the whole expression is safe to AND into a parent WHERE.
 */
function joinAndClauses(sqlClauses) {
    if (sqlClauses.length === 0) return null;
    if (sqlClauses.length === 1) return sqlClauses[0];
    return sqlClauses.map((clause) => `(${clause})`).join(' AND ');
}

function joinDynamicClauses(sqlClauses, rawFilters) {
    if (sqlClauses.length === 0) return null;
    // rawFilters[i].joinOp is the connector AFTER clause i
    const groups = [];
    let currentGroup = [sqlClauses[0]];
    for (let i = 0; i < sqlClauses.length - 1; i++) {
        const joinOp = String(rawFilters[i]?.joinOp || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';
        if (joinOp === 'OR') {
            groups.push(currentGroup);
            currentGroup = [sqlClauses[i + 1]];
        } else {
            currentGroup.push(sqlClauses[i + 1]);
        }
    }
    groups.push(currentGroup);

    const groupSql = groups
        .map((g) => g.map((c) => `(${c})`).join(' AND '))
        .filter(Boolean);

    if (groupSql.length === 1) return groupSql[0];
    return `(${groupSql.join(' OR ')})`;
}

function buildDynamicLeadFilterClauses(rawFilters, paramsState, { warmFollowUpInterestValue = null, campaignStatsFromCte = true } = {}) {
    const clauses = [];
    const joinAfter = [];
    let joinForClausesJustPushed = 'AND';
    const flushJoins = () => {
        while (joinAfter.length < clauses.length) joinAfter.push(joinForClausesJustPushed);
    };
    const bindParam = (value) => {
        paramsState.params.push(value);
        const ref = `$${paramsState.paramIndex}`;
        paramsState.paramIndex += 1;
        return ref;
    };

    // Helper: bind each element of an array and return [ref, ref, ...]
    const bindArray = (arr) => arr.map((v) => bindParam(v));

    const NO_VALUE_OPS = new Set(['is_empty', 'not_empty', 'is_true', 'is_false', 'found_and_valid', 'last_count_failed', 'has_subdomain', 'no_subdomain']);

    const buildInstantlyStatusMatch = (rawStatusValue) => {
        const labelToken = normalizeInstantlyStatusFilterToken(rawStatusValue);
        const labelRef = bindParam(labelToken);
        const parts = [
            `${labelRef} = ANY(COALESCE(cs.active_interest_status_labels, '{}'::text[]))`,
            `${labelRef} = ANY(COALESCE(cs.active_lead_status_labels, '{}'::text[]))`
        ];
        if (isWarmFollowUpFilterValue(labelToken) && warmFollowUpInterestValue !== null) {
            const valueRef = bindParam(warmFollowUpInterestValue);
            parts.push(`${valueRef} = ANY(COALESCE(cs.active_interest_status_values, '{}'::int[]))`);
        }
        return `(${parts.join(' OR ')})`;
    };

    for (const rawFilter of rawFilters) {
        flushJoins();
        joinForClausesJustPushed = String(rawFilter?.joinOp || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';
        if (!rawFilter || typeof rawFilter !== 'object' || Array.isArray(rawFilter)) continue;

        const fieldKey = normalizeOptionalText(rawFilter.field)?.toLowerCase() || '';
        const operatorKey = normalizeOptionalText(rawFilter.op)?.toLowerCase() || '';
        if (!fieldKey || !operatorKey) continue;

        const fieldDef = LEAD_FILTER_FIELD_MAP.get(fieldKey);
        if (!fieldDef) continue;
        if (!fieldDef.operators.some((op) => op.key === operatorKey)) continue;

        if (fieldKey === LEAD_ACTIVITY_FIELD_KEY) {
            const activitySql = buildLeadActivityFilterSql(operatorKey, rawFilter.value, bindParam);
            if (activitySql) clauses.push(activitySql);
            continue;
        }

        const normalizedValue = normalizeLeadFilterValue(fieldKey, operatorKey, rawFilter.value);
        if (!NO_VALUE_OPS.has(operatorKey) && normalizedValue === null) continue;

        // ── import_batch (contacts.import_batch_id) ────────────────────────
        if (fieldKey === 'import_batch') {
            if (operatorKey === 'is_empty') {
                clauses.push(`c.import_batch_id IS NULL`);
                continue;
            }
            if (operatorKey === 'not_empty') {
                clauses.push(`c.import_batch_id IS NOT NULL`);
                continue;
            }
            const rawIds = operatorKey === 'in' || operatorKey === 'not_in'
                ? (Array.isArray(normalizedValue) ? normalizedValue : [])
                : [String(normalizedValue)];
            const ids = rawIds
                .map((value) => String(value).trim())
                .filter((value) => /^\d+$/.test(value));
            if (!ids.length) continue;

            if (operatorKey === 'eq') {
                const ref = bindParam(ids[0]);
                clauses.push(`c.import_batch_id = ${ref}::bigint`);
            } else if (operatorKey === 'neq') {
                const ref = bindParam(ids[0]);
                clauses.push(`(c.import_batch_id IS NULL OR c.import_batch_id <> ${ref}::bigint)`);
            } else if (operatorKey === 'in') {
                const refs = bindArray(ids);
                clauses.push(`c.import_batch_id = ANY(ARRAY[${refs.join(', ')}]::bigint[])`);
            } else if (operatorKey === 'not_in') {
                const refs = bindArray(ids);
                clauses.push(`(c.import_batch_id IS NULL OR c.import_batch_id <> ALL(ARRAY[${refs.join(', ')}]::bigint[]))`);
            }
            continue;
        }

        // ── list (lead_list_members, scoped to this tenant) ────────────────
        if (fieldKey === 'list') {
            const listExists = (condition) => `EXISTS (
                SELECT 1 FROM lead_list_members llm
                JOIN lead_lists ll ON ll.id = llm.list_id
                    AND ll.agency_id = $1
                    AND ll.client_id = $2
                WHERE llm.contact_id = c.id${condition ? ` AND ${condition}` : ''}
            )`;
            if (operatorKey === 'is_empty') {
                clauses.push(`NOT ${listExists('')}`);
                continue;
            }
            if (operatorKey === 'not_empty') {
                clauses.push(listExists(''));
                continue;
            }
            const rawIds = operatorKey === 'in' || operatorKey === 'not_in'
                ? (Array.isArray(normalizedValue) ? normalizedValue : [])
                : [String(normalizedValue)];
            const ids = rawIds
                .map((value) => String(value).trim())
                .filter((value) => /^\d+$/.test(value));
            if (!ids.length) continue;

            if (operatorKey === 'eq') {
                const ref = bindParam(ids[0]);
                clauses.push(listExists(`llm.list_id = ${ref}::bigint`));
            } else if (operatorKey === 'neq') {
                const ref = bindParam(ids[0]);
                clauses.push(`NOT ${listExists(`llm.list_id = ${ref}::bigint`)}`);
            } else if (operatorKey === 'in') {
                const refs = bindArray(ids);
                clauses.push(listExists(`llm.list_id = ANY(ARRAY[${refs.join(', ')}]::bigint[])`));
            } else if (operatorKey === 'not_in') {
                const refs = bindArray(ids);
                clauses.push(`NOT ${listExists(`llm.list_id = ANY(ARRAY[${refs.join(', ')}]::bigint[])`)}`);
            }
            continue;
        }

        // ── full_name ──────────────────────────────────────────────────────
        if (fieldKey === 'full_name') {
            if (operatorKey === 'contains') {
                // Expression intentionally matches idx_contacts_full_name_trgm (LOWER(full_name))
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.full_name IS NOT NULL AND LOWER(c.full_name) LIKE ${ref}`);
            } else if (operatorKey === 'not_contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`(c.full_name IS NULL OR LOWER(c.full_name) NOT LIKE ${ref})`);
            } else if (operatorKey === 'eq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`LOWER(COALESCE(c.full_name, '')) = ${ref}`);
            } else if (operatorKey === 'neq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`LOWER(COALESCE(c.full_name, '')) <> ${ref}`);
            } else if (operatorKey === 'starts_with') {
                const ref = bindParam(`${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.full_name IS NOT NULL AND LOWER(c.full_name) LIKE ${ref}`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(c.full_name IS NULL OR BTRIM(c.full_name) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(c.full_name IS NOT NULL AND BTRIM(c.full_name) <> '')`);
            } else if (operatorKey === 'found_and_valid') {
                clauses.push(`(c.full_name IS NOT NULL AND BTRIM(c.full_name) <> '' AND LOWER(BTRIM(c.full_name)) <> 'not found')`);
            }
            continue;
        }

        // ── founder_find_state ─────────────────────────────────────────────
        if (fieldKey === 'founder_find_state') {
            const rawStates = operatorKey === 'in' || operatorKey === 'not_in'
                ? (Array.isArray(normalizedValue) ? normalizedValue : [])
                : [String(normalizedValue)];
            const states = rawStates
                .map((value) => String(value).toLowerCase())
                .filter((value) => ['found', 'not_found', 'not_run'].includes(value));
            if (!states.length) continue;

            const stateClauses = states
                .map((state) => sqlFounderFindStateClause(state))
                .filter(Boolean);
            if (!stateClauses.length) continue;

            if (operatorKey === 'eq') {
                clauses.push(stateClauses[0]);
            } else if (operatorKey === 'neq') {
                clauses.push(`NOT (${stateClauses[0]})`);
            } else if (operatorKey === 'in') {
                clauses.push(`(${stateClauses.join(' OR ')})`);
            } else if (operatorKey === 'not_in') {
                clauses.push(`NOT (${stateClauses.join(' OR ')})`);
            }
            continue;
        }

        // ── email ──────────────────────────────────────────────────────────
        if (fieldKey === 'email') {
            if (operatorKey === 'contains') {
                // Matches idx_contacts_email_trgm (LOWER(email))
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.email IS NOT NULL AND LOWER(c.email) LIKE ${ref}`);
            } else if (operatorKey === 'not_contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`(c.email IS NULL OR LOWER(c.email) NOT LIKE ${ref})`);
            } else if (operatorKey === 'eq') {
                // Matches idx_contacts_client_email_lower (client_id, LOWER(email))
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`c.email IS NOT NULL AND LOWER(c.email) = ${ref}`);
            } else if (operatorKey === 'neq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`(c.email IS NULL OR LOWER(c.email) <> ${ref})`);
            } else if (operatorKey === 'starts_with') {
                const ref = bindParam(`${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.email IS NOT NULL AND LOWER(c.email) LIKE ${ref}`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(c.email IS NULL OR BTRIM(c.email) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(c.email IS NOT NULL AND BTRIM(c.email) <> '')`);
            }
            continue;
        }

        // ── phone (contacts.phone from Enrow Phone Finder) ─────────────────
        if (fieldKey === 'phone') {
            if (operatorKey === 'contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.phone IS NOT NULL AND LOWER(c.phone) LIKE ${ref}`);
            } else if (operatorKey === 'not_contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`(c.phone IS NULL OR LOWER(c.phone) NOT LIKE ${ref})`);
            } else if (operatorKey === 'eq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`c.phone IS NOT NULL AND LOWER(c.phone) = ${ref}`);
            } else if (operatorKey === 'neq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`(c.phone IS NULL OR LOWER(c.phone) <> ${ref})`);
            } else if (operatorKey === 'starts_with') {
                const ref = bindParam(`${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.phone IS NOT NULL AND LOWER(c.phone) LIKE ${ref}`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(c.phone IS NULL OR BTRIM(c.phone) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(c.phone IS NOT NULL AND BTRIM(c.phone) <> '')`);
            }
            continue;
        }

        // ── email_status ───────────────────────────────────────────────────
        if (fieldKey === 'email_status') {
            if (operatorKey === 'eq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`LOWER(COALESCE(c.email_status, '')) = ${ref}`);
            } else if (operatorKey === 'neq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`LOWER(COALESCE(c.email_status, '')) <> ${ref}`);
            } else if (operatorKey === 'in') {
                const refs = bindArray(normalizedValue.map((v) => v.toLowerCase()));
                clauses.push(`LOWER(COALESCE(c.email_status, '')) = ANY(ARRAY[${refs.join(', ')}]::text[])`);
            } else if (operatorKey === 'not_in') {
                const refs = bindArray(normalizedValue.map((v) => v.toLowerCase()));
                clauses.push(`LOWER(COALESCE(c.email_status, '')) <> ALL(ARRAY[${refs.join(', ')}]::text[])`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(c.email_status IS NULL OR BTRIM(c.email_status) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(c.email_status IS NOT NULL AND BTRIM(c.email_status) <> '')`);
            }
            continue;
        }

        // ── email_find_state ───────────────────────────────────────────────
        if (fieldKey === 'email_find_state') {
            const rawStates = operatorKey === 'in' || operatorKey === 'not_in'
                ? (Array.isArray(normalizedValue) ? normalizedValue : [])
                : [String(normalizedValue)];
            const states = rawStates
                .map((value) => String(value).toLowerCase())
                .filter((value) => ['found', 'not_found', 'not_run'].includes(value));
            if (!states.length) continue;

            const stateClauses = states
                .map((state) => sqlEmailFindStateClause(state))
                .filter(Boolean);
            if (!stateClauses.length) continue;

            if (operatorKey === 'eq') {
                clauses.push(stateClauses[0]);
            } else if (operatorKey === 'neq') {
                clauses.push(`NOT (${stateClauses[0]})`);
            } else if (operatorKey === 'in') {
                clauses.push(`(${stateClauses.join(' OR ')})`);
            } else if (operatorKey === 'not_in') {
                clauses.push(`NOT (${stateClauses.join(' OR ')})`);
            }
            continue;
        }

        // ── domain ─────────────────────────────────────────────────────────
        if (fieldKey === 'domain') {
            if (operatorKey === 'contains') {
                // Matches idx_companies_domain_normalized_trgm
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`co.domain_normalized IS NOT NULL AND co.domain_normalized LIKE ${ref}`);
            } else if (operatorKey === 'not_contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`(co.domain_normalized IS NULL OR co.domain_normalized NOT LIKE ${ref})`);
            } else if (operatorKey === 'eq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`co.domain_normalized = ${ref}`);
            } else if (operatorKey === 'neq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`co.domain_normalized <> ${ref}`);
            } else if (operatorKey === 'starts_with') {
                const ref = bindParam(`${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`co.domain_normalized IS NOT NULL AND co.domain_normalized LIKE ${ref}`);
            } else if (operatorKey === 'ends_with') {
                // TLD / suffix filters (".co.uk", "shopify.com"); leading-wildcard LIKE
                // is served by the trigram index like `contains`.
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}`);
                clauses.push(`co.domain_normalized IS NOT NULL AND co.domain_normalized LIKE ${ref}`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(co.domain_normalized IS NULL OR BTRIM(co.domain_normalized) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(co.domain_normalized IS NOT NULL AND BTRIM(co.domain_normalized) <> '')`);
            } else if (operatorKey === 'has_subdomain') {
                clauses.push(`(co.domain_normalized IS NOT NULL AND ${DOMAIN_HAS_SUBDOMAIN_SQL})`);
            } else if (operatorKey === 'no_subdomain') {
                clauses.push(`(co.domain_normalized IS NOT NULL AND BTRIM(co.domain_normalized) <> '' AND NOT ${DOMAIN_HAS_SUBDOMAIN_SQL})`);
            }
            continue;
        }

        // ── domain_length ──────────────────────────────────────────────────
        if (fieldKey === 'domain_length') {
            const SQL_OPS = { eq: '=', lt: '<', lte: '<=', gt: '>', gte: '>=' };
            const ref = bindParam(Math.trunc(Number(normalizedValue)));
            clauses.push(`co.domain_normalized IS NOT NULL AND CHAR_LENGTH(co.domain_normalized) ${SQL_OPS[operatorKey]} ${ref}`);
            continue;
        }

        // ── role_type ──────────────────────────────────────────────────────
        if (fieldKey === 'role_type') {
            if (operatorKey === 'contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.role_type IS NOT NULL AND LOWER(c.role_type) LIKE ${ref}`);
            } else if (operatorKey === 'not_contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`(c.role_type IS NULL OR LOWER(c.role_type) NOT LIKE ${ref})`);
            } else if (operatorKey === 'eq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`LOWER(COALESCE(c.role_type, '')) = ${ref}`);
            } else if (operatorKey === 'neq') {
                const ref = bindParam(String(normalizedValue).toLowerCase());
                clauses.push(`LOWER(COALESCE(c.role_type, '')) <> ${ref}`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(c.role_type IS NULL OR BTRIM(c.role_type) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(c.role_type IS NOT NULL AND BTRIM(c.role_type) <> '')`);
            }
            continue;
        }

        // ── job_id ─────────────────────────────────────────────────────────
        // Ads-only Meta ad runs never stamp contacts.job_id. The count lives
        // on the domain, so equals / contains / not-equals also match existing
        // leads whose domains this run counted or reused. See sqlLeadIdsMatchingJob.
        if (fieldKey === 'job_id') {
            if (operatorKey === 'contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(sqlLeadIdsMatchingJob(
                    `LOWER(COALESCE(c_job.job_id, '')) LIKE ${ref}`,
                    `LOWER(j_meta.id) LIKE ${ref}`
                ));
            } else if (operatorKey === 'eq') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(sqlLeadIdsMatchingJob(
                    `COALESCE(c_job.job_id, '') = ${ref}`,
                    `j_meta.id = ${ref}`
                ));
            } else if (operatorKey === 'neq') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`NOT (${sqlLeadIdsMatchingJob(
                    `COALESCE(c_job.job_id, '') = ${ref}`,
                    `j_meta.id = ${ref}`
                )})`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(c.job_id IS NULL OR BTRIM(c.job_id) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(c.job_id IS NOT NULL AND BTRIM(c.job_id) <> '')`);
            }
            continue;
        }

        // ── first_line ─────────────────────────────────────────────────────
        if (fieldKey === 'first_line') {
            if (operatorKey === 'contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`c.personalization_first_line IS NOT NULL AND LOWER(c.personalization_first_line) LIKE ${ref}`);
            } else if (operatorKey === 'not_contains') {
                const ref = bindParam(`%${String(normalizedValue).toLowerCase()}%`);
                clauses.push(`(c.personalization_first_line IS NULL OR LOWER(c.personalization_first_line) NOT LIKE ${ref})`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`(c.personalization_first_line IS NULL OR BTRIM(c.personalization_first_line) = '')`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`(c.personalization_first_line IS NOT NULL AND BTRIM(c.personalization_first_line) <> '')`);
            }
            continue;
        }

        // ── created_at ─────────────────────────────────────────────────────
        if (fieldKey === 'created_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`c.created_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`c.created_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'between') {
                const refStart = bindParam(normalizedValue[0]);
                const refEnd = bindParam(normalizedValue[1].slice(0, 10));
                clauses.push(`c.created_at >= ${refStart}::timestamptz AND c.created_at < (${refEnd}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'older_than_days') {
                const ref = bindParam(Number(normalizedValue));
                clauses.push(`c.created_at < NOW() - (${ref}::text || ' days')::interval`);
            }
            continue;
        }

        // ── updated_at ─────────────────────────────────────────────────────
        if (fieldKey === 'updated_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`c.updated_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`c.updated_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'between') {
                const refStart = bindParam(normalizedValue[0]);
                const refEnd = bindParam(normalizedValue[1].slice(0, 10));
                clauses.push(`c.updated_at >= ${refStart}::timestamptz AND c.updated_at < (${refEnd}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'older_than_days') {
                const ref = bindParam(Number(normalizedValue));
                clauses.push(`c.updated_at < NOW() - (${ref}::text || ' days')::interval`);
            }
            continue;
        }

        // ── last_contacted_at ──────────────────────────────────────────────
        if (fieldKey === 'last_contacted_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`c.last_contacted_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`c.last_contacted_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'between') {
                const refStart = bindParam(normalizedValue[0]);
                const refEnd = bindParam(normalizedValue[1].slice(0, 10));
                clauses.push(`c.last_contacted_at >= ${refStart}::timestamptz AND c.last_contacted_at < (${refEnd}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'older_than_days') {
                const ref = bindParam(Number(normalizedValue));
                clauses.push(`(c.last_contacted_at IS NULL OR c.last_contacted_at < NOW() - (${ref}::text || ' days')::interval)`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`c.last_contacted_at IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`c.last_contacted_at IS NOT NULL`);
            }
            continue;
        }

        // ── email_find_completed_at ────────────────────────────────────────
        if (fieldKey === 'email_find_completed_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`c.email_find_completed_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`c.email_find_completed_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`c.email_find_completed_at IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`c.email_find_completed_at IS NOT NULL`);
            }
            continue;
        }

        // ── email_verify_completed_at ──────────────────────────────────────
        if (fieldKey === 'email_verify_completed_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`c.email_verify_completed_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`c.email_verify_completed_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`c.email_verify_completed_at IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`c.email_verify_completed_at IS NOT NULL`);
            }
            continue;
        }

        // ── enrow_verify_attempted_at ──────────────────────────────────────
        // Stamped when Enrow's verifier checked the email (any outcome).
        if (fieldKey === 'enrow_verify_attempted_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`c.enrow_verify_attempted_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`c.enrow_verify_attempted_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'between') {
                const refStart = bindParam(normalizedValue[0]);
                const refEnd = bindParam(normalizedValue[1].slice(0, 10));
                clauses.push(`c.enrow_verify_attempted_at >= ${refStart}::timestamptz AND c.enrow_verify_attempted_at < (${refEnd}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'older_than_days') {
                const ref = bindParam(Number(normalizedValue));
                clauses.push(`c.enrow_verify_attempted_at < NOW() - (${ref}::text || ' days')::interval`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`c.enrow_verify_attempted_at IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`c.enrow_verify_attempted_at IS NOT NULL`);
            }
            continue;
        }

        // ── added_to_campaign_at ───────────────────────────────────────────
        if (fieldKey === 'added_to_campaign_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`cs.last_campaign_added_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`cs.last_campaign_added_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'between') {
                const refStart = bindParam(normalizedValue[0]);
                const refEnd = bindParam(normalizedValue[1].slice(0, 10));
                clauses.push(`cs.last_campaign_added_at >= ${refStart}::timestamptz AND cs.last_campaign_added_at < (${refEnd}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`cs.last_campaign_added_at IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`cs.last_campaign_added_at IS NOT NULL`);
            }
            continue;
        }

        // ── last_reply_at ──────────────────────────────────────────────────
        if (fieldKey === 'last_reply_at') {
            if (operatorKey === 'on_or_after') {
                const ref = bindParam(String(normalizedValue));
                clauses.push(`cs.last_reply_at >= ${ref}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                const ref = bindParam(String(normalizedValue).slice(0, 10));
                clauses.push(`cs.last_reply_at < (${ref}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`cs.last_reply_at IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`cs.last_reply_at IS NOT NULL`);
            }
            continue;
        }

        // ── has_replied ────────────────────────────────────────────────────
        if (fieldKey === 'has_replied') {
            if (operatorKey === 'is_true') {
                clauses.push(`cs.has_replied IS TRUE`);
            } else if (operatorKey === 'is_false') {
                clauses.push(`(cs.has_replied IS NULL OR cs.has_replied IS FALSE)`);
            }
            continue;
        }

        // ── instantly_status ───────────────────────────────────────────────
        // Labels are matched as today. Warm Follow Up also matches the client's
        // configured interest_status value — custom Instantly labels often have
        // a numeric status but a missing/stale local label after sync.
        if (fieldKey === 'instantly_status') {
            if (operatorKey === 'eq') {
                clauses.push(buildInstantlyStatusMatch(normalizedValue));
            } else if (operatorKey === 'neq') {
                clauses.push(`NOT ${buildInstantlyStatusMatch(normalizedValue)}`);
            } else if (operatorKey === 'in') {
                clauses.push(`(${normalizedValue.map((value) => buildInstantlyStatusMatch(value)).join(' OR ')})`);
            } else if (operatorKey === 'not_in') {
                clauses.push(`NOT (${normalizedValue.map((value) => buildInstantlyStatusMatch(value)).join(' OR ')})`);
            }
            continue;
        }

        // ── campaign_count_all_time ────────────────────────────────────────
        if (fieldKey === 'campaign_count_all_time') {
            const ref = bindParam(Number(normalizedValue));
            const target = campaignStatsFromCte
                ? 'COALESCE(cs.campaign_count_all_time, 0)'
                : scopedCampaignCountSql(false);
            if (operatorKey === 'eq') clauses.push(`${target} = ${ref}`);
            else if (operatorKey === 'neq') clauses.push(`${target} <> ${ref}`);
            else if (operatorKey === 'gt') clauses.push(`${target} > ${ref}`);
            else if (operatorKey === 'gte') clauses.push(`${target} >= ${ref}`);
            else if (operatorKey === 'lt') clauses.push(`${target} < ${ref}`);
            else if (operatorKey === 'lte') clauses.push(`${target} <= ${ref}`);
            continue;
        }

        // ── campaign_count_active ──────────────────────────────────────────
        if (fieldKey === 'campaign_count_active') {
            const ref = bindParam(Number(normalizedValue));
            const target = campaignStatsFromCte
                ? 'COALESCE(cs.campaign_count_active, 0)'
                : scopedCampaignCountSql(true);
            if (operatorKey === 'eq') clauses.push(`${target} = ${ref}`);
            else if (operatorKey === 'neq') clauses.push(`${target} <> ${ref}`);
            else if (operatorKey === 'gt') clauses.push(`${target} > ${ref}`);
            else if (operatorKey === 'gte') clauses.push(`${target} >= ${ref}`);
            else if (operatorKey === 'lt') clauses.push(`${target} < ${ref}`);
            else if (operatorKey === 'lte') clauses.push(`${target} <= ${ref}`);
            continue;
        }

        // ── boolean insight fields (fi alias = filter_insights CTE) ───────
        // Yes / No read a materialized id set — see buildInsightFlagSetCtes.
        if (INSIGHT_FLAG_FIELDS.has(fieldKey)) {
            if (isInsightFlagSetFilter(fieldKey, operatorKey)) {
                clauses.push(`c.id IN (SELECT contact_id FROM ${insightFlagSetName(fieldKey, operatorKey)})`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`fi.${fieldKey} IS NULL`);
            }
            continue;
        }

        // ── numeric insight fields (fi alias) ──────────────────────────────
        if (fieldKey === 'annual_revenue_min' || fieldKey === 'annual_revenue_max') {
            const col = `fi.${fieldKey}`;
            if (operatorKey === 'gt') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} > ${ref}`); }
            else if (operatorKey === 'gte') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} >= ${ref}`); }
            else if (operatorKey === 'lt') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} < ${ref}`); }
            else if (operatorKey === 'lte') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} <= ${ref}`); }
            else if (operatorKey === 'is_empty') clauses.push(`${col} IS NULL`);
            else if (operatorKey === 'not_empty') clauses.push(`${col} IS NOT NULL`);
            continue;
        }

        // ── Store check: last verdict per domain (domain_qualification) ──
        // Same shape as Meta ads: EXISTS on the (agency_id, domain) primary key.
        // A score comparison only matches domains that were judged.
        if (fieldKey === 'store_check_score') {
            const storeCheckExists = (condition) => `EXISTS (
                SELECT 1 FROM domain_qualification dq
                 WHERE dq.agency_id = co.agency_id
                   AND dq.domain_normalized = co.domain_normalized
                   AND ${condition})`;
            const compare = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[operatorKey];
            // ::real so "at least 0.9" includes a stored single-precision 0.9.
            if (compare) clauses.push(storeCheckExists(`dq.probability ${compare} ${bindParam(Number(normalizedValue))}::real`));
            else if (operatorKey === 'is_empty') clauses.push(`NOT ${storeCheckExists('dq.probability IS NOT NULL')}`);
            else if (operatorKey === 'not_empty') clauses.push(storeCheckExists('dq.probability IS NOT NULL'));
            continue;
        }

        // ── Meta ads: last successful count per domain (domain_meta_ads) ──
        // EXISTS on the (agency_id, domain) primary key, so filtered counts
        // never join the table row by row. "Less than N" only matches domains
        // that were counted; never-counted domains are "Never Counted".
        if (fieldKey === 'meta_active_ads') {
            const metaAdsExists = (condition) => `EXISTS (
                SELECT 1 FROM domain_meta_ads dma
                 WHERE dma.agency_id = co.agency_id
                   AND dma.domain_normalized = co.domain_normalized
                   AND ${condition})`;
            if (operatorKey === 'eq') clauses.push(metaAdsExists(`dma.active_ads = ${bindParam(Number(normalizedValue))}`));
            else if (operatorKey === 'gt') clauses.push(metaAdsExists(`dma.active_ads > ${bindParam(Number(normalizedValue))}`));
            else if (operatorKey === 'gte') clauses.push(metaAdsExists(`dma.active_ads >= ${bindParam(Number(normalizedValue))}`));
            else if (operatorKey === 'lt') clauses.push(metaAdsExists(`dma.active_ads < ${bindParam(Number(normalizedValue))}`));
            else if (operatorKey === 'lte') clauses.push(metaAdsExists(`dma.active_ads <= ${bindParam(Number(normalizedValue))}`));
            else if (operatorKey === 'is_empty') clauses.push(`NOT ${metaAdsExists('dma.active_ads IS NOT NULL')}`);
            else if (operatorKey === 'not_empty') clauses.push(metaAdsExists('dma.active_ads IS NOT NULL'));
            // The most recent attempt failed (any older good count is kept).
            else if (operatorKey === 'last_count_failed') clauses.push(metaAdsExists('dma.error IS NOT NULL'));
            continue;
        }

        // ── Store Leads fields (co alias = scoped_companies) ──────────────
        if (fieldKey === 'est_monthly_sales_usd') {
            const col = 'co.est_monthly_sales_usd';
            if (operatorKey === 'gt') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} > ${ref}`); }
            else if (operatorKey === 'gte') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} >= ${ref}`); }
            else if (operatorKey === 'lt') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} < ${ref}`); }
            else if (operatorKey === 'lte') { const ref = bindParam(Number(normalizedValue)); clauses.push(`${col} <= ${ref}`); }
            else if (operatorKey === 'is_empty') clauses.push(`${col} IS NULL`);
            else if (operatorKey === 'not_empty') clauses.push(`${col} IS NOT NULL`);
            continue;
        }

        if (fieldKey === 'country_code' || fieldKey === 'store_state') {
            const col = `co.${fieldKey}`;
            const normalize = (value) => (fieldKey === 'country_code' ? String(value).toUpperCase() : String(value));
            if (operatorKey === 'eq') {
                clauses.push(`${col} = ${bindParam(normalize(normalizedValue))}`);
            } else if (operatorKey === 'neq') {
                clauses.push(`${col} IS DISTINCT FROM ${bindParam(normalize(normalizedValue))}`);
            } else if (operatorKey === 'in' && Array.isArray(normalizedValue)) {
                clauses.push(`${col} = ANY(${bindParam(normalizedValue.map(normalize))}::text[])`);
            } else if (operatorKey === 'not_in' && Array.isArray(normalizedValue)) {
                clauses.push(`(${col} IS NULL OR NOT (${col} = ANY(${bindParam(normalizedValue.map(normalize))}::text[])))`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`${col} IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`${col} IS NOT NULL`);
            }
            continue;
        }

        if (fieldKey === 'store_platform') {
            const value = String(normalizedValue ?? '').toLowerCase();
            if (operatorKey === 'eq') clauses.push(`co.store_platform = ${bindParam(value)}`);
            else if (operatorKey === 'neq') clauses.push(`co.store_platform IS DISTINCT FROM ${bindParam(value)}`);
            else if (operatorKey === 'contains') clauses.push(`co.store_platform LIKE ${bindParam(`%${value}%`)}`);
            else if (operatorKey === 'is_empty') clauses.push(`co.store_platform IS NULL`);
            else if (operatorKey === 'not_empty') clauses.push(`co.store_platform IS NOT NULL`);
            continue;
        }

        if (fieldKey === 'store_technology') {
            const ref = bindParam(`%${String(normalizedValue)}%`);
            // One ILIKE over the joined names (chr(31) separator, never typed),
            // not EXISTS(unnest …): the per-row subplan made Postgres pick a
            // bitmap plan with lossy random reads — 45s vs 4.7s on ESSENCE
            // Retention's 1.1M companies for "Facebook Pixel" (2026-11-18).
            const usesTech = `(array_to_string(
                COALESCE(co.store_technologies, '{}'::text[]) || COALESCE(co.store_apps, '{}'::text[]),
                chr(31)
            ) ILIKE ${ref})`;
            if (operatorKey === 'contains') clauses.push(usesTech);
            else if (operatorKey === 'not_contains') clauses.push(`NOT ${usesTech}`);
            continue;
        }

        if (fieldKey === 'storeleads_synced_at') {
            if (operatorKey === 'on_or_after') {
                clauses.push(`co.storeleads_synced_at >= ${bindParam(String(normalizedValue))}::timestamptz`);
            } else if (operatorKey === 'on_or_before') {
                clauses.push(`co.storeleads_synced_at < (${bindParam(String(normalizedValue).slice(0, 10))}::date + INTERVAL '1 day')`);
            } else if (operatorKey === 'is_empty') {
                clauses.push(`co.storeleads_synced_at IS NULL`);
            } else if (operatorKey === 'not_empty') {
                clauses.push(`co.storeleads_synced_at IS NOT NULL`);
            }
            continue;
        }

        // ── shopping_audit_state (ad_observations via job_id + domain) ─────
        if (fieldKey === 'shopping_audit_state') {
            const rawStates = operatorKey === 'in' || operatorKey === 'not_in'
                ? (Array.isArray(normalizedValue) ? normalizedValue : [])
                : [String(normalizedValue)];
            const states = rawStates
                .map((value) => String(value).toLowerCase())
                .filter((value) => ['ad_matched', 'not_matched', 'not_run'].includes(value));
            if (!states.length) continue;

            const stateClauses = states
                .map((state) => sqlShoppingAuditStateClause(state))
                .filter(Boolean);
            if (!stateClauses.length) continue;

            if (operatorKey === 'eq') {
                clauses.push(stateClauses[0]);
            } else if (operatorKey === 'neq') {
                clauses.push(`NOT (${stateClauses[0]})`);
            } else if (operatorKey === 'in') {
                clauses.push(`(${stateClauses.join(' OR ')})`);
            } else if (operatorKey === 'not_in') {
                clauses.push(`NOT (${stateClauses.join(' OR ')})`);
            }
            continue;
        }

        // ── shopping_audit_signal (signal_emissions.signal_type) ───────────
        if (fieldKey === 'shopping_audit_signal') {
            const signalExists = (condition) => `EXISTS (
                SELECT 1 FROM signal_emissions se
                WHERE se.job_id = c.job_id AND se.domain_normalized = co.domain_normalized${condition ? ` AND ${condition}` : ''}
            )`;
            if (operatorKey === 'is_empty') {
                clauses.push(`NOT ${signalExists('')}`);
                continue;
            }
            if (operatorKey === 'not_empty') {
                clauses.push(signalExists(''));
                continue;
            }
            const rawTypes = operatorKey === 'in' || operatorKey === 'not_in'
                ? (Array.isArray(normalizedValue) ? normalizedValue : [])
                : [String(normalizedValue)];
            const types = rawTypes
                .map((value) => String(value).toLowerCase())
                .filter((value) => SHOPPING_AUDIT_SIGNAL_VALUES.includes(value));
            if (!types.length) continue;

            if (operatorKey === 'eq') {
                const ref = bindParam(types[0]);
                clauses.push(signalExists(`se.signal_type = ${ref}`));
            } else if (operatorKey === 'neq') {
                const ref = bindParam(types[0]);
                clauses.push(`NOT ${signalExists(`se.signal_type = ${ref}`)}`);
            } else if (operatorKey === 'in') {
                const refs = bindArray(types);
                clauses.push(signalExists(`se.signal_type = ANY(ARRAY[${refs.join(', ')}]::text[])`));
            } else if (operatorKey === 'not_in') {
                const refs = bindArray(types);
                clauses.push(`NOT ${signalExists(`se.signal_type = ANY(ARRAY[${refs.join(', ')}]::text[])`)}`);
            }
            continue;
        }
    }

    flushJoins();
    return { clauses, joinAfter };
}

/**
 * GET /leads
 *
 * Fetch contacts (leads) for the authenticated agency with optional filtering.
 *
 * Query parameters:
 *   - clientId: Client slug to resolve to numeric SQL client_id (required)
 *   - emailStatus: Filter by single email_status (valid, valid-risky, invalid, etc.)
 *   - emailStatusMulti: Filter by multiple email statuses (comma-separated, e.g., "valid,valid-risky")
 *   - roleType: Filter by role type (founder, dm, etc.)
 *   - search: Search term for domain, email, or founder name (general search)
 *   - fullName: Specific full name search (contains, for segments)
 *   - founderFilter: Filter founder existence (exists, not_found)
 *   - emailFilter: Filter email existence (exists, not_found)
 *   - instantlyStatus: Filter by active Instantly campaign status/interest status label
 *   - filters: JSON array of dynamic filter clauses
 *   - jobId: Filter by exact job_id
 *   - createdAfter: Filter leads created after date (ISO 8601 format)
 *   - createdBefore: Filter leads created before date (ISO 8601 format)
 *   - limit: Max results (default 200, max 5000)
 *   - offset: Pagination offset (default 0)
 *   - fields: Comma-separated CSV export field keys; only their columns are loaded and returned
 *
 * Authorization: Bearer <idToken> (required)
 */
router.get('/leads', verifyFirebaseToken, async (req, res) => {
    // Cancels the slow (filtered / count) queries when the browser cancels the request.
    const signal = requestAbortSignal(req, res);
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const {
            clientId: clientSlug,
            includeLatestEvent,
            includeTotal,
            countOnly,
            view,
            limit = 200,
            offset = 0
        } = req.query;

        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId parameter is required' });
        }

        // Resolve client slug to numeric SQL ID
        let clientId;
        try {
            clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        } catch (error) {
            console.error('Failed to resolve client ID:', error);
            return res.status(500).json({ error: 'Failed to resolve client ID' });
        }

        const parsedLimit = Math.min(parseInt(limit, 10) || 200, 5000);
        const parsedOffset = parseInt(offset, 10) || 0;
        const isTableView = isLeadListTableView(view);
        const exportProjection = isTableView ? null : buildLeadExportProjection(req.query.fields);
        const shouldIncludeLatestEvent = exportProjection
            ? exportProjection.needsLatestEvent
            : !isTableView && (includeLatestEvent === 'true' || includeLatestEvent === '1');
        const shouldIncludeTotal = includeTotal === 'true' || includeTotal === '1';
        const isCountOnly = countOnly === 'true' || countOnly === '1';

        const filterContext = await buildLeadListFilterContext(agencyId, clientId, req.query);
        if (filterContext.emptyResult) {
            return res.json({
                leads: [],
                total: 0,
                limit: parsedLimit,
                offset: parsedOffset,
                hasMore: false
            });
        }

        const {
            whereClause,
            filterParams,
            baseWithClause,
            pageWithClause,
            requiresFilterCampaignStats,
            requiresFilterInsights,
            hasAnyLeadFilters,
            hasDynamicFilters,
            driveFromMatchingCompanies
        } = filterContext;

        let paramIndex = filterParams.length + 1;
        const params = [...filterParams];
        // contacts.company_id is NOT NULL with an FK, so the company join only
        // matters when a filter or search reads co.*. Without one, skip it: the
        // count then matches the table view (which joins plain companies) and the
        // unfiltered count, and on a 1.24M-lead client it drops a second
        // full-client pass (hash join over every company) from each Run Query.
        const countNeedsCompanies = /\bco\./.test(whereClause);
        const countFromSql = driveFromMatchingCompanies
            ? `matching_companies mc
            JOIN contacts c ON c.company_id = mc.id
                AND c.agency_id = $1
                AND c.client_id = $2`
            : 'contacts c';
        const countQuery = `
            ${baseWithClause}
            SELECT COUNT(*) as count
            FROM ${countFromSql}
            ${countNeedsCompanies ? 'JOIN scoped_companies co ON c.company_id = co.id' : ''}
            ${requiresFilterCampaignStats ? 'LEFT JOIN filter_campaign_stats cs ON cs.contact_id = c.id' : ''}
            ${requiresFilterInsights ? 'LEFT JOIN filter_insights fi ON fi.contact_id = c.id' : ''}
            WHERE ${whereClause}
        `;

        if (isCountOnly && !hasAnyLeadFilters) {
            const simpleCountResult = await pool.query(
                `SELECT COUNT(*) as count
                 FROM contacts c
                 WHERE c.agency_id = $1
                 AND c.client_id = $2`,
                [agencyId, clientId]
            );
            const total = parseInt(simpleCountResult.rows[0]?.count || 0, 10);
            return res.json({
                leads: [],
                total,
                limit: parsedLimit,
                offset: parsedOffset,
                hasMore: false
            });
        }

        if (isCountOnly) {
            const countResult = await queryWithStatementTimeout(countQuery, filterParams, undefined, { signal });
            const total = parseInt(countResult.rows[0]?.count || 0, 10);
            return res.json({
                leads: [],
                total,
                limit: parsedLimit,
                offset: parsedOffset,
                hasMore: false
            });
        }

        const pagedContactColumns = exportProjection
            ? `
                    ${exportProjection.pagedColumns.join(`,
                    `)}
                    ${requiresFilterCampaignStats ? ', cs.last_campaign_added_at' : ''}`
            : isTableView
            ? `
                    c.id,
                    c.full_name,
                    c.email,
                    c.email_status,
                    c.email_find_completed_at,
                    c.email_verify_completed_at,
                    c.founder_find_completed_at,
                    c.created_at,
                    co.domain_normalized
                    ${requiresFilterCampaignStats ? ', cs.last_campaign_added_at' : ''}`
            : `
                    c.id,
                    c.agency_id,
                    c.company_id,
                    c.role_type,
                    c.full_name,
                    c.email,
                    c.email_status,
                    c.email_find_completed_at,
                    c.email_verify_completed_at,
                    c.founder_find_completed_at,
                    c.last_contacted_at,
                    c.confidence,
                    c.personalization_first_line,
                    c.job_id,
                    c.created_at,
                    c.updated_at,
                    co.domain_normalized,
                    co.est_monthly_sales_usd,
                    co.country_code,
                    co.store_platform,
                    co.store_state,
                    co.store_apps,
                    co.store_technologies,
                    co.storeleads_synced_at
                    ${requiresFilterCampaignStats ? `,
                    cs.campaign_count_all_time,
                    cs.campaign_count_active,
                    cs.last_campaign_added_at` : ''}`;

        const leadOrderBy = `${requiresFilterCampaignStats ? 'cs.last_campaign_added_at DESC NULLS LAST, ' : ''}c.created_at DESC, c.id DESC`;
        /*
         * Decide the page on contact ids, then load company columns for those
         * ids only. The export list reads store_apps / store_technologies, and
         * joining that heap before LIMIT walked every candidate the activity
         * filters rejected (ESSENCE Retention is ~1.3M companies) until the
         * statement timed out. A company predicate still joins `co` for the
         * filter; otherwise the tenant check is a correlated PK probe so the
         * companies table cannot become the driving scan.
         */
        const companyScopeSql = countNeedsCompanies || driveFromMatchingCompanies
            ? ''
            : `AND EXISTS (
                    SELECT 1
                    FROM companies co_scope
                    WHERE co_scope.id = c.company_id
                      AND co_scope.agency_id = $1
                      AND co_scope.client_id = $2
                    LIMIT 1
                )`;
        const pagedWithClause = `
            ${pageWithClause},
            paged_ids AS MATERIALIZED (
                SELECT c.id
                FROM ${driveFromMatchingCompanies
                    ? `matching_companies mc
                JOIN contacts c ON c.company_id = mc.id
                    AND c.agency_id = $1
                    AND c.client_id = $2`
                    : 'contacts c'}
                ${countNeedsCompanies ? `JOIN companies co
                  ON co.id = c.company_id
                 AND co.agency_id = $1
                 AND co.client_id = $2` : ''}
                ${requiresFilterCampaignStats ? 'LEFT JOIN filter_campaign_stats cs ON cs.contact_id = c.id' : ''}
                ${requiresFilterInsights ? 'LEFT JOIN filter_insights fi ON fi.contact_id = c.id' : ''}
                WHERE ${whereClause}
                ${companyScopeSql}
                ORDER BY ${leadOrderBy}
                LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
            ),
            paged_contacts AS (
                SELECT
                    ${pagedContactColumns}
                FROM paged_ids ids
                JOIN contacts c ON c.id = ids.id
                ${exportProjection && !exportProjection.needsCompany ? '' : 'JOIN companies co ON co.id = c.company_id'}
                ${requiresFilterCampaignStats ? 'LEFT JOIN filter_campaign_stats cs ON cs.contact_id = c.id' : ''}
            )
        `;

        /*
         * Per-contact campaign stats via LATERAL instead of a GROUP BY CTE joined
         * on contact_id. The join form left the planner free to nested-loop the
         * whole aggregate per paged contact when it misestimated the page at 1 row
         * (5.5M rows removed by join filter, 41.7 s on the vulcan-digital export).
         * The lateral pins that decision: one indexed probe per paged contact,
         * bounded by the page size. HAVING keeps old LEFT JOIN semantics —
         * contacts with no campaign memberships get NULL stats, not zeroes.
         * Table view skips counts and campaign telemetry the grid never renders.
         */
        const pagedCampaignStatsLateralJoin = isTableView
            ? `
            LEFT JOIN LATERAL (
                SELECT
                    json_agg(
                        json_build_object(
                            'campaignId', ic.instantly_campaign_id,
                            'campaignName', ic.name,
                            'leadStatus', cic.lead_status_label,
                            'interestStatus', cic.interest_status_label
                        )
                        ORDER BY COALESCE(cic.last_synced_at, cic.added_at) DESC NULLS LAST, cic.added_at DESC NULLS LAST
                    ) AS campaigns_data
                FROM contact_instantly_campaigns cic
                JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
                WHERE cic.contact_id = pc.id
                  AND cic.active = TRUE
            ) pcs ON TRUE`
            : `
            LEFT JOIN LATERAL (
                SELECT
                    COUNT(*)::int AS campaign_count_all_time,
                    COUNT(*) FILTER (WHERE cic.active = TRUE)::int AS campaign_count_active,
                    MAX(cic.added_at) AS last_campaign_added_at,
                    json_agg(
                        json_build_object(
                            'campaignId', sc_scope.instantly_campaign_id,
                            'campaignName', sc_scope.name,
                            'addedAt', cic.added_at,
                            'active', cic.active,
                            'lastReplyAt', cic.timestamp_last_reply,
                            'lastReplyCategory', cic.last_reply_category,
                            'leadStatus', cic.lead_status_label,
                            'interestStatus', cic.interest_status_label,
                            'lastSyncedAt', cic.last_synced_at,
                            'lastBounceAt', cic.last_bounce_at,
                            'timestampLastInterestChange', cic.timestamp_last_interest_change
                        )
                        ORDER BY COALESCE(cic.last_synced_at, cic.added_at) DESC NULLS LAST, cic.added_at DESC NULLS LAST
                    ) FILTER (WHERE cic.active = TRUE) AS campaigns_data
                FROM contact_instantly_campaigns cic
                JOIN scoped_campaigns sc_scope ON sc_scope.id = cic.campaign_id
                WHERE cic.contact_id = pc.id
                HAVING COUNT(*) > 0
            ) pcs ON TRUE`;

        const pagedListsLateralJoin = `
            LEFT JOIN LATERAL (
                SELECT COALESCE(
                    json_agg(
                        json_build_object('id', ll.id, 'name', ll.name)
                        ORDER BY lower(ll.name), ll.id
                    ),
                    '[]'::json
                ) AS lists
                FROM lead_list_members llm
                JOIN lead_lists ll ON ll.id = llm.list_id
                WHERE llm.contact_id = pc.id
            ) pll ON TRUE`;

        const latestEventSelect = shouldIncludeLatestEvent
            ? `
                le.event_type AS latest_event_type,
                le.reply_category AS latest_event_reply_category,
                le.message_text AS latest_event_message_text,
                le.reply_text_snippet AS latest_event_reply_text_snippet,
                le.event_timestamp AS latest_event_timestamp,
                le.email_account AS latest_event_email_account,
            `
            : '';

        const latestEventJoin = shouldIncludeLatestEvent
            ? `
            LEFT JOIN LATERAL (
                SELECT
                    cie.event_type,
                    cie.reply_category,
                    cie.message_text,
                    cie.reply_text_snippet,
                    cie.event_timestamp,
                    cie.email_account
                FROM contact_instantly_events cie
                WHERE cie.contact_id = pc.id
                ORDER BY cie.event_timestamp DESC NULLS LAST, cie.created_at DESC NULLS LAST, cie.id DESC
                LIMIT 1
            ) le ON TRUE`
            : '';

        const metaAdsJoin = `
            LEFT JOIN domain_meta_ads dma
                ON dma.agency_id = $1 AND dma.domain_normalized = pc.domain_normalized`;
        const storeCheckJoin = `
            LEFT JOIN domain_qualification dq
                ON dq.agency_id = $1 AND dq.domain_normalized = pc.domain_normalized`;
        const insightsJoin = 'LEFT JOIN contact_insights ci ON ci.contact_id = pc.id';
        const pageOrderBy = `${requiresFilterCampaignStats ? 'pc.last_campaign_added_at DESC NULLS LAST, ' : ''}pc.created_at DESC, pc.id DESC`;

        // Fetch contacts with pagination and campaign data. A CSV export names its
        // fields, and only the tables those fields read are joined.
        const contactsQuery = exportProjection ? `
            ${pagedWithClause}
            SELECT
                ${exportProjection.selectColumns.join(`,
                `)}
            FROM paged_contacts pc
            ${exportProjection.needsMetaAds ? metaAdsJoin : ''}
            ${exportProjection.needsStoreCheck ? storeCheckJoin : ''}
            ${exportProjection.needsCampaigns ? pagedCampaignStatsLateralJoin : ''}
            ${exportProjection.needsInsights ? insightsJoin : ''}
            ${latestEventJoin}
            ORDER BY ${pageOrderBy}
        ` : `
            ${pagedWithClause}
            SELECT
                pc.id,
                ${isTableView ? '' : `
                pc.agency_id,
                pc.company_id,
                pc.role_type,`}
                pc.full_name,
                pc.email,
                pc.email_status,
                pc.email_find_completed_at,
                pc.email_verify_completed_at,
                pc.founder_find_completed_at,
                ${isTableView ? '' : `
                pc.last_contacted_at,
                pc.confidence,
                pc.personalization_first_line,
                pc.job_id,
                pc.created_at,
                pc.updated_at,`}
                pc.domain_normalized,
                dma.active_ads AS meta_active_ads,
                dma.checked_at AS meta_ads_checked_at,
                dma.error AS meta_ads_error,
                dq.qualified AS store_check_qualified,
                dq.probability AS store_check_score,
                dq.checked_at AS store_check_checked_at,
                dq.error AS store_check_error,
                CASE WHEN dq.signals LIKE 'Rule: %' THEN split_part(dq.signals, E'\n', 1) END AS store_check_rule,
                ${isTableView ? '' : `
                pc.est_monthly_sales_usd,
                pc.country_code,
                pc.store_platform,
                pc.store_state,
                pc.store_apps,
                pc.store_technologies,
                pc.storeleads_synced_at,
                ci.annual_revenue_text,
                ci.annual_revenue_min,
                ci.annual_revenue_max,
                ci.uses_klaviyo,
                ci.klaviyo_percent,
                ci.discovery_call_held,
                ci.last_discovery_call_at,
                ci.source AS insight_source,
                ci.notes AS insight_notes,
                ci.attributes AS insight_attributes,
                pcs.campaign_count_all_time,
                pcs.campaign_count_active,
                pcs.last_campaign_added_at,`}
                ${latestEventSelect}
                pcs.campaigns_data,
                pll.lists
            FROM paged_contacts pc
            ${metaAdsJoin}
            ${storeCheckJoin}
            ${pagedCampaignStatsLateralJoin}
            ${pagedListsLateralJoin}
            ${isTableView ? '' : insightsJoin}
            ${latestEventJoin}
            ORDER BY ${pageOrderBy}
        `;
        params.push(parsedLimit + 1, parsedOffset);

        // Unfiltered table pages are a LIMIT 101 index read (~2ms), so they skip
        // the BEGIN/SET LOCAL/COMMIT wrapper (four round trips to a remote
        // Postgres, ~200ms RTT each). Filtered pages can scan far past the page
        // when matches are sparse (seconds on large clients), so they get the
        // interactive timeout instead of holding a pool slot up to the 120s
        // cluster ceiling. Export still uses the timeout wrapper.
        const result = isTableView && !hasDynamicFilters
            ? await pool.query(contactsQuery, params)
            : await queryWithStatementTimeout(contactsQuery, params, undefined, { signal });
        const hasMore = result.rows.length > parsedLimit;
        const pagedRows = hasMore ? result.rows.slice(0, parsedLimit) : result.rows;
        let total = null;

        if (shouldIncludeTotal) {
            const countResult = await queryWithStatementTimeout(countQuery, filterParams, undefined, { signal });
            total = parseInt(countResult.rows[0]?.count || 0, 10);
        }

        const leads = pagedRows.map((row) => (exportProjection
            ? mapLeadExportRow(row, exportProjection)
            : mapLeadListRow(row, { tableView: isTableView })));

        res.json({
            leads,
            total,
            limit: parsedLimit,
            offset: parsedOffset,
            hasMore
        });
    } catch (error) {
        // The browser cancelled: its query was stopped in Postgres and nobody is listening.
        if (signal.aborted || error?.name === 'AbortError') {
            console.info(`[leads] query cancelled by the client (countOnly=${isCountOnlyRequest(req)})`);
            return;
        }
        console.error('Error fetching leads:', error);
        const friendly = describeLeadListError(error, { countOnly: isCountOnlyRequest(req) });
        if (friendly) {
            return res.status(friendly.status).json({ error: friendly.message, code: friendly.code });
        }
        res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to fetch leads' });
    }
});

function isCountOnlyRequest(req) {
    return String(req.query?.countOnly || '').toLowerCase() === 'true';
}

/**
 * Plain-language messages for the two failures a slow leads query produces, so
 * the page explains what happened instead of echoing Postgres. Anything else
 * keeps its original message.
 */
function describeLeadListError(error, { countOnly = false } = {}) {
    if (error?.code === '57014') {
        const seconds = Math.round(INTERACTIVE_STATEMENT_TIMEOUT_MS / 1000);
        const what = countOnly ? 'Counting the leads that match these filters' : 'Loading leads for these filters';
        return {
            status: 504,
            code: 'QUERY_TIMEOUT',
            message: `${what} took longer than ${seconds} seconds, so it was stopped. `
                + 'Narrowing the filters (for example a shorter time window, or adding a filter that matches fewer leads) '
                + 'makes it faster. The database may also just be busy — retrying in a moment often works.'
        };
    }
    if (/timeout exceeded when trying to connect/i.test(String(error?.message || ''))) {
        return {
            status: 503,
            code: 'DB_BUSY',
            message: 'The database is busy with other queries right now, so this request could not start. '
                + 'Wait a few seconds and try again.'
        };
    }
    return null;
}

router.get('/leads/filter-fields', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        const dynamicOptions = {};

        if (clientSlug) {
            const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
            const batches = await leadImportService.listImportBatches(agencyId, clientId, 100);
            dynamicOptions.import_batch = batches.map((batch) => ({
                value: String(batch.id),
                label: leadImportService.formatImportBatchLabel(batch)
            }));
            const lists = await listLeadLists(agencyId, clientId);
            dynamicOptions.list = lists.map((list) => ({
                value: String(list.id),
                label: `${list.name} (${list.memberCount.toLocaleString()})`
            }));
            try {
                const campaigns = await pool.query(
                    `SELECT instantly_campaign_id AS id, name
                     FROM instantly_campaigns
                     WHERE agency_id = $1 AND client_id = $2
                     ORDER BY LOWER(name) ASC, instantly_campaign_id ASC`,
                    [agencyId, clientId]
                );
                dynamicOptions.campaign = campaigns.rows.map((row) => ({
                    value: String(row.id),
                    label: row.name || String(row.id)
                }));
            } catch (error) {
                console.error('Error loading campaign filter options:', error);
                dynamicOptions.campaign = [];
            }
        }

        res.json({
            fields: getLeadFilterFieldsPayload(dynamicOptions)
        });
    } catch (error) {
        console.error('Error loading lead filter fields:', error);
        res.json({ fields: getLeadFilterFieldsPayload() });
    }
});

/**
 * POST /leads/import
 *
 * No-enrichment CSV import with column mapping. Creates a lead_import_batches
 * row, kicks off background batched upserts into companies/contacts
 * (+contact_insights), and returns immediately with the batch for polling.
 *
 * Body: multipart/form-data
 *   file              – CSV file (required)
 *   clientId          – client slug (required)
 *   columnMapping     – JSON object mapping target keys to CSV headers;
 *                       requires "domain". See IMPORT_MAPPING_TARGETS.
 *   collisionStrategy – fill_blanks (default) | overwrite | skip
 *   keepUnmapped      – 'false' to drop unmapped columns (default keeps them
 *                       in contact_insights.attributes keyed by header)
 */
router.post('/leads/import', verifyFirebaseToken, uploadVerification.single('file'), async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = normalizeOptionalText(req.body?.clientId);
        if (!clientSlug) return res.status(400).json({ error: 'clientId is required.' });
        if (!req.file) return res.status(400).json({ error: 'CSV file is required.' });

        let rawMapping;
        try {
            rawMapping = typeof req.body?.columnMapping === 'string'
                ? JSON.parse(req.body.columnMapping)
                : req.body?.columnMapping;
        } catch {
            return res.status(400).json({ error: 'columnMapping must be valid JSON.' });
        }
        const columnMapping = leadImportService.sanitizeImportColumnMapping(rawMapping);
        if (!columnMapping.domain) {
            return res.status(400).json({ error: 'A domain column mapping is required.' });
        }

        const collisionStrategy = normalizeOptionalText(req.body?.collisionStrategy) || 'fill_blanks';
        if (!leadImportService.IMPORT_COLLISION_STRATEGIES.has(collisionStrategy)) {
            return res.status(400).json({ error: `Invalid collisionStrategy "${collisionStrategy}".` });
        }
        const keepUnmapped = String(req.body?.keepUnmapped ?? 'true').toLowerCase() !== 'false';

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        const batchRow = await leadImportService.createImportBatch({
            agencyId,
            clientId,
            fileName: req.file.originalname,
            collisionStrategy,
            columnMapping,
            keepUnmapped,
            totalRowsEstimate: leadImportService.estimateCsvRowCount(req.file.buffer)
        });

        // Background processing — progress lands on the batch row; the client polls.
        void leadImportService.processLeadImportBatch({
            batchId: batchRow.id,
            agencyId,
            clientId,
            fileBuffer: req.file.buffer,
            columnMapping,
            collisionStrategy,
            keepUnmapped
        });

        return res.status(202).json({ batch: leadImportService.serializeImportBatch(batchRow) });
    } catch (error) {
        console.error('Error starting lead import:', error);
        return res.status(500).json({ error: error?.message || 'Failed to start lead import.' });
    }
});

router.get('/leads/import/batches', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const clientSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        if (!clientSlug) return res.status(400).json({ error: 'clientId parameter is required.' });

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        const limit = Number.parseInt(req.query.limit, 10) || 50;
        const rows = await leadImportService.listImportBatches(agencyId, clientId, limit);
        return res.json({ batches: rows.map(leadImportService.serializeImportBatch) });
    } catch (error) {
        console.error('Error listing import batches:', error);
        return res.status(500).json({ error: 'Failed to list import batches.' });
    }
});

router.get('/leads/import/batches/:batchId', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const clientSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        const batchId = Number.parseInt(req.params.batchId, 10);
        if (!clientSlug) return res.status(400).json({ error: 'clientId parameter is required.' });
        if (!Number.isInteger(batchId) || batchId <= 0) {
            return res.status(400).json({ error: 'Valid batchId is required.' });
        }

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        const row = await leadImportService.getImportBatch(agencyId, clientId, batchId);
        if (!row) return res.status(404).json({ error: 'Import batch not found.' });
        return res.json({ batch: leadImportService.serializeImportBatch(row) });
    } catch (error) {
        console.error('Error loading import batch:', error);
        return res.status(500).json({ error: 'Failed to load import batch.' });
    }
});

router.get('/leads/import/batches/:batchId/errors', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const clientSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        const batchId = Number.parseInt(req.params.batchId, 10);
        if (!clientSlug) return res.status(400).json({ error: 'clientId parameter is required.' });
        if (!Number.isInteger(batchId) || batchId <= 0) {
            return res.status(400).json({ error: 'Valid batchId is required.' });
        }

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        const row = await leadImportService.getImportBatch(agencyId, clientId, batchId);
        if (!row) return res.status(404).json({ error: 'Import batch not found.' });

        const errors = await leadImportService.listImportErrors(agencyId, batchId);
        return res.json({ errors });
    } catch (error) {
        console.error('Error loading import errors:', error);
        return res.status(500).json({ error: 'Failed to load import errors.' });
    }
});

/**
 * POST /leads/enrich-preview
 *
 * Pre-launch stats for "enrich filtered leads": how many leads match the
 * current filter and what each pipeline stage would have to work with.
 * Body: { clientId, query: { search, instantlyCampaignId, filters } }
 */
router.post('/leads/enrich-preview', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
        if (!clientSlug) return res.status(400).json({ error: 'clientId is required.' });
        const queryInput = req.body?.query && typeof req.body.query === 'object' ? req.body.query : {};

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        const filterContext = await buildLeadListFilterContext(agencyId, clientId, queryInput);
        if (filterContext.emptyResult) {
            return res.json({ preview: emptyEnrichPreview() });
        }

        const preview = await queryFilteredLeadEnrichStats(filterContext);
        return res.json({ preview });
    } catch (error) {
        console.error('Error building enrich preview:', error);
        return res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to build enrich preview.' });
    }
});

/**
 * GET /leads/lookup
 *
 * Fast single-lead lookup for opening the lead detail panel from analytics/events.
 * Accepts either contactId or email (email is case-insensitive exact match).
 */
router.get('/leads/lookup', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const clientSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        const contactIdRaw = typeof req.query.contactId === 'string' ? req.query.contactId.trim() : '';
        const emailRaw = typeof req.query.email === 'string' ? req.query.email.trim() : '';

        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId parameter is required.' });
        }

        const parsedContactId = Number.parseInt(contactIdRaw, 10);
        const hasContactId = Number.isInteger(parsedContactId) && parsedContactId > 0;
        const normalizedEmail = emailRaw.toLowerCase();

        if (!hasContactId && !normalizedEmail) {
            return res.status(400).json({ error: 'contactId or email is required.' });
        }

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);

        const result = await pool.query(
            `SELECT
                c.id,
                c.role_type,
                c.full_name,
                c.email,
                c.email_status,
                c.email_find_completed_at,
                c.email_verify_completed_at,
                c.founder_find_completed_at,
                c.personalization_completed_at,
                c.email_source,
                c.email_verify_source,
                c.enrow_find_attempted_at,
                c.enrow_verify_attempted_at,
                c.phone,
                c.phone_country,
                c.phone_status,
                c.last_contacted_at,
                c.confidence,
                c.personalization_first_line,
                c.job_id,
                c.created_at,
                c.updated_at,
                co.domain_normalized,
                co.est_monthly_sales_usd,
                co.country_code,
                co.store_platform,
                co.store_plan,
                co.store_state,
                co.store_apps,
                co.store_technologies,
                co.storeleads_synced_at,
                dma.active_ads AS meta_active_ads,
                dma.checked_at AS meta_ads_checked_at,
                dma.error AS meta_ads_error,
                dq.qualified AS store_check_qualified,
                dq.probability AS store_check_score,
                dq.checked_at AS store_check_checked_at,
                dq.error AS store_check_error,
                CASE WHEN dq.signals LIKE 'Rule: %' THEN split_part(dq.signals, E'\n', 1) END AS store_check_rule,
                ci.annual_revenue_text,
                ci.annual_revenue_min,
                ci.annual_revenue_max,
                ci.uses_klaviyo,
                ci.klaviyo_percent,
                ci.discovery_call_held,
                ci.last_discovery_call_at,
                ci.source AS insight_source,
                ci.notes AS insight_notes,
                ci.attributes AS insight_attributes,
                (
                    SELECT COUNT(*)::int
                    FROM contact_instantly_campaigns cic_count
                    WHERE cic_count.contact_id = c.id
                ) AS campaign_count_all_time,
                (
                    SELECT COUNT(*)::int
                    FROM contact_instantly_campaigns cic_count
                    WHERE cic_count.contact_id = c.id
                      AND cic_count.active = TRUE
                ) AS campaign_count_active,
                (
                    SELECT MAX(cic_count.added_at)
                    FROM contact_instantly_campaigns cic_count
                    WHERE cic_count.contact_id = c.id
                      AND cic_count.active = TRUE
                ) AS last_campaign_added_at,
                (
                    SELECT json_agg(
                        json_build_object(
                            'campaignId', ic.instantly_campaign_id,
                            'campaignName', ic.name,
                            'addedAt', cic.added_at,
                            'active', cic.active,
                            'lastReplyAt', cic.timestamp_last_reply,
                            'lastReplyCategory', cic.last_reply_category,
                            'leadStatus', cic.lead_status_label,
                            'interestStatus', cic.interest_status_label,
                            'lastSyncedAt', cic.last_synced_at,
                            'lastBounceAt', cic.last_bounce_at,
                            'timestampLastInterestChange', cic.timestamp_last_interest_change
                        )
                        ORDER BY COALESCE(cic.last_synced_at, cic.added_at) DESC NULLS LAST, cic.added_at DESC NULLS LAST
                    )
                    FROM contact_instantly_campaigns cic
                    JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
                    WHERE cic.contact_id = c.id
                      AND cic.active = TRUE
                ) AS campaigns_data,
                (
                    SELECT COALESCE(
                        json_agg(
                            json_build_object('id', ll.id, 'name', ll.name)
                            ORDER BY lower(ll.name), ll.id
                        ),
                        '[]'::json
                    )
                    FROM lead_list_members llm
                    JOIN lead_lists ll ON ll.id = llm.list_id
                    WHERE llm.contact_id = c.id
                ) AS lists
             FROM contacts c
             JOIN companies co ON co.id = c.company_id
             LEFT JOIN domain_meta_ads dma
                ON dma.agency_id = c.agency_id AND dma.domain_normalized = co.domain_normalized
             LEFT JOIN domain_qualification dq
                ON dq.agency_id = c.agency_id AND dq.domain_normalized = co.domain_normalized
             LEFT JOIN contact_insights ci ON ci.contact_id = c.id
             WHERE c.agency_id = $1
               AND c.client_id = $2
               AND (
                   ($3::bigint IS NOT NULL AND c.id = $3)
                   OR ($4::text IS NOT NULL AND LOWER(c.email) = $4)
               )
             LIMIT 1`,
            [
                agencyId,
                clientId,
                hasContactId ? parsedContactId : null,
                normalizedEmail || null
            ]
        );

        const row = result.rows[0];
        if (!row) {
            return res.status(404).json({ error: 'Lead not found.' });
        }

        res.json({
            lead: mapLeadListRow(row)
        });
    } catch (error) {
        console.error('Error looking up lead:', error);
        res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to look up lead.' });
    }
});

/**
 * POST /leads/mark-sent
 *
 * Mark contacts as sent/exported by updating last_contacted_at.
 * This is the send-safety guardrail to prevent accidental resends.
 *
 * Request body:
 *   - contactIds: Array of contact IDs to mark as sent
 *   - emails: Array of email addresses to mark as sent (alternative)
 *
 * Authorization: Bearer <idToken> (required)
 */
router.post('/leads/mark-sent', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { contactIds, emails } = req.body || {};

        if (contactIds && Array.isArray(contactIds) && contactIds.length > 0) {
            const updated = await leadsService.markContactsAsSent(agencyId, contactIds);
            return res.json({
                count: updated.length,
                contacts: updated,
                method: 'contact_ids'
            });
        }

        if (emails && Array.isArray(emails) && emails.length > 0) {
            const updated = await leadsService.markEmailsAsSent(agencyId, emails);
            return res.json({
                count: updated.length,
                contacts: updated,
                method: 'emails'
            });
        }

        res.status(400).json({ error: 'contactIds or emails must be provided as non-empty arrays' });
    } catch (error) {
        console.error('Error marking contacts as sent:', error);
        res.status(500).json({ error: 'Failed to mark contacts as sent' });
    }
});

/**
 * GET /leads/companies
 *
 * Fetch companies (domains) for the authenticated agency with contact counts.
 *
 * Query parameters:
 *   - limit: Max results (default 500, max 1000)
 *   - offset: Pagination offset (default 0)
 *
 * Authorization: Bearer <idToken> (required)
 */
router.get('/leads/companies', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { limit = 500, offset = 0 } = req.query;

        const parsedLimit = Math.min(parseInt(limit, 10) || 500, 1000);
        const parsedOffset = parseInt(offset, 10) || 0;

        const companies = await leadsService.getCompaniesForAgency(agencyId, { limit: parsedLimit, offset: parsedOffset });

        // Get total count
        const countResult = await queries.pool.query(
            `SELECT COUNT(*) as count FROM companies WHERE agency_id = $1`,
            [agencyId]
        );
        const total = parseInt(countResult.rows[0]?.count || 0, 10);

        res.json({
            companies,
            total,
            limit: parsedLimit,
            offset: parsedOffset,
            hasMore: parsedOffset + parsedLimit < total
        });
    } catch (error) {
        console.error('Error fetching companies:', error);
        res.status(500).json({ error: 'Failed to fetch companies' });
    }
});

/**
 * GET /leads/stats
 *
 * Get summary statistics for authenticated agency's leads.
 *
 * Returns:
 *   - total_contacts: Total number of contacts
 *   - total_companies: Total number of unique companies
 *   - verified_emails: Contacts with valid email status
 *   - contacted_count: Contacts that have been sent to
 *   - untouched_count: Contacts never sent to
 *
 * Authorization: Bearer <idToken> (required)
 */
router.get('/leads/stats', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const stats = await leadsService.getLeadStats(agencyId);

        res.json({
            stats,
            agencyId: req.auth.agencyId,
            email: req.auth.email
        });
    } catch (error) {
        console.error('Error fetching lead stats:', error);
        res.status(500).json({ error: 'Failed to fetch lead stats' });
    }
});

/**
 * GET /stats/companies-count
 *
 * Get total company count for authenticated agency.
 *
 * Returns:
 *   - count: Total number of companies
 *
 * Authorization: Bearer <idToken> (required)
 */
router.get('/stats/companies-count', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        const clientName = typeof req.query.clientName === 'string' ? req.query.clientName.trim() : '';
        const matchers = buildClientMatchers(clientSlug, clientName);
        console.log('[stats/companies-count] request', {
            agencyId,
            clientSlug,
            clientName,
            textVariants: matchers.textVariants,
            slugVariants: matchers.slugVariants,
            compactVariants: matchers.compactVariants
        });

        if (clientSlug) {
            const matchedResult = await pool.query(
                `
                    WITH client_candidates AS (
                        SELECT
                            id,
                            name,
                            LOWER(name) AS lower_name,
                            REPLACE(REPLACE(LOWER(name), '%40', '@'), '%2e', '.') AS decoded_name,
                            REGEXP_REPLACE(LOWER(name), '[^a-z0-9]+', '-', 'g') AS slug_name,
                            REGEXP_REPLACE(LOWER(name), '[^a-z0-9]+', '', 'g') AS compact_name,
                            REGEXP_REPLACE(REPLACE(REPLACE(LOWER(name), '%40', '@'), '%2e', '.'), '[^a-z0-9]+', '-', 'g') AS decoded_slug_name,
                            REGEXP_REPLACE(REPLACE(REPLACE(LOWER(name), '%40', '@'), '%2e', '.'), '[^a-z0-9]+', '', 'g') AS decoded_compact_name
                        FROM clients
                        WHERE agency_id = $1
                    ),
                    matched_clients AS (
                        SELECT id, name
                        FROM client_candidates
                        WHERE
                            lower_name = ANY($2::text[])
                            OR decoded_name = ANY($2::text[])
                            OR slug_name = ANY($3::text[])
                            OR decoded_slug_name = ANY($3::text[])
                            OR compact_name = ANY($4::text[])
                            OR decoded_compact_name = ANY($4::text[])
                    )
                    SELECT
                        COUNT(co.id)::int AS count,
                        COALESCE(
                            json_agg(
                                DISTINCT jsonb_build_object(
                                    'id', mc.id,
                                    'name', mc.name
                                )
                            ) FILTER (WHERE mc.id IS NOT NULL),
                            '[]'::json
                        ) AS matched_clients
                    FROM matched_clients mc
                    LEFT JOIN companies co
                        ON co.client_id = mc.id
                       AND co.agency_id = $1
                `,
                [agencyId, matchers.textVariants, matchers.slugVariants, matchers.compactVariants]
            );

            const matchedPayload = matchedResult.rows[0] || {};
            const count = parseInt(matchedPayload.count || 0, 10);
            const matchedClients = Array.isArray(matchedPayload.matched_clients)
                ? matchedPayload.matched_clients
                : [];

            if (matchedClients.length === 0) {
                const topClientsResult = await pool.query(
                    `
                        SELECT
                            cl.id,
                            cl.name,
                            COUNT(co.id)::int AS company_count
                        FROM clients cl
                        LEFT JOIN companies co
                            ON co.client_id = cl.id
                           AND co.agency_id = $1
                        WHERE cl.agency_id = $1
                        GROUP BY cl.id, cl.name
                        ORDER BY company_count DESC, cl.name ASC
                        LIMIT 10
                    `,
                    [agencyId]
                );
                console.warn('[stats/companies-count] no SQL client match', {
                    agencyId,
                    clientSlug,
                    clientName,
                    textVariants: matchers.textVariants,
                    slugVariants: matchers.slugVariants,
                    compactVariants: matchers.compactVariants,
                    topClients: topClientsResult.rows
                });
                return res.json({
                    count: 0,
                    clientId: clientSlug,
                    matchedClients: [],
                    debug: {
                        reason: 'no_sql_client_match',
                        topClients: topClientsResult.rows
                    }
                });
            }

            console.log('[stats/companies-count] scoped result', {
                agencyId,
                clientSlug,
                clientName,
                matchedClients,
                count,
            });
            return res.json({
                count,
                clientId: clientSlug,
                matchedClients
            });
        }

        const countResult = await pool.query(
            `SELECT COUNT(*) as count FROM companies WHERE agency_id = $1`,
            [agencyId]
        );

        const count = parseInt(countResult.rows[0]?.count || 0, 10);
        console.log('[stats/companies-count] agency-wide result', {
            agencyId,
            count
        });
        res.json({ count });
    } catch (error) {
        console.error('Error fetching companies count:', error);
        res.status(500).json({ error: 'Failed to fetch companies count' });
    }
});

/**
 * GET /stats/companies-counts
 *
 * Get company counts for multiple client slugs in one request.
 *
 * Query parameters:
 *   - clientIds: Comma-separated client slugs (required)
 *
 * Returns:
 *   - counts: Object map of { [clientSlug]: number }
 *
 * Authorization: Bearer <idToken> (required)
 */
router.get('/stats/companies-counts', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const rawClientIds = typeof req.query.clientIds === 'string'
            ? req.query.clientIds
            : Array.isArray(req.query.clientIds)
                ? req.query.clientIds.join(',')
                : '';

        const clientSlugs = [...new Set(
            rawClientIds
                .split(',')
                .map((value) => value.trim())
                .filter(Boolean)
        )];

        if (clientSlugs.length === 0) {
            return res.json({ counts: {} });
        }

        const result = await pool.query(
            `
                SELECT
                    cl.id,
                    cl.name AS client_name,
                    COUNT(co.id)::int AS count
                FROM clients cl
                LEFT JOIN companies co
                    ON co.client_id = cl.id
                    AND co.agency_id = $1
                WHERE cl.agency_id = $1
                GROUP BY cl.id, cl.name
            `,
            [agencyId]
        );

        const counts = clientSlugs.reduce((acc, slug) => {
            acc[slug] = 0;
            return acc;
        }, {});

        const requestedMatchers = clientSlugs.map((slug) => ({
            slug,
            matchers: buildClientMatchers(slug)
        }));
        const sqlClients = result.rows.map((row) => ({
            id: row.id,
            name: row.client_name,
            count: Number(row.count) || 0,
            matchers: buildClientMatchers(row.client_name)
        }));

        for (const requested of requestedMatchers) {
            let totalCount = 0;
            for (const sqlClient of sqlClients) {
                if (clientMatchersOverlap(requested.matchers, sqlClient.matchers)) {
                    totalCount += sqlClient.count;
                }
            }
            counts[requested.slug] = totalCount;
        }

        const unmatched = requestedMatchers
            .filter((requested) => counts[requested.slug] === 0)
            .map((requested) => requested.slug);
        if (unmatched.length > 0) {
            console.warn('[stats/companies-counts] unmatched slugs', {
                agencyId,
                unmatched,
                topClients: sqlClients
                    .sort((a, b) => b.count - a.count)
                    .slice(0, 10)
                    .map((client) => ({
                        id: client.id,
                        name: client.name,
                        company_count: client.count
                    }))
            });
        }

        res.json({ counts });
    } catch (error) {
        console.error('Error fetching companies counts by client:', error);
        res.status(500).json({ error: 'Failed to fetch companies counts' });
    }
});

/**
 * GET /instantly-campaigns
 *
 * Fetch Instantly campaigns for a specific client.
 *
 * Query parameters:
 *   - clientId: Client slug to resolve to numeric SQL client_id (required)
 *
 * Returns:
 *   - campaigns: Array of { id: instantly_campaign_id, name: campaign_name }
 *
 * Authorization: Bearer <idToken> (required)
 */
router.get('/instantly-campaigns', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId: clientSlug } = req.query;

        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId parameter is required' });
        }

        // Resolve client slug to numeric SQL ID
        let clientId;
        try {
            clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        } catch (error) {
            console.error('Failed to resolve client ID:', error);
            return res.status(500).json({ error: 'Failed to resolve client ID' });
        }

        // Fetch campaigns from instantly_campaigns table
        const campaignsQuery = `
            SELECT 
                instantly_campaign_id as id,
                name
            FROM instantly_campaigns
            WHERE agency_id = $1 AND client_id = $2
            ORDER BY created_at DESC
        `;

        const result = await pool.query(campaignsQuery, [agencyId, clientId]);

        res.json({
            campaigns: result.rows
        });
    } catch (error) {
        console.error('Error fetching instantly campaigns:', error);
        res.status(500).json({ error: 'Failed to fetch campaigns' });
    }
});

router.get('/leads/:contactId/events', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);
        const limit = Math.min(Number.parseInt(req.query.limit, 10) || 50, 200);

        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }

        const result = await pool.query(
            `WITH timeline_events AS (
                SELECT
                    cie.id::text AS id,
                    cie.event_type,
                    cie.reply_category,
                    cie.instantly_campaign_id,
                    ic.name AS campaign_name,
                    cie.instantly_lead_id,
                    cie.lead_email,
                    cie.email_account,
                    cie.unibox_url,
                    cie.step,
                    cie.variant,
                    cie.message_text,
                    cie.reply_text_snippet,
                    cie.event_timestamp,
                    cie.source,
                    cie.payload,
                    cie.created_at
                FROM contact_instantly_events cie
                JOIN contacts c ON c.id = cie.contact_id
                LEFT JOIN instantly_campaigns ic ON ic.id = cie.campaign_id
                WHERE cie.contact_id = $1
                AND c.agency_id = $2

                UNION ALL

                SELECT
                    CONCAT('campaign-link:', cic.contact_id, ':', cic.campaign_id) AS id,
                    'added_to_campaign' AS event_type,
                    NULL::text AS reply_category,
                    ic.instantly_campaign_id,
                    ic.name AS campaign_name,
                    cic.instantly_lead_id,
                    c.email AS lead_email,
                    NULL::text AS email_account,
                    NULL::text AS unibox_url,
                    NULL::integer AS step,
                    NULL::integer AS variant,
                    COALESCE(
                        NULLIF(BTRIM(cic.notes), ''),
                        CONCAT('Added to campaign via ', REPLACE(cic.upload_source, '_', ' '))
                    ) AS message_text,
                    NULL::text AS reply_text_snippet,
                    cic.added_at AS event_timestamp,
                    'campaign_link' AS source,
                    jsonb_build_object(
                        'upload_source', cic.upload_source,
                        'uploaded_by', cic.uploaded_by,
                        'job_id', cic.job_id,
                        'notes', cic.notes,
                        'active', cic.active,
                        'removed_at', cic.removed_at
                    ) AS payload,
                    cic.added_at AS created_at
                FROM contact_instantly_campaigns cic
                JOIN contacts c ON c.id = cic.contact_id
                LEFT JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
                WHERE cic.contact_id = $1
                AND c.agency_id = $2
                AND cic.added_at IS NOT NULL

                UNION ALL
                ${ASSESSMENT_TIMELINE_SQL}
            )
            SELECT
                id,
                event_type,
                reply_category,
                instantly_campaign_id,
                campaign_name,
                instantly_lead_id,
                lead_email,
                email_account,
                unibox_url,
                step,
                variant,
                message_text,
                reply_text_snippet,
                event_timestamp,
                source,
                payload,
                created_at
            FROM timeline_events
            ORDER BY event_timestamp DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
            LIMIT $3`,
            [contactId, agencyId, limit]
        );

        res.json({ events: result.rows });
    } catch (error) {
        console.error('Error fetching lead events:', error);
        res.status(500).json({ error: 'Failed to fetch lead events' });
    }
});

/**
 * POST /leads/:contactId/instantly-interest-status
 *
 * Manually set Instantly interest status for a lead+campaign, then mirror it
 * locally (campaign row + timeline event) so UI / warm follow-ups do not wait
 * on delayed Instantly webhooks.
 *
 * Body: { clientId, campaignId (Instantly UUID), interestValue, label }
 */
router.post('/leads/:contactId/instantly-interest-status', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);
        const clientIdOrSlug = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
        const instantlyCampaignId = typeof req.body?.campaignId === 'string'
            ? req.body.campaignId.trim()
            : String(req.body?.campaignId || '').trim();
        const interestValue = Number(req.body?.interestValue);
        const label = String(req.body?.label || '').trim();

        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }
        if (!clientIdOrSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }
        if (!instantlyCampaignId) {
            return res.status(400).json({ error: 'campaignId is required.' });
        }
        if (!Number.isInteger(interestValue)) {
            return res.status(400).json({ error: 'interestValue must be an integer.' });
        }
        if (!label) {
            return res.status(400).json({ error: 'label is required.' });
        }

        const clientRow = await queries.resolveClientRow(agencyId, clientIdOrSlug);
        if (!clientRow) {
            return res.status(404).json({ error: 'Client not found.' });
        }
        const instantlyKey = String(clientRow.instantly_key || '').trim();
        if (!instantlyKey) {
            return res.status(400).json({ error: 'Client is missing Instantly API key.' });
        }

        const membershipResult = await pool.query(
            `SELECT
                c.id AS contact_id,
                c.email AS lead_email,
                c.client_id,
                ic.id AS campaign_id,
                ic.instantly_campaign_id,
                cic.instantly_lead_id
             FROM contacts c
             JOIN instantly_campaigns ic
               ON ic.client_id = c.client_id
              AND ic.agency_id = c.agency_id
              AND ic.instantly_campaign_id = $3
             JOIN contact_instantly_campaigns cic
               ON cic.contact_id = c.id
              AND cic.campaign_id = ic.id
             WHERE c.id = $1
               AND c.agency_id = $2
               AND c.client_id = $4
             LIMIT 1`,
            [contactId, agencyId, instantlyCampaignId, clientRow.id]
        );

        if (!membershipResult.rows.length) {
            return res.status(404).json({
                error: 'Lead is not a member of that Instantly campaign for this client.'
            });
        }

        const membership = membershipResult.rows[0];
        const leadEmail = String(membership.lead_email || '').trim().toLowerCase();
        if (!leadEmail) {
            return res.status(400).json({ error: 'Lead has no email address.' });
        }

        await updateInstantlyLeadInterestStatus(instantlyKey, {
            campaignId: membership.instantly_campaign_id,
            leadEmail,
            interestValue
        });

        const mappedEventType = mapInterestStatusToEventType(interestValue);
        // Never write "Warm Follow Up" as event_type — that re-enrolls follow-ups.
        const eventType = mappedEventType || 'interest_status_set';
        const interestStatusLabel = label;
        const eventTimestamp = new Date().toISOString();
        const fingerprint = crypto
            .createHash('sha256')
            .update([
                'manual_interest_status',
                String(contactId),
                String(membership.campaign_id),
                String(interestValue),
                eventTimestamp
            ].join('|'))
            .digest('hex');

        const payload = {
            event_type: eventType,
            source: 'manual',
            interest_value: interestValue,
            label,
            interest_status_label: interestStatusLabel,
            previous_interest_status: null,
            next_interest_status: interestValue
        };

        const insertEventResult = await pool.query(
            `INSERT INTO contact_instantly_events (
                agency_id, client_id, contact_id, campaign_id, instantly_campaign_id, instantly_lead_id,
                event_type, lead_email, message_text, event_timestamp, fingerprint, source, payload
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'manual', $12::jsonb)
            ON CONFLICT (source, fingerprint) DO NOTHING
            RETURNING id, event_type, campaign_id, instantly_campaign_id, lead_email,
                      message_text, event_timestamp, source, payload, created_at`,
            [
                agencyId,
                clientRow.id,
                contactId,
                membership.campaign_id,
                membership.instantly_campaign_id,
                membership.instantly_lead_id || null,
                eventType,
                leadEmail,
                label,
                eventTimestamp,
                fingerprint,
                JSON.stringify(payload)
            ]
        );

        await pool.query(
            `UPDATE contact_instantly_campaigns
             SET interest_status = $3,
                 interest_status_label = $4,
                 timestamp_last_interest_change = $5::timestamptz,
                 last_event_type = $6,
                 last_synced_at = NOW()
             WHERE contact_id = $1
               AND campaign_id = $2`,
            [
                contactId,
                membership.campaign_id,
                interestValue,
                interestStatusLabel,
                eventTimestamp,
                eventType
            ]
        );

        const eventRow = insertEventResult.rows[0] || null;

        // Marking a lead Interested by hand carries the same intent as Instantly's
        // lead_interested webhook, so draft a reply here too. Without this, a lead
        // the team flags manually — because Instantly never fired the webhook, or
        // fired it before the campaign had an active prompt — silently never gets
        // a draft, and nothing shows up in the failed list either.
        let autoresponder = null;
        if (eventRow?.id && eventType === 'lead_interested') {
            try {
                if (await hasOpenInterestedAutoresponderDraft(pool, contactId, membership.campaign_id)) {
                    autoresponder = { created: false, reason: 'open_draft_exists' };
                } else {
                    // Anchor the lead's message on their actual reply: the event we
                    // just wrote carries the status label as its text, not the email.
                    const replyEvent = await pool.query(
                        `SELECT id FROM contact_instantly_events
                         WHERE contact_id = $1
                           AND campaign_id = $2
                           AND event_type = 'reply_received'
                         ORDER BY event_timestamp DESC NULLS LAST, created_at DESC NULLS LAST
                         LIMIT 1`,
                        [contactId, membership.campaign_id]
                    );
                    const result = await createInterestedAutoResponderDraftFromEvent({
                        agencyId,
                        clientSlug: clientRow.slug,
                        clientId: clientRow.id,
                        campaignId: membership.campaign_id,
                        contactId,
                        instantlyLeadId: membership.instantly_lead_id,
                        sourceEventId: eventRow.id,
                        replySourceEventId: replyEvent.rows[0]?.id || null,
                        leadEmail,
                        logger: (message) => console.log(message)
                    });
                    autoresponder = {
                        created: Boolean(result.created),
                        researching: Boolean(result.researching),
                        reason: result.reason || null
                    };
                }
            } catch (draftError) {
                // Never fail the status update because drafting failed.
                console.error('Manual interest autoresponder draft failed:', draftError?.message || draftError);
                autoresponder = { created: false, reason: 'draft_error' };
            }
        }

        res.json({
            interest_status: interestValue,
            interest_status_label: interestStatusLabel,
            label,
            campaign_id: membership.instantly_campaign_id,
            event: eventRow,
            autoresponder
        });
    } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        console.error('Error setting Instantly interest status:', error?.message || error);
        res.status(statusCode).json({
            error: error?.statusCode
                ? (error.message || 'Failed to update Instantly interest status.')
                : 'Failed to update Instantly interest status.'
        });
    }
});

/**
 * POST /leads/:contactId/reply-images
 *
 * Host one image for a free-hand reply (multipart field `file`). Stored in the
 * public `lead-reply-images` bucket so the returned URL can be embedded in the
 * outbound email HTML.
 */
router.post('/leads/:contactId/reply-images', verifyFirebaseToken, (req, res, next) => {
    uploadReplyImage.single('file')(req, res, (error) => {
        if (!error) return next();
        const tooLarge = error?.code === 'LIMIT_FILE_SIZE';
        return res.status(400).json({
            error: tooLarge ? 'Image must be 10MB or smaller.' : (error.message || 'Invalid image upload.')
        });
    });
}, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);
        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }
        if (!req.file) {
            return res.status(400).json({ error: 'Image file is required.' });
        }

        const contactResult = await pool.query(
            `SELECT id FROM contacts WHERE id = $1 AND agency_id = $2 LIMIT 1`,
            [contactId, agencyId]
        );
        if (!contactResult.rows.length) {
            return res.status(404).json({ error: 'Lead not found.' });
        }

        const image = await uploadLeadReplyImage({ agencyId, contactId, file: req.file });
        res.json({ image });
    } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        console.error('Error uploading lead reply image:', error?.message || error);
        res.status(statusCode).json({
            error: error?.statusCode ? (error.message || 'Failed to upload image.') : 'Failed to upload image.'
        });
    }
});

/**
 * GET /leads/:contactId/instantly-reply-context?clientId=&campaignId=
 *
 * Which Instantly thread a free-hand reply would attach to (sender account,
 * subject, anchor message). Lets the composer show where the reply goes and
 * disable send when there is no thread yet.
 */
router.get('/leads/:contactId/instantly-reply-context', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);
        const clientIdOrSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        const instantlyCampaignId = typeof req.query.campaignId === 'string' ? req.query.campaignId.trim() : '';

        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }
        if (!clientIdOrSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }

        const clientRow = await queries.resolveClientRow(agencyId, clientIdOrSlug);
        if (!clientRow) {
            return res.status(404).json({ error: 'Client not found.' });
        }
        const instantlyKey = String(clientRow.instantly_key || '').trim();
        if (!instantlyKey) {
            return res.json({ available: false, reason: 'missing_instantly_key' });
        }

        const membership = await resolveLeadCampaignMembership({
            agencyId,
            clientId: clientRow.id,
            contactId,
            instantlyCampaignId: instantlyCampaignId || null
        });
        const thread = await resolveLeadReplyThread({
            contactId,
            campaignId: membership.campaign_id,
            instantlyCampaignId: membership.instantly_campaign_id,
            leadEmail: membership.lead_email,
            apiKey: instantlyKey
        });

        if (!thread) {
            return res.json({
                available: false,
                reason: 'no_thread',
                campaign_id: membership.instantly_campaign_id,
                campaign_name: membership.campaign_name
            });
        }
        res.json({
            available: true,
            reply_to_uuid: thread.reply_to_uuid,
            eaccount: thread.eaccount,
            subject: thread.thread_subject,
            anchor_source: thread.anchor_source,
            campaign_id: membership.instantly_campaign_id,
            campaign_name: membership.campaign_name
        });
    } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        console.error('Error resolving Instantly reply context:', error?.message || error);
        res.status(statusCode).json({
            error: error?.statusCode ? (error.message || 'Failed to resolve reply thread.') : 'Failed to resolve reply thread.'
        });
    }
});

/**
 * POST /leads/:contactId/instantly-reply
 *
 * Send a free-hand reply to the lead through Instantly, anchored on the
 * latest thread message. `html` is the composer's WYSIWYG output — sanitized
 * server-side, with every <img src> required to be one of our hosted images.
 * Mirrors the send to the timeline as a manual_reply_sent event.
 *
 * Body: { clientId, campaignId? (Instantly UUID), html }
 */
router.post('/leads/:contactId/instantly-reply', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);
        const clientIdOrSlug = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
        const instantlyCampaignId = typeof req.body?.campaignId === 'string'
            ? req.body.campaignId.trim()
            : String(req.body?.campaignId || '').trim();

        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }
        if (!clientIdOrSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }
        if (typeof req.body?.html !== 'string') {
            return res.status(400).json({ error: 'html must be a string.' });
        }

        const clientRow = await queries.resolveClientRow(agencyId, clientIdOrSlug);
        if (!clientRow) {
            return res.status(404).json({ error: 'Client not found.' });
        }

        const result = await sendLeadManualReply({
            agencyId,
            clientRow,
            contactId,
            instantlyCampaignId: instantlyCampaignId || null,
            html: req.body.html,
            sentBy: req.auth?.email || null
        });
        res.json(result);
    } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        console.error('Error sending manual Instantly reply:', error?.message || error);
        res.status(statusCode).json({
            error: error?.statusCode ? (error.message || 'Failed to send reply.') : 'Failed to send reply.'
        });
    }
});

/** Contact row scoped to agency + client, or null. */
async function resolveClientContact(agencyId, clientIdOrSlug, contactId) {
    const clientRow = await queries.resolveClientRow(agencyId, clientIdOrSlug);
    if (!clientRow) return { clientRow: null, contact: null };
    const result = await pool.query(
        `SELECT id, email FROM contacts WHERE id = $1 AND agency_id = $2 AND client_id = $3 LIMIT 1`,
        [contactId, agencyId, clientRow.id]
    );
    return { clientRow, contact: result.rows[0] || null };
}

/**
 * GET /leads/:contactId/warm-follow-up?clientId=
 *
 * Whether the lead is currently in the automated warm follow-up sequence,
 * per enrolled campaign (anchor, first blocker after it, sends so far).
 */
router.get('/leads/:contactId/warm-follow-up', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);
        const clientIdOrSlug = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }
        if (!clientIdOrSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }
        const { clientRow, contact } = await resolveClientContact(agencyId, clientIdOrSlug, contactId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found.' });
        if (!contact) return res.status(404).json({ error: 'Lead not found.' });

        res.json(await getWarmFollowUpState(pool, contactId));
    } catch (error) {
        console.error('Error fetching warm follow-up state:', error?.message || error);
        res.status(500).json({ error: 'Failed to fetch warm follow-up state.' });
    }
});

/**
 * POST /leads/:contactId/warm-follow-up/remove
 *
 * Stop automated warm follow-ups for this lead. Writes a manual
 * warm_follow_up_removed blocker event; the Instantly label is left as-is.
 *
 * Body: { clientId }
 */
router.post('/leads/:contactId/warm-follow-up/remove', verifyFirebaseToken, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);
        const clientIdOrSlug = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }
        if (!clientIdOrSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }
        const { clientRow, contact } = await resolveClientContact(agencyId, clientIdOrSlug, contactId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found.' });
        if (!contact) return res.status(404).json({ error: 'Lead not found.' });

        const removed = await removeContactFromWarmFollowUps(pool, {
            agencyId,
            clientId: clientRow.id,
            contactId,
            leadEmail: String(contact.email || '').trim().toLowerCase() || null,
            removedBy: req.auth?.email || null
        });
        if (!removed) {
            return res.status(409).json({ error: 'This lead is not in warm follow-ups.' });
        }

        res.json({
            removed: true,
            event: removed.event,
            campaign: removed.campaign,
            state: await getWarmFollowUpState(pool, contactId)
        });
    } catch (error) {
        console.error('Error removing lead from warm follow-ups:', error?.message || error);
        res.status(500).json({ error: 'Failed to remove lead from warm follow-ups.' });
    }
});

/**
 * POST /leads/insights/klaviyo
 *
 * Bulk-run Klaviyo detection for domains and persist result to contact_insights.uses_klaviyo.
 *
 * Request body:
 *   - clientId: string (required)
 *   - domains: string[] (optional)
 *   - leads: Array<{ domain: string }> (optional)
 *   - concurrency: number (optional, default 50, max 100)
 *   - onlyNullUsesKlaviyo: boolean (optional, default false)
 *
 * At least one of domains or leads must be supplied.
 */
router.post('/leads/insights/klaviyo', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }

        const domains = extractNormalizedDomains(req.body);
        if (domains.length === 0) {
            return res.status(400).json({
                error: 'Provide at least one domain via domains[] or leads[].'
            });
        }
        if (domains.length > 1000) {
            return res.status(400).json({
                error: 'Maximum 1000 domains per request.'
            });
        }

        const requestedConcurrency = Number(req.body?.concurrency);
        const concurrency = Number.isFinite(requestedConcurrency)
            ? Math.max(1, Math.min(Math.floor(requestedConcurrency), 100))
            : 50;
        const onlyNullUsesKlaviyo = normalizeOptionalBoolean(req.body?.onlyNullUsesKlaviyo) === true;
        const summary = await runKlaviyoInsightsSync({
            agencyId,
            clientSlug,
            domains,
            concurrency,
            onlyNullUsesKlaviyo
        });

        return res.json(summary);
    } catch (error) {
        console.error('Error running bulk Klaviyo insights sync:', error);
        return res.status(500).json({
            error: error?.message || 'Failed to sync Klaviyo insights.'
        });
    }
});

router.post('/leads/insights/klaviyo/query', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }

        const requestedConcurrency = Number(req.body?.concurrency);
        const concurrency = Number.isFinite(requestedConcurrency)
            ? Math.max(1, Math.min(Math.floor(requestedConcurrency), 100))
            : 50;
        const onlyNullUsesKlaviyo = normalizeOptionalBoolean(req.body?.onlyNullUsesKlaviyo) !== false;
        const queryInput = req.body?.query || {};

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        const warmFollowUpConfigResult = await pool.query(
            `SELECT warm_follow_up_interest_value
             FROM clients
             WHERE id = $1
             LIMIT 1`,
            [clientId]
        );
        const warmFollowUpInterestValueRaw = warmFollowUpConfigResult.rows[0]?.warm_follow_up_interest_value;
        const warmFollowUpInterestValue = Number.isFinite(Number(warmFollowUpInterestValueRaw))
            ? Number(warmFollowUpInterestValueRaw)
            : null;
        const {
            emailStatus,
            emailStatusMulti,
            roleType,
            search,
            fullName,
            founderFilter,
            emailFilter,
            instantlyStatus,
            jobId,
            createdAfter,
            createdBefore,
            instantlyCampaignId,
            listId
        } = queryInput;

        let dynamicFilters = [];
        const rawFiltersInput = queryInput?.filters;
        if (Array.isArray(rawFiltersInput)) {
            dynamicFilters = rawFiltersInput.slice(0, 25).map((c) => ({ ...c, joinOp: 'AND' }));
        } else if (rawFiltersInput && typeof rawFiltersInput === 'object') {
            const parsed = rawFiltersInput.clauses
                ? rawFiltersInput  // already { clauses } format
                : { clauses: [] };
            dynamicFilters = Array.isArray(parsed.clauses)
                ? parsed.clauses.slice(0, 25).map((c) => ({
                    ...c,
                    joinOp: String(c.joinOp || parsed.logic || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND'
                }))
                : [];
        } else if (typeof rawFiltersInput === 'string') {
            dynamicFilters = parseLeadFiltersQuery(rawFiltersInput).clauses;
        }

        let whereClause = 'c.agency_id = $1 AND c.client_id = $2';
        const paramsState = {
            params: [agencyId, clientId],
            paramIndex: 3
        };
        const params = paramsState.params;
        let paramIndex = paramsState.paramIndex;

        if (emailStatus) {
            if (emailStatus === 'not_run') {
                whereClause += ` AND (c.email_status IS NULL OR c.email_status = '')`;
            } else {
                whereClause += ` AND c.email_status = $${paramIndex}`;
                params.push(emailStatus);
                paramIndex++;
            }
            paramsState.paramIndex = paramIndex;
        }

        if (emailStatusMulti) {
            const statuses = String(emailStatusMulti).split(',').filter((s) => s.trim());
            if (statuses.length > 0) {
                const placeholders = statuses.map((_, i) => `$${paramIndex + i}`).join(',');
                whereClause += ` AND c.email_status IN (${placeholders})`;
                params.push(...statuses);
                paramIndex += statuses.length;
                paramsState.paramIndex = paramIndex;
            }
        }

        if (roleType) {
            whereClause += ` AND c.role_type = $${paramIndex}`;
            params.push(roleType);
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        if (search) {
            const searchTerm = String(search).toLowerCase().trim();
            whereClause += ` AND (
                LOWER(co.domain_normalized) = $${paramIndex}
                OR LOWER(c.email) = $${paramIndex}
                OR LOWER(c.full_name) = $${paramIndex}
            )`;
            params.push(searchTerm);
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        if (fullName) {
            const nameTerm = `%${String(fullName).toLowerCase()}%`;
            whereClause += ` AND LOWER(c.full_name) LIKE $${paramIndex}`;
            params.push(nameTerm);
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        if (founderFilter === 'exists') {
            whereClause += ` AND c.full_name IS NOT NULL AND c.full_name != '' AND LOWER(c.full_name) NOT LIKE '%not found%' AND LOWER(c.full_name) != 'not_found'`;
        } else if (founderFilter === 'not_found') {
            whereClause += ` AND (c.full_name IS NULL OR c.full_name = '' OR LOWER(c.full_name) LIKE '%not found%' OR LOWER(c.full_name) = 'not_found')`;
        }

        if (emailFilter === 'exists' || emailFilter === 'found') {
            const findClause = sqlEmailFindStateClause('found');
            if (findClause) whereClause += ` AND ${findClause}`;
        } else if (emailFilter === 'not_found') {
            const findClause = sqlEmailFindStateClause('not_found');
            if (findClause) whereClause += ` AND ${findClause}`;
        } else if (emailFilter === 'not_run') {
            const findClause = sqlEmailFindStateClause('not_run');
            if (findClause) whereClause += ` AND ${findClause}`;
        }

        if (typeof instantlyStatus === 'string' && instantlyStatus.trim()) {
            const normalizedInstantlyStatus = instantlyStatus.trim().toLowerCase();
            const matchWarmFollowUpValue = isWarmFollowUpFilterValue(normalizedInstantlyStatus)
                && warmFollowUpInterestValue !== null;
            whereClause += ` AND EXISTS (
                SELECT 1
                FROM contact_instantly_campaigns cic_status
                WHERE cic_status.contact_id = c.id
                AND cic_status.active = TRUE
                AND (
                    LOWER(COALESCE(cic_status.interest_status_label, '')) = $${paramIndex}
                    OR LOWER(COALESCE(cic_status.lead_status_label, '')) = $${paramIndex}
                    ${matchWarmFollowUpValue ? `OR cic_status.interest_status = $${paramIndex + 1}` : ''}
                )
            )`;
            params.push(normalizedInstantlyStatus);
            paramIndex++;
            if (matchWarmFollowUpValue) {
                params.push(warmFollowUpInterestValue);
                paramIndex++;
            }
            paramsState.paramIndex = paramIndex;
        }

        if (typeof jobId === 'string' && jobId.trim()) {
            const ref = `$${paramIndex}`;
            whereClause += ` AND ${sqlLeadIdsMatchingJob(
                `c_job.job_id = ${ref}`,
                `j_meta.id = ${ref}`
            )}`;
            params.push(jobId.trim());
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        if (createdAfter) {
            whereClause += ` AND c.created_at >= $${paramIndex}::timestamp`;
            params.push(createdAfter);
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        if (createdBefore) {
            whereClause += ` AND c.created_at <= $${paramIndex}::timestamp`;
            params.push(createdBefore);
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        if (instantlyCampaignId) {
            const campaignResult = await pool.query(
                `SELECT id
                 FROM instantly_campaigns
                 WHERE agency_id = $1
                 AND client_id = $2
                 AND instantly_campaign_id = $3
                 LIMIT 1`,
                [agencyId, clientId, instantlyCampaignId]
            );

            const sqlInstantlyCampaignId = campaignResult.rows[0]?.id || null;
            if (!sqlInstantlyCampaignId) {
                return res.json({
                    clientId: clientSlug,
                    requestedDomainCount: 0,
                    checkedDomainCount: 0,
                    skippedAlreadyScoredCount: 0,
                    matchedDomainCount: 0,
                    matchedContactCount: 0,
                    upsertedCount: 0,
                    klaviyoDetectedCount: 0,
                    klaviyoDetectedDomains: [],
                    unresolvedDomains: [],
                    notFoundDomains: []
                });
            }

            whereClause += ` AND EXISTS (
                SELECT 1
                FROM contact_instantly_campaigns cic_filter
                WHERE cic_filter.contact_id = c.id
                AND cic_filter.campaign_id = $${paramIndex}
                AND cic_filter.active = TRUE
            )`;
            params.push(sqlInstantlyCampaignId);
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        const parsedKlaviyoListId = parseLeadListId(listId);
        if (listId != null && String(listId).trim() !== '' && !parsedKlaviyoListId) {
            return res.json({
                clientId: clientSlug,
                requestedDomainCount: 0,
                checkedDomainCount: 0,
                skippedAlreadyScoredCount: 0,
                matchedDomainCount: 0,
                matchedContactCount: 0,
                upsertedCount: 0,
                klaviyoDetectedCount: 0,
                klaviyoDetectedDomains: [],
                unresolvedDomains: [],
                notFoundDomains: []
            });
        }
        if (parsedKlaviyoListId) {
            const listRow = await pool.query(
                `SELECT id FROM lead_lists WHERE agency_id = $1 AND client_id = $2 AND id = $3 LIMIT 1`,
                [agencyId, clientId, parsedKlaviyoListId]
            );
            if (!listRow.rows[0]) {
                return res.json({
                    clientId: clientSlug,
                    requestedDomainCount: 0,
                    checkedDomainCount: 0,
                    skippedAlreadyScoredCount: 0,
                    matchedDomainCount: 0,
                    matchedContactCount: 0,
                    upsertedCount: 0,
                    klaviyoDetectedCount: 0,
                    klaviyoDetectedDomains: [],
                    unresolvedDomains: [],
                    notFoundDomains: []
                });
            }
            whereClause += ` AND EXISTS (
                SELECT 1
                FROM lead_list_members llm_filter
                WHERE llm_filter.list_id = $${paramIndex}::bigint
                AND llm_filter.contact_id = c.id
            )`;
            params.push(parsedKlaviyoListId);
            paramIndex++;
            paramsState.paramIndex = paramIndex;
        }

        const requiresKlaviyoCampaignStats = leadFiltersRequireCampaignStats(dynamicFilters);
        const { clauses: dynamicClauses } = buildDynamicLeadFilterClauses(dynamicFilters, paramsState, {
            warmFollowUpInterestValue,
            campaignStatsFromCte: requiresKlaviyoCampaignStats
        });
        const dynamicWhere = joinDynamicClauses(dynamicClauses, dynamicFilters);
        if (dynamicWhere) {
            whereClause += ` AND ${dynamicWhere}`;
        }

        const requiresKlaviyoInsights = leadFiltersRequireInsights(dynamicFilters);
        const domainResult = await pool.query(
            `WITH scoped_companies AS (
                SELECT${dynamicFilters.some((filter) => normalizeOptionalText(filter?.field)?.toLowerCase() === 'store_technology') ? WIDE_COMPANY_COLUMNS : NARROW_COMPANY_COLUMNS}
                FROM companies
                WHERE agency_id = $1
                AND client_id = $2
            ),
            scoped_campaigns AS (
                SELECT
                    id,
                    instantly_campaign_id,
                    name
                FROM instantly_campaigns
                WHERE agency_id = $1
                AND client_id = $2
            )
            ${requiresKlaviyoCampaignStats ? `,
            campaign_stats AS MATERIALIZED (
                SELECT
                    cic.contact_id,
                    COUNT(*)::int AS campaign_count_all_time,
                    COUNT(*) FILTER (WHERE cic.active = TRUE)::int AS campaign_count_active,
                    MAX(cic.added_at) AS last_campaign_added_at,
                    MAX(cic.timestamp_last_reply) AS last_reply_at,
                    BOOL_OR(cic.email_reply_count > 0) AS has_replied,
                    ARRAY_REMOVE(
                        ARRAY_AGG(DISTINCT LOWER(cic.lead_status_label)) FILTER (
                            WHERE cic.active = TRUE
                            AND cic.lead_status_label IS NOT NULL
                        ),
                        NULL
                    ) AS active_lead_status_labels,
                    ARRAY_REMOVE(
                        ARRAY_AGG(DISTINCT LOWER(cic.interest_status_label)) FILTER (
                            WHERE cic.active = TRUE
                            AND cic.interest_status_label IS NOT NULL
                        ),
                        NULL
                    ) AS active_interest_status_labels,
                    ARRAY_REMOVE(
                        ARRAY_AGG(DISTINCT cic.interest_status) FILTER (
                            WHERE cic.active = TRUE
                            AND cic.interest_status IS NOT NULL
                        ),
                        NULL
                    ) AS active_interest_status_values
                FROM contact_instantly_campaigns cic
                JOIN scoped_campaigns sc_scope ON sc_scope.id = cic.campaign_id
                GROUP BY cic.contact_id
            )` : ''}
            ${requiresKlaviyoInsights ? `,
            filter_insights AS (
                SELECT
                    contact_id,
                    uses_klaviyo,
                    uses_shopify,
                    discovery_call_held,
                    annual_revenue_min,
                    annual_revenue_max
                FROM contact_insights
                WHERE agency_id = $1
                AND client_id = $2
            )` : ''}${buildInsightFlagSetCtes(dynamicFilters)}
            SELECT DISTINCT co.domain_normalized AS domain
            FROM contacts c
            JOIN scoped_companies co ON c.company_id = co.id
            ${requiresKlaviyoCampaignStats ? 'LEFT JOIN campaign_stats cs ON cs.contact_id = c.id' : ''}
            ${requiresKlaviyoInsights ? 'LEFT JOIN filter_insights fi ON fi.contact_id = c.id' : ''}
            WHERE ${whereClause}`,
            paramsState.params
        );

        const domains = Array.from(new Set(
            domainResult.rows
                .map((row) => String(row.domain || '').trim())
                .filter(Boolean)
        ));

        const summary = await runKlaviyoInsightsSync({
            agencyId,
            clientSlug,
            domains,
            concurrency,
            onlyNullUsesKlaviyo
        });

        return res.json({
            ...summary,
            queryMatchedDomainCount: domains.length
        });
    } catch (error) {
        console.error('Error running query-based Klaviyo insights sync:', error);
        return res.status(500).json({
            error: error?.message || 'Failed to sync Klaviyo insights for query.'
        });
    }
});

router.post('/leads/:contactId/insights', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const contactId = Number.parseInt(req.params.contactId, 10);

        if (!Number.isInteger(contactId) || contactId <= 0) {
            return res.status(400).json({ error: 'Valid contactId is required.' });
        }

        const annualRevenueText = normalizeOptionalText(req.body?.annualRevenueText);
        const annualRevenueMin = normalizeOptionalNumber(req.body?.annualRevenueMin);
        const annualRevenueMax = normalizeOptionalNumber(req.body?.annualRevenueMax);
        const usesKlaviyo = normalizeOptionalBoolean(req.body?.usesKlaviyo);
        const klaviyoPercent = normalizeOptionalNumber(req.body?.klaviyoPercent);
        const discoveryCallHeld = normalizeOptionalBoolean(req.body?.discoveryCallHeld);
        const lastDiscoveryCallAt = normalizeOptionalTimestamp(req.body?.lastDiscoveryCallAt);
        const source = normalizeOptionalText(req.body?.source);
        const notes = normalizeOptionalText(req.body?.notes);
        const attributes = normalizeOptionalObject(req.body?.attributes);
        const sourcePayload = normalizeOptionalObject(req.body?.sourcePayload);

        const result = await pool.query(
            `INSERT INTO contact_insights (
                contact_id,
                agency_id,
                client_id,
                annual_revenue_text,
                annual_revenue_min,
                annual_revenue_max,
                uses_klaviyo,
                klaviyo_percent,
                discovery_call_held,
                last_discovery_call_at,
                source,
                notes,
                attributes,
                source_payload
            )
            SELECT
                c.id,
                c.agency_id,
                co.client_id,
                COALESCE($3, NULL),
                COALESCE($4, NULL),
                COALESCE($5, NULL),
                COALESCE($6, NULL),
                COALESCE($7, NULL),
                COALESCE($8, NULL),
                COALESCE($9, NULL),
                COALESCE($10, NULL),
                COALESCE($11, NULL),
                COALESCE($12::jsonb, '{}'::jsonb),
                COALESCE($13::jsonb, '{}'::jsonb)
            FROM contacts c
            JOIN companies co ON co.id = c.company_id
            WHERE c.id = $1
            AND c.agency_id = $2
            ON CONFLICT (contact_id)
            DO UPDATE SET
                annual_revenue_text = COALESCE(EXCLUDED.annual_revenue_text, contact_insights.annual_revenue_text),
                annual_revenue_min = COALESCE(EXCLUDED.annual_revenue_min, contact_insights.annual_revenue_min),
                annual_revenue_max = COALESCE(EXCLUDED.annual_revenue_max, contact_insights.annual_revenue_max),
                uses_klaviyo = COALESCE(EXCLUDED.uses_klaviyo, contact_insights.uses_klaviyo),
                klaviyo_percent = COALESCE(EXCLUDED.klaviyo_percent, contact_insights.klaviyo_percent),
                discovery_call_held = COALESCE(EXCLUDED.discovery_call_held, contact_insights.discovery_call_held),
                last_discovery_call_at = COALESCE(EXCLUDED.last_discovery_call_at, contact_insights.last_discovery_call_at),
                source = COALESCE(EXCLUDED.source, contact_insights.source),
                notes = COALESCE(EXCLUDED.notes, contact_insights.notes),
                attributes = CASE
                    WHEN EXCLUDED.attributes = '{}'::jsonb THEN contact_insights.attributes
                    ELSE EXCLUDED.attributes
                END,
                source_payload = CASE
                    WHEN EXCLUDED.source_payload = '{}'::jsonb THEN contact_insights.source_payload
                    ELSE EXCLUDED.source_payload
                END,
                updated_at = NOW()
            RETURNING *`,
            [
                contactId,
                agencyId,
                annualRevenueText,
                annualRevenueMin,
                annualRevenueMax,
                usesKlaviyo,
                klaviyoPercent,
                discoveryCallHeld,
                lastDiscoveryCallAt,
                source,
                notes,
                attributes ? JSON.stringify(attributes) : null,
                sourcePayload ? JSON.stringify(sourcePayload) : null
            ]
        );

        if (!result.rowCount) {
            return res.status(404).json({ error: 'Lead not found for this agency.' });
        }

        res.json({ insight: result.rows[0] });
    } catch (error) {
        console.error('Error upserting lead insights:', error);
        res.status(500).json({ error: 'Failed to save lead insights' });
    }
});

/**
 * POST /leads/verification-import/preview
 *
 * Parse an uploaded CSV and return its headers + first 5 data rows so the
 * frontend can let the user map columns before committing the import.
 *
 * Body: multipart/form-data  file=<csv>
 */
router.post('/leads/verification-import/preview', verifyFirebaseToken, uploadVerification.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'CSV file is required.' });
        }
        const rows = await parseCsvBuffer(req.file.buffer);
        if (rows.length === 0) {
            return res.status(400).json({ error: 'CSV file is empty or contains no data rows.' });
        }
        const headers = Object.keys(rows[0]);
        const previewRows = rows.slice(0, 5);
        return res.json({ headers, previewRows, totalRows: rows.length });
    } catch (error) {
        console.error('Error parsing CSV for verification preview:', error);
        return res.status(400).json({ error: error?.message || 'Failed to parse CSV.' });
    }
});

/**
 * POST /leads/verification-import
 *
 * Update email_status and email_verify_completed_at for contacts matched by email.
 * Only updates contacts that belong to the authenticated agency + client.
 *
 * Body: multipart/form-data
 *   file          – CSV file
 *   clientId      – client slug (required)
 *   emailColumn   – CSV column name whose value is the email address (required)
 *   statusColumn  – CSV column name whose value is the email status  (required)
 *   verifiedAtColumn – CSV column name whose value is an ISO date for email_verify_completed_at (optional)
 */
router.post('/leads/verification-import', verifyFirebaseToken, uploadVerification.single('file'), async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = normalizeOptionalText(req.body?.clientId);
        const emailColumn = normalizeOptionalText(req.body?.emailColumn);
        const statusColumn = normalizeOptionalText(req.body?.statusColumn);
        const verifiedAtColumn = normalizeOptionalText(req.body?.verifiedAtColumn) || null;

        if (!clientSlug) return res.status(400).json({ error: 'clientId is required.' });
        if (!emailColumn) return res.status(400).json({ error: 'emailColumn is required.' });
        if (!statusColumn) return res.status(400).json({ error: 'statusColumn is required.' });
        if (!req.file) return res.status(400).json({ error: 'CSV file is required.' });

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);
        const rows = await parseCsvBuffer(req.file.buffer);
        if (rows.length === 0) {
            return res.status(400).json({ error: 'CSV file is empty or contains no data rows.' });
        }
        if (rows.length > 50000) {
            return res.status(400).json({ error: 'CSV exceeds 50 000 row limit. Split the file and re-upload.' });
        }

        const defaultVerifiedAt = new Date().toISOString();
        let totalRows = rows.length;
        let matched = 0;
        let skipped = 0;
        let notFound = 0;

        const BATCH = 500;
        for (let i = 0; i < rows.length; i += BATCH) {
            const batch = rows.slice(i, i + BATCH);

            // Build arrays for a single multi-row UPDATE
            const emails = [];
            const statuses = [];
            const verifiedAts = [];

            for (const row of batch) {
                const email = String(row[emailColumn] || '').trim().toLowerCase();
                const rawStatus = String(row[statusColumn] || '').trim();
                if (!email || !rawStatus) { skipped++; continue; }

                const normalizedStatus = leadsService.normalizeEmailStatus(rawStatus);
                if (!normalizedStatus) { skipped++; continue; }

                let effectiveVerifiedAt = defaultVerifiedAt;
                if (verifiedAtColumn && row[verifiedAtColumn]) {
                    const parsed = normalizeOptionalTimestamp(String(row[verifiedAtColumn]).trim());
                    if (parsed) effectiveVerifiedAt = parsed;
                }

                emails.push(email);
                statuses.push(normalizedStatus);
                verifiedAts.push(effectiveVerifiedAt);
            }

            if (emails.length === 0) continue;

            // Bulk UPDATE via unnest
            const result = await pool.query(
                `UPDATE contacts AS c
                 SET
                     email_status              = v.new_status,
                     email_verify_completed_at = v.new_verified_at::timestamptz,
                     updated_at       = NOW()
                 FROM (
                     SELECT
                         UNNEST($1::text[]) AS email_lower,
                         UNNEST($2::text[]) AS new_status,
                         UNNEST($3::text[]) AS new_verified_at
                 ) AS v
                 WHERE c.agency_id = $4
                   AND c.client_id = $5
                   AND c.email IS NOT NULL
                   AND LOWER(c.email) = v.email_lower`,
                [emails, statuses, verifiedAts, agencyId, clientId]
            );

            matched += emails.length;
            notFound += emails.length - (result.rowCount || 0);
        }

        return res.json({
            totalRows,
            matched,
            updated: matched - notFound,
            skipped,
            notFound,
        });
    } catch (error) {
        console.error('Error running verification import:', error);
        return res.status(500).json({ error: error?.message || 'Failed to import verification CSV.' });
    }
});

/**
 * POST /leads/delete
 *
 * Delete contacts (leads) for a client, either by explicit IDs or by current list filters.
 *
 * Request body:
 *   - clientId: Client slug (required)
 *   - contactIds: Array of contact IDs to delete
 *   - selectAllMatching: When true, delete all contacts matching `query`
 *   - query: Same filter shape as GET /leads query params / Klaviyo query body
 *
 * Authorization: Bearer <idToken> (required)
 */
router.post('/leads/delete', verifyFirebaseToken, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const clientSlug = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
        const selectAllMatching = req.body?.selectAllMatching === true;
        const contactIds = Array.isArray(req.body?.contactIds) ? req.body.contactIds : [];
        const queryInput = req.body?.query && typeof req.body.query === 'object' ? req.body.query : {};

        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId is required.' });
        }

        if (!selectAllMatching && contactIds.length === 0) {
            return res.status(400).json({ error: 'contactIds or selectAllMatching is required.' });
        }

        if (selectAllMatching && contactIds.length > 0) {
            return res.status(400).json({ error: 'Provide either contactIds or selectAllMatching, not both.' });
        }

        const clientId = await queries.getOrCreateClient(agencyId, clientSlug);

        if (selectAllMatching) {
            const filterContext = await buildLeadListFilterContext(agencyId, clientId, queryInput);
            if (filterContext.emptyResult) {
                return res.json({
                    deletedCount: 0,
                    deletedIds: [],
                    deletedCompanyCount: 0,
                    method: 'query'
                });
            }

            const result = await leadsService.deleteContactsForClient(agencyId, clientId, {
                filterContext
            });
            return res.json({
                ...result,
                method: 'query'
            });
        }

        const MAX_IDS = 5000;
        if (contactIds.length > MAX_IDS) {
            return res.status(400).json({ error: `Cannot delete more than ${MAX_IDS.toLocaleString()} leads at once.` });
        }

        const result = await leadsService.deleteContactsForClient(agencyId, clientId, { contactIds });
        return res.json({
            ...result,
            method: 'contact_ids'
        });
    } catch (error) {
        console.error('Error deleting leads:', error);
        res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to delete leads' });
    }
});

export default router;
