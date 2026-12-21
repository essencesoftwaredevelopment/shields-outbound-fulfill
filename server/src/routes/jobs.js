/**
 * Jobs API endpoints (Pipeline orchestration)
 *
 * Jobs API — pipeline orchestration backed by PostgreSQL (jobs, job_queue, contacts).
 * agency_id is the legacy tenant id resolved from Supabase Auth via agency_auth_map.
 */

import express from 'express';
import multer from 'multer';
import fs from 'fs';
import {
    buildUnifiedRowsFromDb,
    listUnifiedRowsFromDb,
    countUnifiedRowsByEmailStatus,
    filterUnifiedRowsByEmailStatus,
    formatUnifiedCsvLine,
    getUnifiedRowHeaders,
    jobRanStoreCheck,
    isShoppingAuditJobById,
    jobRanMetaAds,
    shoppingAuditFromJobRow,
    getJobById,
    jobHasRemainingPipelineWork,
    jobRowToState,
    setActiveJob,
    updateJobControl,
    updateActiveJobStatus,
    listJobOverviewsForClient,
    getActiveJobForClient,
    deleteJobFromDb,
    clearActiveJobForClient,
} from '../services/db/jobs.js';
import { getAgencySettings, apiKeysFromSettings, hasShoppingAuditFeature } from '../services/db/agencySettings.js';
import { resolveAgencyId } from '../utils/bearerAuth.js';
import { agencyFromRequest, clientContextFromRequest } from '../utils/requestContext.js';
import { writeJobControl } from '../services/jobControl.js';
import { TMP_ROOT } from '../config/paths.js';
import { resolveJobPaths } from '../services/jobPipeline.js';
import { attachCampaignToLeads, incrementCampaignLeadCount } from '../services/leads.js';
import { createJobRecord, jobs, logJob, markCancelled, markPaused, markResumed, serializeJob } from '../services/jobPipeline.js';
import {
    INSTANTLY_UPLOAD_BATCH_SIZE,
    buildInstantlyLead,
    addLeadsToInstantlyCampaign,
    getSqlCampaignId,
    trackContactsInCampaign
} from '../services/instantlyUpload.js';
import { getOrCreateClient, getClientRowBySlug, resolveClientRow } from '../services/db/queries.js';
import { pool } from '../config/db.js';
import { jobHasNoLeads, listJobDomainRows } from '../services/db/jobDomainRows.js';
import { runPersonalizerPipeline } from '../services/personalizerPipeline.js';
import path from 'path';
import { deleteQueueJob, enqueuePipelineJob, getQueueJob, getRunnerRecord, setQueueStatus, updateQueueControl } from '../services/jobQueue.js';
import { dispatchEnrichmentJob } from '../enrichment/dispatch.js';
import { clearWorkflowRunId, forceCompleteJob } from '../enrichment/persist.js';
import { resolveExecutionRunner } from '../enrichment/executionRunner.js';
import { sanitizeMetaAdsInput } from '../enrichment/metaAdsOptions.js';
import { sanitizeStoreQualifyInput } from '../enrichment/storeQualifyOptions.js';
import { sanitizeOnlyStage, onlyStageJobOptions } from '../enrichment/onlyStage.js';
import { queryFilteredLeadSeedRows } from './leads.js';

async function enrichJobWithQueueRuntime(jobState, jobId) {
    if (!jobState || !jobId) return jobState;
    const row = await getRunnerRecord(jobId);
    if (!row) {
        return { ...jobState, queueStatus: null, workerActive: false };
    }
    const workerActive = row.runner_pid != null && row.status === 'running';
    const queueStatus = jobState.paused && row.status === 'running' ? 'paused' : row.status;
    return {
        ...jobState,
        queueStatus,
        workerActive
    };
}
import { forceTerminateRunner } from '../services/jobRunner.js';
import { normalizeDomain } from '../utils/domain.js';
import { chunkList, collectExistingDomains, collectNotRunDomains, summarizeDomains } from '../services/domainLookup.js';
import OpenAI from 'openai';

const router = express.Router();
const personalizerStatusById = new Map();

function readPersonalizerStatus(jobId) {
    const cached = personalizerStatusById.get(jobId);
    if (cached) return cached;
    const statusPath = path.join(TMP_ROOT, 'jobs', jobId, 'status.json');
    if (!fs.existsSync(statusPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    } catch {
        return null;
    }
}

function writePersonalizerStatus(jobId, patch) {
    const base = readPersonalizerStatus(jobId) || {
        id: jobId,
        status: 'running',
        stages: {
            shopifyDetection: { status: 'pending' },
            klaviyoDetection: { status: 'pending' },
            productFetch: { status: 'pending' },
            personalization: { status: 'pending' }
        },
        result: null,
        error: null
    };
    const next = {
        ...base,
        ...patch,
        stages: { ...base.stages, ...(patch.stages || {}) },
        updatedAt: new Date().toISOString()
    };
    personalizerStatusById.set(jobId, next);
    const statusPath = path.join(TMP_ROOT, 'jobs', jobId, 'status.json');
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    fs.writeFileSync(statusPath, JSON.stringify(next));
    return next;
}

const PERSONALIZATION_FIRST_LINE_PROMPT = ({ domain, productList, variantNumber }) => `You are analyzing multiple products from a Shopify store (domain: ${domain}).

Your task:
1. Review all products below.
2. Choose the ONE product most likely to be:
   - currently live and available
   - a real consumer product, not a test item, gift card, SKU dump, placeholder, or broken title
   - representative of the store
3. Generate one personalized first line based only on that chosen product.

First-line rules:
- Exact structure: "I was taking a look at the {natural product name} and {brief, specific observation}!"
- One sentence only
- Sound like one real person writing to one real person
- Keep it short, natural, and believable
- Prefer about 12 to 20 words total
- Use active voice
- The line must not imply I bought, used, touched, smelled, wore, tasted, or tried the product
- Base the observation only on things that could reasonably be noticed from the product title, description, or images
- The sentence must be grammatically complete and natural, with no missing words

Product name rules:
- Shorten the product name so it sounds natural in a cold opener
- Prefer the simplest natural version that still clearly identifies the product
- Do not invent, merge, rename, or alter key words from the original product name
- If shortening creates ambiguity or changes meaning, keep the clearer original words
- Drop promo words such as "NEW", "EXCLUSIVE", "BESTSELLER", "LIMITED", "FREE", "SALE"
- Drop bundle language, pack-size language, and extra descriptors unless essential
- Drop brand prefixes or sub-brands unless they help the name sound more natural
- Rewrite into normal sentence case when needed
- Use normal sentence case in the final line, not title case
- Prefer roughly 2 to 6 words for the product name inside the first line

Observation rules:
- The observation must read like a compliment, not a catalog description
- The observation must be a complete natural-language phrase, not a fragment
- The observation must include a natural verb such as "looks", "has", or "catches the light"
- Use only one concrete visual observation
- Prefer one specific visual anchor, such as:
  - a color
  - a print or pattern
  - a finish
  - a shape
  - packaging design
  - a visible material detail
  - one obvious visual contrast or standout element
- Prefer a specific detail over a broad adjective
- Prefer observations phrased with "looks" or "catches the light" over "it has"
- The compliment should sound casually human, not like a product review, merchandiser note, or catalog line
- If several possible compliments are similar, choose the one that sounds most distinctive and least generic
- Use "catches the light" only for surfaces where that would sound natural, such as metal, gloss, glass, polished finishes, or jewelry

Avoid:
- "We were taking a look"
- sentence fragments like "a hand-polished wire frame"
- copied product attributes pasted as compliments
- all-caps product names or robotic title casing
- altered names that do not clearly match the original title
- repeating descriptive words from the title unless they become a natural visual observation
- feature/spec descriptions such as pack size, number of pieces, included items, material composition, measurements, or construction details
- neutral summaries like "it has X and Y"
- analytic or merchandiser phrasing like "compact format", "tablet form", "neatly arranged", "individual sachets", "lineup", or "themed packaging"
- phrases like "in the photos", "on the page", or "in the images"
- repetitive default phrasing across outputs, especially "catches the eye" or "really stands out"
- any wording that implies physical experience, such as "feels", "smells", "tastes", "fits", "wears", "holds", or "in your hand"
- functional claims
- overly polished wording like "richly saturated", "delightfully playful", "playfully wild", or "perfectly toasted"
- marketing language, clichés, hype, or jargon
- generic praise like "craftsmanship really stands out", "high quality", "game changer", "amazing value"
- weak adjectives like "beautiful", "nice", "lovely", "inviting", "pretty", "amazing", "adorable", or "stunning" unless tied to one specific visual detail
- made-up personal scenarios
- mentioning friends, family, partners, roommates, gifts, workouts, hikes, weekends, or lifestyle assumptions
- recency phrasing like "launched recently" or "earlier this summer" unless clearly essential to the title
- multiple observations in one line

If the product list is mostly junk, duplicate filler, test products, gift cards, SKUs, or unusable titles, return: "invalid"

Products to choose from:
${productList}

Output format (JSON):
{
  "first_line": "..."
}`;

function stripHtmlForPrompt(html = '') {
    return String(html || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeShopifyDomain(input = '') {
    const raw = String(input || '').trim().toLowerCase();
    if (!raw) return '';
    const withoutProtocol = raw.replace(/^https?:\/\//, '');
    return withoutProtocol.replace(/^www\./, '').split('/')[0].split('?')[0];
}

async function fetchShopifyProductList(domain, limit = 20) {
    const normalizedDomain = normalizeShopifyDomain(domain);
    if (!normalizedDomain) {
        throw new Error('Invalid domain.');
    }

    const response = await fetch(`https://${normalizedDomain}/products.json?limit=${limit}`);
    if (!response.ok) {
        throw new Error(`Failed to fetch products.json (HTTP ${response.status}).`);
    }

    const payload = await response.json();
    const products = Array.isArray(payload?.products) ? payload.products : [];
    if (!products.length) {
        throw new Error('No Shopify products returned for this domain.');
    }

    const lines = products.map((product, index) => {
        const title = String(product?.title || '').trim() || '[No title]';
        const bodyText = stripHtmlForPrompt(product?.body_html || '').slice(0, 300);
        const tags = String(product?.tags || '').trim();
        const status = String(product?.status || '').trim() || 'unknown';
        const publishedAt = String(product?.published_at || '').trim() || 'N/A';
        const variantCount = Array.isArray(product?.variants) ? product.variants.length : 0;

        return `${index + 1}. Title: ${title}
Description: ${bodyText || 'N/A'}
Tags: ${tags || 'N/A'}
Status: ${status}
Published At: ${publishedAt}
Variants: ${variantCount}`;
    });

    return {
        normalizedDomain,
        productCount: products.length,
        productList: lines.join('\n\n')
    };
}

function parseFirstLinesFromModelOutput(raw = '') {
    const text = String(raw || '').trim();
    if (!text) return null;

    const fencedMatch = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    const candidate = (fencedMatch ? fencedMatch[1] : text).trim();

    try {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed)) {
            const values = parsed
                .filter((item) => typeof item === 'string')
                .map((item) => item.trim())
                .filter(Boolean);
            return values.length ? values : null;
        }
        if (typeof parsed === 'string') {
            const value = parsed.trim();
            return value ? [value] : null;
        }
        if (parsed && Array.isArray(parsed.first_lines)) {
            const values = parsed.first_lines
                .filter((item) => typeof item === 'string')
                .map((item) => item.trim())
                .filter(Boolean);
            return values.length ? values : null;
        }
        if (parsed && typeof parsed.first_line === 'string') {
            const value = parsed.first_line.trim();
            return value ? [value] : null;
        }
    } catch {
        // Fall through to non-JSON handling.
    }

    if (/^"?invalid"?$/i.test(candidate)) {
        return ['invalid'];
    }

    return null;
}

function buildQueuePayload(job) {
    return {
        id: job.id,
        fileName: job.fileName,
        createdAt: job.createdAt,
        dedupeStrategy: job.dedupeStrategy,
        pipelineMode: job.pipelineMode || 'standard',
        sqlClientId: job.sqlClientId,
        skipFounderFinder: !!job.skipFounderFinder,
        skipEmailFinder: !!job.skipEmailFinder,
        skipVerification: !!job.skipVerification,
        skipDomainCheck: !!job.skipDomainCheck,
        findFounder: job.findFounder !== false,
        industry: job.industry || null,
        nicheId: job.nicheId || null,
        nicheLabel: job.nicheLabel || null,
        personalizeFirstLine: !!job.personalizeFirstLine,
        productPromptVersion: job.productPromptVersion || 'old',
        productPromptProducts: Number.isFinite(job.productPromptProducts) ? job.productPromptProducts : 3,
        emailVerificationProvider: job.emailVerificationProvider || 'trykitt',
        columnMapping: job.columnMapping || { domain: 'domain', founder: '', email: '' },
        dedupeStats: job.dedupeStats || null,
        cost: typeof job.cost === 'number' ? job.cost : 0,
        stages: job.stages || null,
        filteredPath: job.paths?.filtered || null,
        // Omit default — dispatchEnrichmentJob resolves runner from env/agency via resolveExecutionRunner.
        ...(job.executionRunner || job.options?.executionRunner
            ? { executionRunner: job.executionRunner || job.options.executionRunner }
            : {})
    };
}

async function verifyQueuedJobOwnership({ jobId, uid, clientId }) {
    const queueJob = await getQueueJob(jobId);
    if (!queueJob) return { queueJob: null, error: 'Job not found.' };
    if (queueJob.uid !== uid || queueJob.clientId !== clientId) {
        return { queueJob: null, error: 'Unauthorized.' };
    }
    return { queueJob, error: null };
}

function initialStageState() {
    return {
        status: 'pending',
        startedAt: null,
        completedAt: null,
        summary: null,
        error: null,
        progress: null
    };
}

function buildStages(rawStages = null) {
    const stageKeys = ['domainPrep', 'founders', 'emailDiscovery', 'verification', 'personalization'];
    const stages = {};
    for (const key of stageKeys) {
        stages[key] = {
            ...initialStageState(),
            ...(rawStages?.[key] || {})
        };
    }
    return stages;
}

async function loadApiKeys(uid) {
    const settings = await getAgencySettings(uid);
    if (!settings) {
        throw new Error(`Agency settings not found for ${uid}`);
    }
    const keys = apiKeysFromSettings(settings);
    keys.kitt = settings.trykitt_key || '';
    return keys;
}

const upload = multer({
    storage: multer.memoryStorage(),
    // Domain lists of 20–50k rows with extra columns clear 10MB easily.
    limits: { fileSize: 50 * 1024 * 1024 }
});

const uploadFields = upload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'idToken', maxCount: 1 },
    { name: 'clientId', maxCount: 1 },
    { name: 'nicheId', maxCount: 1 },
    { name: 'nicheLabel', maxCount: 1 },
    { name: 'skipFounderFinder', maxCount: 1 },
    { name: 'skipEmailFinder', maxCount: 1 },
    { name: 'skipVerification', maxCount: 1 },
    { name: 'skipDomainCheck', maxCount: 1 },
    { name: 'industry', maxCount: 1 },
    { name: 'personalizeFirstLine', maxCount: 1 },
    { name: 'productPromptVersion', maxCount: 1 },
    { name: 'productPromptProducts', maxCount: 1 },
    { name: 'domainColumn', maxCount: 1 },
    { name: 'founderColumn', maxCount: 1 },
    { name: 'emailColumn', maxCount: 1 }
]);

// Get CSV preview for column mapping
router.post('/jobs/:id/csv-preview', async (req, res) => {
    try {
        const { clientId, emailStatusInclude } = req.body || {};
        const includeValid = emailStatusInclude?.includeValid !== false;
        const includeRisky = emailStatusInclude?.includeRisky !== false;
        const jobId = req.params.id;

        if (!clientId) return res.status(400).json({ error: 'Missing client ID.' });
        if (!jobId) return res.status(400).json({ error: 'Missing job ID.' });
        if (!includeValid && !includeRisky) {
            return res.status(400).json({ error: 'Select at least one email status to preview.' });
        }

        await agencyFromRequest(req);

        const allEligible = await buildUnifiedRowsFromDb(jobId, 'valid', { includeValid: true, includeRisky: true });
        if (!allEligible.length) {
            return res.status(404).json({ error: 'No verified leads available for upload.' });
        }

        const emailStatusCounts = countUnifiedRowsByEmailStatus(allEligible);
        const unified = filterUnifiedRowsByEmailStatus(allEligible, { includeValid, includeRisky });
        if (!unified.length) {
            return res.status(404).json({ error: 'No leads match the selected email statuses.' });
        }

        const allKeys = new Set();
        unified.forEach((row) => Object.keys(row).forEach((k) => allKeys.add(k)));
        const headers = Array.from(allKeys);
        const previewRows = unified.slice(0, 100);

        res.json({
            headers,
            previewRows,
            emailStatusCounts,
            uploadTotal: unified.length
        });
    } catch (error) {
        console.error('CSV preview error:', error);
        res.status(500).json({ error: 'Failed to load CSV preview.' });
    }
});

router.get('/jobs/:id/leads-preview', async (req, res) => {
    try {
        const jobId = req.params.id;
        const clientSlug = (req.query.clientId || '').toString().trim();
        const scopeParam = (req.query.scope || 'all').toString();
        const scope = scopeParam === 'valid' ? 'valid' : 'all';
        const limit = req.query.limit;
        const offset = req.query.offset;

        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId parameter is required' });
        }

        const agencyId = await agencyFromRequest(req);
        const row = await getJobById(jobId, agencyId);
        if (!row) {
            return res.status(404).json({ error: 'Job not found' });
        }

        const includeValid = req.query.includeValid !== 'false';
        const includeRisky = req.query.includeRisky !== 'false';
        const options = scope === 'valid' ? { includeValid, includeRisky } : {};
        const shoppingAudit = shoppingAuditFromJobRow(row);
        const storeCheck = await jobRanStoreCheck(jobId);
        const result = await listUnifiedRowsFromDb(jobId, {
            scope,
            limit,
            offset,
            shoppingAudit,
            storeCheck,
            sortByCompleteness: true,
            ...options
        });
        // A job that ran no founder or email stage has no leads: list its stores.
        if (!result.total && scope === 'all' && await jobHasNoLeads(jobId)) {
            return res.json(await listJobDomainRows(jobId, {
                shoppingAudit,
                metaAds: result.metaAds,
                storeCheck,
                limit: limit ?? 100,
                offset
            }));
        }

        res.json(result);
    } catch (error) {
        console.error('Job leads preview error:', error);
        res.status(500).json({ error: 'Failed to load job leads preview.' });
    }
});

/** Max domains a filtered-leads job may seed (fat-finger guard; filters are the real cap). */
const LEAD_FILTER_JOB_MAX_DOMAINS = 200000;

function sanitizeLeadFilterInput(rawLeadFilter) {
    if (!rawLeadFilter || typeof rawLeadFilter !== 'object' || Array.isArray(rawLeadFilter)) return null;
    const search = typeof rawLeadFilter.search === 'string' ? rawLeadFilter.search.trim() : '';
    const instantlyCampaignId = typeof rawLeadFilter.instantlyCampaignId === 'string'
        ? rawLeadFilter.instantlyCampaignId.trim()
        : '';
    const listId = typeof rawLeadFilter.listId === 'string'
        ? rawLeadFilter.listId.trim()
        : (rawLeadFilter.listId != null ? String(rawLeadFilter.listId).trim() : '');
    const filters = rawLeadFilter.filters && typeof rawLeadFilter.filters === 'object'
        ? rawLeadFilter.filters
        : undefined;
    const parsedRowLimit = Number.parseInt(rawLeadFilter.rowLimit, 10);
    const rowLimit = Number.isInteger(parsedRowLimit) && parsedRowLimit > 0 ? parsedRowLimit : null;
    return {
        ...(search ? { search } : {}),
        ...(instantlyCampaignId ? { instantlyCampaignId } : {}),
        ...(listId ? { listId } : {}),
        ...(filters ? { filters } : {}),
        ...(rowLimit ? { rowLimit } : {})
    };
}

/**
 * Mid-run Instantly auto-add settings from the enrichment wizard. Arrives as a
 * JSON string on multipart CSV uploads and as an object on filtered jobs.
 * Returns null when absent or unusable (no campaign / no email mapping).
 */
function sanitizeAutoInstantlyInput(raw) {
    let value = raw;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const campaignId = typeof value.campaignId === 'string' ? value.campaignId.trim() : '';
    if (!campaignId) return null;

    const columnMapping = {};
    for (const [field, mapping] of Object.entries(value.columnMapping || {})) {
        const column = typeof mapping?.column === 'string' ? mapping.column.trim() : '';
        if (column && !mapping?.isCustom) columnMapping[field] = { column, isCustom: false };
    }
    if (!columnMapping.email) return null;

    const customVariables = (Array.isArray(value.customVariables) ? value.customVariables : [])
        .map((cv) => ({
            name: typeof cv?.name === 'string' ? cv.name.trim() : '',
            column: typeof cv?.column === 'string' ? cv.column.trim() : ''
        }))
        .filter((cv) => cv.name && cv.column);

    const includeValid = value.includeValid !== false;
    const includeRisky = value.includeRisky === true;
    if (!includeValid && !includeRisky) return null;

    return {
        campaignId,
        campaignName: typeof value.campaignName === 'string' ? value.campaignName.trim().slice(0, 200) : '',
        columnMapping,
        customVariables,
        skipOptions: {
            skip_if_in_workspace: !!value.skipOptions?.skip_if_in_workspace,
            skip_if_in_campaign: !!value.skipOptions?.skip_if_in_campaign,
            skip_if_in_list: !!value.skipOptions?.skip_if_in_list
        },
        includeValid,
        includeRisky,
        requireFirstLine: value.requireFirstLine !== false
    };
}

router.post('/jobs', uploadFields, async (req, res) => {
    try {
        const hasFile = Boolean(req.files?.file && req.files.file[0]);
        const leadFilter = hasFile ? null : sanitizeLeadFilterInput(req.body?.leadFilter);
        if (!hasFile && !leadFilter) {
            return res.status(400).json({ error: 'Missing CSV file upload.' });
        }

        const uid = await agencyFromRequest(req);
        const settings = await getAgencySettings(uid);
        const apiKeys = apiKeysFromSettings(settings);
        apiKeys.kitt = settings?.trykitt_key || '';
        const emailVerificationProvider = settings?.email_verification_provider || 'trykitt';

        // One-step run (enrichment/onlyStage.js). An unknown step is refused:
        // falling back to a full run is exactly what the user asked not to get.
        const onlyStage = sanitizeOnlyStage(req.body?.onlyStage);
        if (req.body?.onlyStage && !onlyStage) {
            return res.status(400).json({ error: 'Unknown step for a one-step run.' });
        }
        if (onlyStage && resolveExecutionRunner({ settings }) !== 'vercel') {
            return res.status(400).json({ error: 'One-step runs use the Vercel workflow runner, which is off for this agency.' });
        }
        if (onlyStage === 'verification' && emailVerificationProvider === 'self_hosted') {
            return res.status(400).json({ error: 'The self-hosted provider verifies while finding emails, so verification cannot run on its own.' });
        }

        // Meta ad count (stages/metaAdsBatch.js). Ads-only runs skip every lead
        // stage, so they need neither OpenAI/Serper nor TryKitt.
        const metaAds = onlyStage ? null : sanitizeMetaAdsInput(req.body?.metaAds);
        const adsOnly = metaAds?.only === true;
        if (metaAds) {
            if (!apiKeys.contextDev) {
                return res.status(400).json({ error: 'Add your Context.dev API key in the API Vault to count Meta ads.' });
            }
            if (resolveExecutionRunner({ settings }) !== 'vercel') {
                return res.status(400).json({ error: 'Meta ad counts run on the Vercel workflow runner, which is off for this agency.' });
            }
        }

        // Store qualification (stages/qualifyBatch.js): judges each store before
        // founder lookup. Ads-only runs have no lead stage to protect.
        const storeQualify = adsOnly ? null : sanitizeStoreQualifyInput(req.body?.storeQualify);
        if (storeQualify && resolveExecutionRunner({ settings }) !== 'vercel') {
            return res.status(400).json({ error: 'Store qualification runs on the Vercel workflow runner, which is off for this agency.' });
        }

        if (!adsOnly && (!apiKeys.openai || !apiKeys.serper)) {
            return res.status(400).json({ error: 'Missing required API keys (OpenAI, Serper) in agency settings.' });
        }
        if (!adsOnly && emailVerificationProvider === 'trykitt' && !apiKeys.kitt) {
            return res.status(400).json({ error: 'Missing Kitt API key for TryKitt provider.' });
        }

        const file = hasFile ? req.files.file[0] : null;
        const clientSlug = (req.body.clientId || '').toString().trim();
        const sqlClientId = await getOrCreateClient(uid, clientSlug);

        // Filtered-leads jobs re-process rows that by definition already exist;
        // 'skip' would silently no-op the entire job.
        // Ads-only runs count every domain in the file, including ones already
        // enriched, so nothing may be deduped away.
        const dedupeStrategy = leadFilter || adsOnly || onlyStage ? 'include' : (req.body.dedupeStrategy || 'skip').toString();
        const rawSkipFounder = String(req.body.skipFounderFinder || '').toLowerCase() === 'true';
        const rawFindFounder = String(req.body.findFounder ?? 'true').toLowerCase() !== 'false';
        const skipFounderFinder = adsOnly || rawSkipFounder || !rawFindFounder;
        const industry = (req.body.industry || req.body.nicheId || '').toString().trim();
        const nicheId = (req.body.nicheId || '').toString().trim();
        const nicheLabel = (req.body.nicheLabel || '').toString().trim();
        let personalizeFirstLine = String(req.body.personalizeFirstLine || '').toLowerCase() === 'true';
        const productPromptVersionRaw = (req.body.productPromptVersion || '').toString().trim().toLowerCase();
        const productPromptVersion = productPromptVersionRaw === 'new_gpt5mini' ? 'new_gpt5mini' : 'old';
        const productPromptProductsParsed = parseInt(req.body.productPromptProducts || '3', 10);
        const productPromptProducts = Number.isFinite(productPromptProductsParsed)
            ? Math.max(1, Math.min(productPromptProductsParsed, 5))
            : 3;
        let skipVerification = String(req.body.skipVerification || '').toLowerCase() === 'true';
        if (emailVerificationProvider === 'self_hosted' || adsOnly) skipVerification = true;
        // File uploads: "Find Email" left unticked means no lookups. Without this the
        // stage still ran for stores that already had a founder name on file from an
        // earlier job. Filtered-leads jobs choose per stage and send skipEmailFinder.
        const findEmailOff = !leadFilter && String(req.body.findEmail ?? 'true').toLowerCase() === 'false';
        const skipEmailFinder = adsOnly || findEmailOff || String(req.body.skipEmailFinder || '').toLowerCase() === 'true';
        const skipDomainCheck = String(req.body.skipDomainCheck || '').toLowerCase() === 'true';
        const pipelineModeRaw = String(req.body.pipelineMode || 'standard').trim().toLowerCase();
        const pipelineMode = pipelineModeRaw === 'shopping_audit' && !adsOnly && !onlyStage ? 'shopping_audit' : 'standard';
        if (pipelineMode === 'shopping_audit' && !hasShoppingAuditFeature(settings)) {
            return res.status(403).json({ error: 'Shopping audit pipeline is not enabled for this agency.' });
        }
        // Shopping audit does not run first-line personalization.
        if (pipelineMode === 'shopping_audit' || adsOnly) personalizeFirstLine = false;

        let seedEntries = null;
        let jobFileName = file?.originalname || null;
        if (leadFilter) {
            const seedRows = await queryFilteredLeadSeedRows(uid, sqlClientId, leadFilter, {
                rowLimit: Math.min(leadFilter.rowLimit || LEAD_FILTER_JOB_MAX_DOMAINS, LEAD_FILTER_JOB_MAX_DOMAINS)
            });
            if (!seedRows.length) {
                return res.status(400).json({ error: 'No leads match the current filter.' });
            }
            // raw_row carries existing values for visibility/debugging, but the
            // column mapping deliberately leaves founder/email unmapped: a mapped
            // column with an empty value flags the row founderExcluded /
            // out-of-cohort (see computeCohortMeta), which would silently drop
            // every lead missing that value. Stage toggles + 'include' queues
            // already scope re-runs correctly.
            // The existing name is kept under its own key, NOT `founder_name`: the
            // "use existing emails" import falls back to raw.founder_name, and that
            // would overwrite a name the founder stage just found with the old one.
            // The contact already holds its name, so the import leaves it alone.
            seedEntries = seedRows.map((row) => ({
                domain: row.domain,
                raw: {
                    domain: row.domain,
                    existing_founder_name: row.full_name || '',
                    email: row.email || ''
                }
            }));
            jobFileName = `Filtered leads (${seedEntries.length.toLocaleString('en-US')} domains)`;
        }

        const autoInstantly = adsOnly || onlyStage ? null : sanitizeAutoInstantlyInput(req.body?.autoInstantly);
        if (!adsOnly && !onlyStage && req.body?.autoInstantly && !autoInstantly) {
            return res.status(400).json({ error: 'Instantly auto-add needs a campaign, an Email mapping and at least one email status.' });
        }

        const job = await createJobRecord(file?.buffer || null, jobFileName, apiKeys, uid, clientSlug, dedupeStrategy, {
            autoInstantly,
            metaAds,
            storeQualify,
            skipFounderFinder,
            skipEmailFinder,
            skipVerification,
            skipDomainCheck,
            findFounder: rawFindFounder,
            industry: pipelineMode === 'shopping_audit' ? 'shopping_audit' : industry,
            nicheId: pipelineMode === 'shopping_audit' ? 'shopping_audit' : nicheId,
            nicheLabel: pipelineMode === 'shopping_audit' ? (nicheLabel || 'Shopping Audit') : nicheLabel,
            personalizeFirstLine,
            productPromptVersion,
            productPromptProducts,
            emailVerificationProvider,
            pipelineMode,
            sqlClientId,
            ...(seedEntries
                ? {
                    domainEntries: seedEntries,
                    jobSource: 'lead_filter',
                    leadFilter,
                    columnMapping: { domain: 'domain', founder: '', email: '' }
                }
                : {
                    columnMapping: {
                        domain: (req.body.domainColumn || 'domain').toString().trim(),
                        founder: (req.body.founderColumn || '').toString().trim(),
                        email: (req.body.emailColumn || '').toString().trim(),
                        // Uploaded verification status; only imported when verification is skipped.
                        emailStatus: (req.body.emailStatusColumn || '').toString().trim()
                    }
                }),
            // Last, so it wins over every stage choice above.
            ...(onlyStage
                ? onlyStageJobOptions(onlyStage, {
                    domainColumn: leadFilter ? 'domain' : (req.body.domainColumn || 'domain').toString().trim()
                })
                : {})
        });

        await setActiveJob(job.id, uid, sqlClientId);
        await updateJobControl(job.id, { paused: false, cancelled: false });
        logJob(job, `Job queued with file ${job.fileName}`);

        const queuePayload = buildQueuePayload(job);
        await dispatchEnrichmentJob({
            jobId: job.id,
            uid,
            clientId: job.clientId,
            payload: queuePayload,
            settings
        });
        jobs.delete(job.id);

        res.status(201).json({ jobId: job.id, job: serializeJob(job) });
    } catch (error) {
        console.error('Job creation error:', error);
        res.status(500).json({ error: error?.message || 'Failed to create job.' });
    }
});

router.get('/jobs/:id', async (req, res) => {
    try {
        const jobId = req.params.id;
        const memoryJob = jobs.get(jobId);
        if (memoryJob) {
            const job = await enrichJobWithQueueRuntime(serializeJob(memoryJob), jobId);
            return res.json({ job });
        }

        const agencyId = await agencyFromRequest(req);
        const row = await getJobById(jobId, agencyId);
        if (!row) {
            return res.status(404).json({ error: 'Job not found' });
        }
        const job = await enrichJobWithQueueRuntime(jobRowToState(row), jobId);
        return res.json({ job });
    } catch (error) {
        console.error('GET job error:', error);
        res.status(500).json({ error: 'Failed to load job' });
    }
});

router.get('/jobs', async (req, res) => {
    try {
        const clientSlug = req.query.clientId;
        if (!clientSlug) {
            return res.status(400).json({ error: 'clientId required' });
        }
        const { agencyId, sqlClientId } = await clientContextFromRequest(req, clientSlug);
        // Overview rows for the history list; the most recent job comes back in
        // full so the Pipeline panel can show it without a second round trip.
        const rows = await listJobOverviewsForClient(agencyId, sqlClientId);
        const latest = rows[0] ? await getJobById(rows[0].id, agencyId) : null;
        const jobs = rows.map((row, index) => (
            index === 0 && latest
                ? { ...jobRowToState(latest), detail: 'full' }
                : { ...jobRowToState(row), detail: 'overview' }
        ));
        res.json({ jobs });
    } catch (error) {
        console.error('LIST jobs error:', error);
        res.status(500).json({ error: 'Failed to list jobs' });
    }
});

router.post('/clients/:clientId/active-job/discard', async (req, res) => {
    try {
        const { agencyId, sqlClientId } = await clientContextFromRequest(req, req.params.clientId);
        const row = await getActiveJobForClient(agencyId, sqlClientId);
        if (row) {
            await clearActiveJobForClient(agencyId, sqlClientId, { jobId: row.id, uploadStatus: 'discarded' });
            await pool.query(
                `UPDATE jobs SET status = 'discarded', upload_status = 'discarded', is_active = false, updated_at = NOW()
                 WHERE id = $1 AND agency_id = $2`,
                [row.id, agencyId]
            );
        }
        res.json({ ok: true });
    } catch (error) {
        const status = error.statusCode || 500;
        res.status(status).json({ error: error.message || 'Failed to discard active job.' });
    }
});

router.get('/clients/:clientId/active-job', async (req, res) => {
    try {
        const { agencyId, sqlClientId } = await clientContextFromRequest(req, req.params.clientId);
        const row = await getActiveJobForClient(agencyId, sqlClientId);
        res.json({
            activeJob: row
                ? {
                    jobId: row.id,
                    status: row.status,
                    upload_status: row.upload_status,
                    upload_error: row.upload_error,
                    upload_metrics: row.upload_metrics
                }
                : null
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to load active job' });
    }
});

// Stop a running job
router.post('/jobs/:id/stop', async (req, res) => {
    try {
        const jobId = req.params.id;
        const { clientId } = req.body || {};
        if (!clientId) return res.status(400).json({ error: 'Missing client ID.' });
        if (!jobId) return res.status(400).json({ error: 'Missing job ID.' });

        const { agencyId, sqlClientId, row } = await clientContextFromRequest(req, clientId);
        const dbRow = await getJobById(jobId, agencyId);
        if (!dbRow || dbRow.client_slug !== (row?.slug || clientId)) {
            return res.status(404).json({ error: 'Job not found.' });
        }

        const localJob = jobs.get(jobId);
        if (localJob && (localJob.uid !== agencyId || localJob.clientId !== clientId)) {
            return res.status(403).json({ error: 'Unauthorized to stop this job.' });
        }

        const queueJob = await getQueueJob(jobId);
        if (queueJob && (queueJob.uid !== agencyId || queueJob.clientId !== clientId)) {
            return res.status(403).json({ error: 'Unauthorized to stop this job.' });
        }

        if (dbRow.status === 'completed') {
            return res.json({ status: 'completed', message: 'Job already completed.' });
        }
        if (dbRow.cancelled || dbRow.status === 'cancelled') {
            return res.json({ status: 'cancelled', message: 'Job already cancelled.' });
        }

        writeJobControl(jobId, { cancelled: true, paused: false });
        await updateJobControl(jobId, { cancelled: true, paused: false });
        if (queueJob) {
            await updateQueueControl(jobId, { cancelled: true, paused: false });
            if (['queued', 'paused', 'running'].includes(queueJob.status)) {
                await setQueueStatus(jobId, 'cancelled', { error: 'Cancelled by user' });
            }
        }

        void forceTerminateRunner(jobId).catch((err) => {
            console.error(`[${jobId}] Force terminate after stop:`, err?.message || err);
        });

        if (localJob && localJob.uid === agencyId && localJob.clientId === clientId) {
            localJob.cancelled = true;
            await markCancelled(localJob, 'Cancelled by user');
        }

        await clearActiveJobForClient(agencyId, sqlClientId, { jobId, uploadStatus: 'cancelled' });
        await pool.query(
            `UPDATE jobs SET status = 'cancelled', cancelled = true, paused = false,
                error = 'Cancelled by user', completed_at = NOW(), updated_at = NOW()
             WHERE id = $1 AND agency_id = $2`,
            [jobId, agencyId]
        );

        if (!localJob && !queueJob) {
            return res.json({
                status: 'cleaned',
                message: 'Job runner was not active. Stale run reference cleared.'
            });
        }

        return res.json({ status: 'cancelled' });
    } catch (error) {
        console.error('Stop job error:', error);
        const status = error.statusCode || 500;
        return res.status(status).json({ error: error.message || 'Failed to cancel job.' });
    }
});

router.post('/jobs/:id/pause', async (req, res) => {
    try {
        const jobId = req.params.id;
        const agencyId = await agencyFromRequest(req);

        const row = await getJobById(jobId, agencyId);
        if (!row) return res.status(404).json({ error: 'Job not found.' });

        writeJobControl(jobId, { paused: true, cancelled: false });
        await updateJobControl(jobId, { paused: true, cancelled: false });
        await clearWorkflowRunId(jobId);
        const queueJob = await getQueueJob(jobId);
        if (queueJob) {
            await updateQueueControl(jobId, { paused: true });
            if (queueJob.status === 'queued' || queueJob.status === 'running') {
                await setQueueStatus(jobId, 'paused');
            }
        }

        const localJob = jobs.get(jobId);
        if (localJob) await markPaused(localJob, 'Paused by user');

        return res.json({ status: 'paused' });
    } catch (error) {
        console.error('Pause job error:', error);
        return res.status(500).json({ error: 'Failed to pause job.' });
    }
});

router.post('/jobs/:id/complete', async (req, res) => {
    try {
        const jobId = req.params.id;
        const agencyId = await agencyFromRequest(req);
        const row = await getJobById(jobId, agencyId);
        if (!row) return res.status(404).json({ error: 'Job not found.' });
        if (row.status === 'completed') {
            return res.json({ status: 'completed', message: 'Job already completed.' });
        }
        if (row.cancelled || row.status === 'cancelled') {
            return res.status(409).json({ error: 'Cancelled jobs cannot be marked completed.' });
        }
        const liveOrPaused = row.status === 'running' || row.status === 'queued' || row.paused === true;
        if (!liveOrPaused) {
            return res.status(409).json({ error: 'Only a running or paused pipeline can be marked completed.' });
        }

        writeJobControl(jobId, { paused: false, cancelled: false });
        await updateJobControl(jobId, { paused: false, cancelled: false });
        void forceTerminateRunner(jobId).catch((err) => {
            console.error(`[${jobId}] Force terminate after complete:`, err?.message || err);
        });

        const localJob = jobs.get(jobId);
        if (localJob) {
            localJob.status = 'completed';
            localJob.paused = false;
            localJob.cancelled = false;
            localJob.error = null;
        }

        const result = await forceCompleteJob(jobId, agencyId);
        await clearActiveJobForClient(agencyId, row.client_id, { jobId, uploadStatus: 'completed' });
        return res.json({ status: 'completed', ...result });
    } catch (error) {
        console.error('Complete job error:', error);
        const status = error.statusCode || 500;
        return res.status(status).json({ error: error.message || 'Failed to mark job completed.' });
    }
});

router.post('/jobs/:id/resume', async (req, res) => {
    try {
        const jobId = req.params.id;
        const clientId = (req.body?.clientId || req.query?.clientId || '').toString().trim();
        if (!jobId || !clientId) {
            return res.status(400).json({ error: 'Missing job ID or client ID.' });
        }

        const uid = await resolveAgencyId(req);
        const row = await getJobById(jobId, uid);
        if (!row || row.client_slug !== clientId) {
            return res.status(404).json({ error: 'Job not found.' });
        }
        const queueJob = await getQueueJob(jobId);
        const stages = row.stages && typeof row.stages === 'object' ? row.stages : {};
        const emailDiscoveryIncomplete = stages.emailDiscovery?.status !== 'completed';
        const pipelineHadStarted = ['domainPrep', 'founders', 'emailDiscovery'].some(
            (key) => stages[key]?.status === 'completed' || stages[key]?.status === 'running' || stages[key]?.status === 'error'
        );
        const recoverablePauseCancel = row.cancelled && emailDiscoveryIncomplete && pipelineHadStarted
            && (row.paused || queueJob?.status === 'paused' || queueJob?.status === 'cancelled');

        // Recover jobs that were paused but incorrectly marked cancelled (pre-fix email finder stop)
        if (recoverablePauseCancel) {
            writeJobControl(jobId, { paused: true, cancelled: false });
            await updateJobControl(jobId, { paused: true, cancelled: false });
            if (queueJob) {
                await updateQueueControl(jobId, { paused: true, cancelled: false });
                if (queueJob.status === 'cancelled' || queueJob.status === 'failed') {
                    await setQueueStatus(jobId, 'paused', { error: null });
                }
            }
            row.cancelled = false;
            row.paused = true;
        } else if (row.cancelled) {
            return res.json({ status: 'cancelled', message: 'Job is cancelled, cannot resume.' });
        }

        const options = row.options || {};
        const remainingWork = await jobHasRemainingPipelineWork({
            agencyId: uid,
            clientId: row.client_id,
            jobId,
            skipEmailFinder: !!options.skipEmailFinder,
            skipVerification: !!options.skipVerification,
            personalizeFirstLine: !!options.personalizeFirstLine,
            onlyStage: options.onlyStage || null,
            dedupeStrategy: options.dedupeStrategy || 'skip',
            jobStartedAt: row.created_at ? new Date(row.created_at).toISOString() : null
        });
        const settings = await getAgencySettings(uid);
        const runner = resolveExecutionRunner({ settings, jobOptions: options });
        const stuckVercelWorkflow =
            runner === 'vercel'
            && row.status === 'running'
            && !row.cancelled
            && !row.paused
            && !!options.workflowRunId
            && remainingWork;

        const recoveryResume = row.status === 'completed' && remainingWork;

        if (row.status === 'completed' && !recoveryResume) {
            return res.json({ status: 'completed', message: 'Job already completed.' });
        }
        if (!row.paused && !recoveryResume && !stuckVercelWorkflow) {
            return res.json({ status: row.status, message: 'Job is not paused.' });
        }

        if (recoveryResume) {
            await pool.query(
                `UPDATE jobs SET status = 'queued', completed_at = NULL, paused = true, updated_at = NOW() WHERE id = $1`,
                [jobId]
            );
            row.status = 'queued';
            row.paused = true;
            if (queueJob) {
                await setQueueStatus(jobId, 'paused', { error: null });
            }
        } else if (stuckVercelWorkflow) {
            await clearWorkflowRunId(jobId);
            await pool.query(
                `UPDATE jobs SET error = NULL, updated_at = NOW() WHERE id = $1`,
                [jobId]
            );
            row.error = null;
        }

        const localJob = jobs.get(jobId);

        if (localJob) {
            await markResumed(localJob);
        }

        writeJobControl(jobId, { paused: false, cancelled: false });
        await updateJobControl(jobId, { paused: false, cancelled: false });
        if (queueJob) {
            await updateQueueControl(jobId, { paused: false, cancelled: false });
            if (queueJob.status === 'paused') {
                await setQueueStatus(jobId, 'queued', { error: null });
            }
        }

        const payload = buildQueuePayload(jobRowToState(row));
        await dispatchEnrichmentJob({
            jobId,
            uid,
            clientId,
            payload,
            settings
        });
        if (runner === 'pm2') {
            await setQueueStatus(jobId, 'queued', { error: null });
        }
        const resumedStatus = runner === 'vercel' ? 'running' : 'queued';

        await pool.query(
            `UPDATE jobs SET status = $2, paused = false, resumed_at = NOW(), updated_at = NOW() WHERE id = $1`,
            [jobId, resumedStatus]
        );
        await setActiveJob(jobId, uid, row.client_id);

        return res.json({ status: resumedStatus });
    } catch (error) {
        console.error('Resume job error:', error);
        const status = error.statusCode || 500;
        return res.status(status).json({ error: error.message || 'Failed to resume job.' });
    }
});

// Delete a job (remove files, memory state, and Firestore record)
router.post('/jobs/:id/delete', async (req, res) => {
    try {
        const jobId = req.params.id;
        const { clientId } = req.body || {};
        if (!clientId) return res.status(400).json({ error: 'Missing client ID.' });
        if (!jobId) return res.status(400).json({ error: 'Missing job ID.' });

        const { agencyId, sqlClientId } = await clientContextFromRequest(req, clientId);
        const dbRow = await getJobById(jobId, agencyId);
        if (!dbRow || dbRow.client_slug !== clientId) {
            return res.status(404).json({ error: 'Job not found.' });
        }

        const job = jobs.get(jobId);
        const queueJob = await getQueueJob(jobId);
        if (queueJob && (queueJob.uid !== agencyId || queueJob.clientId !== clientId)) {
            return res.status(403).json({ error: 'Unauthorized to delete this job.' });
        }
        if (job && (job.uid !== agencyId || job.clientId !== clientId)) {
            return res.status(403).json({ error: 'Unauthorized to delete this job.' });
        }

        if (job) {
            if (!job.cancelled && job.status === 'running') {
                markCancelled(job, 'Deleted by user');
            }
            jobs.delete(jobId);
        }

        try {
            const { jobDir } = resolveJobPaths(jobId);
            if (jobDir && fs.existsSync(jobDir)) {
                fs.rmSync(jobDir, { recursive: true, force: true });
            }
        } catch (err) {
            console.warn(`[${jobId}] Failed to clean job files`, err?.message || err);
        }

        try {
            await deleteQueueJob(jobId);
        } catch (err) {
            console.warn(`[${jobId}] Failed to delete queue record`, err?.message || err);
        }

        await clearActiveJobForClient(agencyId, sqlClientId, { jobId, uploadStatus: 'deleted' });
        await deleteJobFromDb(jobId, agencyId);

        return res.json({ status: 'deleted' });
    } catch (error) {
        console.error('Delete job error:', error);
        const status = error.statusCode || 500;
        return res.status(status).json({ error: error.message || 'Failed to delete job.' });
    }
});

router.get('/jobs/:id/result', async (req, res) => {
    const jobId = req.params.id;
    const scopeParam = (req.query?.scope || '').toString() === 'valid' ? 'valid' : 'all';

    try {
        const shoppingAudit = await isShoppingAuditJobById(jobId);
        const metaAds = await jobRanMetaAds(jobId);
        const storeCheck = await jobRanStoreCheck(jobId);
        let rows = await buildUnifiedRowsFromDb(
            jobId,
            scopeParam === 'valid' ? 'valid' : 'all',
            { shoppingAudit, metaAds, storeCheck }
        );
        // A job that ran no founder or email stage has no leads: list its stores.
        if (!rows.length && scopeParam === 'all' && await jobHasNoLeads(jobId)) {
            rows = (await listJobDomainRows(jobId, { shoppingAudit, metaAds, storeCheck })).rows;
        }
        if (!rows.length) {
            return res.status(404).json({ error: 'No data to export.' });
        }
        const headers = getUnifiedRowHeaders(shoppingAudit, metaAds, storeCheck);
        const filename = `results-${jobId}-${scopeParam}.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('X-Accel-Buffering', 'no');
        res.write(`${headers.join(',')}\n`);
        for (const row of rows) {
            res.write(`${formatUnifiedCsvLine(headers, row)}\n`);
        }
        res.end();
    } catch (error) {
        console.error('Result download error:', error);
        if (res.headersSent) {
            return res.end();
        }
        res.status(500).json({ error: 'Failed to build export.' });
    }
});

router.post('/jobs/:id/upload-to-instantly', async (req, res) => {
    const jobId = req.params.id;
    let campaignIdParam = null;

    const recordUploadStatus = async (count, total) => {
        try {
            await updateActiveJobStatus(jobId, 'uploaded', {
                uploadMetrics: { count, total, campaignId: campaignIdParam || null },
                uploadError: null,
                status: 'uploaded'
            });
        } catch (err) {
            console.error('Failed to record upload status:', err);
        }
    };

    const recordUploadFailure = async (message) => {
        try {
            await updateActiveJobStatus(jobId, 'pending-upload', {
                uploadError: message,
                status: 'pending-upload'
            });
        } catch (err) {
            console.error('Failed to record upload failure:', err);
        }
    };

    try {
        const { idToken, clientId, campaignId, columnMapping, customVariables, skipOptions, emailStatusInclude } = req.body || {};
        const includeValid = emailStatusInclude?.includeValid !== false;
        const includeRisky = emailStatusInclude?.includeRisky !== false;
        campaignIdParam = campaignId;

        if (!clientId) return res.status(400).json({ error: 'Missing client ID.' });
        if (!campaignId) return res.status(400).json({ error: 'Missing campaign ID.' });
        if (!jobId) return res.status(400).json({ error: 'Missing job ID.' });
        if (!columnMapping) return res.status(400).json({ error: 'Missing column mapping.' });
        if (!includeValid && !includeRisky) {
            return res.status(400).json({ error: 'Select at least one email status to upload.' });
        }

        const uid = await resolveAgencyId(req);

        const clientRow = await getClientRowBySlug(uid, clientId);
        if (!clientRow) {
            return res.status(404).json({ error: 'Client not found' });
        }
        const instantlyKey = clientRow.instantly_key || '';
        if (!instantlyKey) {
            return res.status(400).json({ error: 'Client has no Instantly API key configured' });
        }

        const verified = await buildUnifiedRowsFromDb(jobId, 'valid', { includeValid, includeRisky });

        if (verified.length === 0) {
            await recordUploadStatus(0, 0);
            return res.json({ count: 0, total: 0, message: 'No leads match the selected email statuses' });
        }

        // Upload to Instantly in batches
        const batchSize = INSTANTLY_UPLOAD_BATCH_SIZE;
        let uploaded = 0;

        for (let i = 0; i < verified.length; i += batchSize) {
            const batch = verified.slice(i, i + batchSize);
            const leads = batch.map((row) => buildInstantlyLead(row, columnMapping, customVariables));

            // Debug: Log first lead in batch to verify personalization
            if (leads.length > 0) {
                console.log(`[Batch ${i / batchSize + 1}] Sample lead:`, JSON.stringify(leads[0], null, 2));
            }

            try {
                await addLeadsToInstantlyCampaign({ instantlyKey, campaignId, leads, skipOptions, clientId: clientRow.id });
                uploaded += leads.length;
                console.log(`Successfully uploaded batch ${i / batchSize + 1}: ${leads.length} leads (total: ${uploaded}/${verified.length})`);
            } catch (error) {
                console.error(`Instantly v2 upload failed for batch ${i / batchSize + 1}:`, error?.message || error);
                if (error?.code === 'INSTANTLY_UNAUTHORIZED') {
                    await recordUploadFailure('Instantly v2 authentication failed. Check API key and permissions.');
                    return res.status(401).json({ error: 'ERR_AUTH_FAILED', message: 'Instantly v2 authentication failed. Check API key and permissions.' });
                }
                // Continue with other batches on non-auth errors
            }
        }

        await recordUploadStatus(uploaded, verified.length);
        // Persist campaign association and counts in Firestore
        try {
            if (uploaded > 0) {
                await attachCampaignToLeads({ clientId, rows: verified.slice(0, uploaded) });
                await incrementCampaignLeadCount({ clientId, campaignId, delta: uploaded });
            }
        } catch (firestoreError) {
            console.warn('Failed to persist campaign lead linkage/counts:', firestoreError?.message || firestoreError);
        }
        
        // Track upload in SQL contact_instantly_campaigns table
        try {
            if (uploaded > 0) {
                // Get SQL client_id
                const clientResult = await pool.query(
                    'SELECT id FROM clients WHERE agency_id = $1 AND name = $2',
                    [uid, clientId]
                );
                
                if (clientResult.rows.length > 0) {
                    const sqlClientId = clientResult.rows[0].id;
                    
                    const sqlCampaignId = await getSqlCampaignId(uid, campaignId);

                    if (sqlCampaignId) {
                        
                        // Get contact IDs for uploaded leads (only valid/risky emails)
                        const emails = verified.slice(0, uploaded).map(row => row.email).filter(Boolean);
                        if (emails.length > 0) {
                            const contactsResult = await pool.query(
                                `SELECT id, email FROM contacts 
                                 WHERE client_id = $1 AND email = ANY($2) 
                                 AND email_status IN ('valid', 'risky')`,
                                [sqlClientId, emails]
                            );
                            
                            if (contactsResult.rows.length > 0) {
                                await trackContactsInCampaign({
                                    contactIds: contactsResult.rows.map((contact) => contact.id),
                                    sqlCampaignId,
                                    jobId,
                                    uploadSource: 'pipeline'
                                });

                                console.log(`[SQL] Tracked ${contactsResult.rows.length} contacts in campaign ${sqlCampaignId}`);
                            }
                        }
                    } else {
                        console.warn('[SQL] Campaign not found in SQL, skipping tracking', { campaignId });
                    }
                }
            }
        } catch (sqlError) {
            console.error('[SQL] Failed to track upload in SQL:', sqlError?.message || sqlError);
            // Don't fail the request if SQL tracking fails
        }
        
        return res.json({ count: uploaded, total: verified.length });
    } catch (error) {
        console.error('Upload to Instantly error:', error);
        await recordUploadFailure('Failed to upload to Instantly.');
        return res.status(500).json({ error: 'Failed to upload to Instantly.' });
    }
});

// POST /api/jobs/:jobId/mark-manual-upload - Mark contacts as manually uploaded
router.post('/jobs/:jobId/mark-manual-upload', async (req, res) => {
    try {
        const { jobId } = req.params;
        const { clientId, campaignId, notes } = req.body;

        if (!clientId) return res.status(400).json({ error: 'Missing client ID.' });
        if (!campaignId) return res.status(400).json({ error: 'Missing campaign ID.' });
        if (!jobId) return res.status(400).json({ error: 'Missing job ID.' });

        const uid = await agencyFromRequest(req);
        const clientRow = await resolveClientRow(uid, clientId);
        if (!clientRow) {
            return res.status(404).json({ error: 'Client not found in SQL.' });
        }
        const sqlClientId = clientRow.id;

        // Verify campaign exists and get its info
        const campaignResult = await pool.query(
            'SELECT id, name FROM instantly_campaigns WHERE id = $1 AND agency_id = $2 AND client_id = $3',
            [campaignId, uid, sqlClientId]
        );

        if (campaignResult.rows.length === 0) {
            return res.status(404).json({ error: 'Campaign not found or access denied.' });
        }

        const campaignName = campaignResult.rows[0].name;

        // Get qualified contacts for this job
        // Criteria: valid/risky email + non-empty/non-invalid personalization
        const contactsResult = await pool.query(
            `SELECT id, email, full_name, personalization_first_line
             FROM contacts 
             WHERE client_id = $1 
             AND job_id = $2
             AND (email_status = 'valid' OR email_status = 'risky')
             AND personalization_first_line IS NOT NULL
             AND personalization_first_line != 'invalid'
             AND personalization_first_line != ''
             ORDER BY created_at DESC`,
            [sqlClientId, jobId]
        );

        if (contactsResult.rows.length === 0) {
            return res.status(404).json({ 
                error: 'No qualified contacts found.',
                message: 'Contacts must have valid/risky email status and valid personalization.'
            });
        }

        // Bulk insert into contact_instantly_campaigns with manual source
        const values = contactsResult.rows.map((_, idx) => {
            const offset = idx * 5;
            return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5})`;
        }).join(', ');

        const params = contactsResult.rows.flatMap(contact => [
            contact.id,
            campaignId,
            'manual',
            uid,
            jobId
        ]);

        // Add notes parameter if provided
        let query;
        if (notes && notes.trim()) {
            const notesParams = contactsResult.rows.map(() => notes.trim());
            params.push(...notesParams);
            
            const valuesWithNotes = contactsResult.rows.map((_, idx) => {
                const offset = idx * 5;
                const notesOffset = contactsResult.rows.length * 5 + idx;
                return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${notesOffset + 1})`;
            }).join(', ');
            
            query = `
                INSERT INTO contact_instantly_campaigns 
                    (contact_id, campaign_id, upload_source, uploaded_by, job_id, notes)
                VALUES ${valuesWithNotes}
                ON CONFLICT (contact_id, campaign_id) DO NOTHING
                RETURNING contact_id
            `;
        } else {
            query = `
                INSERT INTO contact_instantly_campaigns 
                    (contact_id, campaign_id, upload_source, uploaded_by, job_id)
                VALUES ${values}
                ON CONFLICT (contact_id, campaign_id) DO NOTHING
                RETURNING contact_id
            `;
        }

        const result = await pool.query(query, params);

        console.log(`[Manual Upload] Marked ${result.rows.length} contacts for job ${jobId} to campaign ${campaignName}`);

        res.json({
            success: true,
            contactCount: result.rows.length,
            campaignName,
            campaignId
        });

    } catch (error) {
        console.error('Error marking manual upload:', error);
        res.status(500).json({ error: 'Failed to mark manual upload.' });
    }
});

// POST /api/jobs/batch/upload-status - Get upload status for multiple jobs
router.post('/jobs/batch/upload-status', async (req, res) => {
    try {
        const { jobIds, clientId } = req.body;

        if (!Array.isArray(jobIds) || jobIds.length === 0) {
            return res.status(400).json({ error: 'jobIds must be a non-empty array.' });
        }

        const clientSlug = String(clientId || '').trim();
        if (!clientSlug) {
            return res.status(400).json({ error: 'Missing clientId.' });
        }

        const agencyId = await agencyFromRequest(req);
        const clientRow = await resolveClientRow(agencyId, clientSlug);
        if (!clientRow) {
            return res.json({ statusMap: {} });
        }

        const sqlClientId = clientRow.id;

        // Get upload status for all jobs in a single query
        const uploadsResult = await pool.query(
            `SELECT 
                cic.job_id,
                ic.id as campaign_id,
                ic.name as campaign_name,
                ic.instantly_campaign_id,
                cic.upload_source,
                COUNT(cic.contact_id) as contact_count,
                MIN(cic.added_at) as first_uploaded_at,
                MAX(cic.added_at) as last_uploaded_at,
                cic.notes
             FROM contact_instantly_campaigns cic
             JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
             JOIN contacts c ON c.id = cic.contact_id
             WHERE cic.job_id = ANY($1::text[])
             AND ic.agency_id = $2 
             AND c.client_id = $3
             GROUP BY cic.job_id, ic.id, ic.name, ic.instantly_campaign_id, cic.upload_source, cic.notes
             ORDER BY cic.job_id, last_uploaded_at DESC`,
            [jobIds, agencyId, sqlClientId]
        );

        // Group results by job ID
        const statusMap = {};
        for (const row of uploadsResult.rows) {
            const jobId = row.job_id;
            if (!statusMap[jobId]) {
                statusMap[jobId] = [];
            }
            statusMap[jobId].push(row);
        }

        res.json({ statusMap });

    } catch (error) {
        console.error('Error fetching batch upload status:', error);
        res.status(500).json({ error: 'Failed to fetch upload status.' });
    }
});

// GET /api/jobs/:jobId/upload-status - Get upload status for a job (legacy, prefer batch endpoint)
router.get('/jobs/:jobId/upload-status', async (req, res) => {
    try {
        const { jobId } = req.params;
        const clientSlug = String(req.query.clientId || '').trim();

        if (!clientSlug) {
            return res.status(400).json({ error: 'Missing clientId query parameter.' });
        }

        const agencyId = await agencyFromRequest(req);
        const clientRow = await resolveClientRow(agencyId, clientSlug);
        if (!clientRow) {
            return res.json({ uploads: [] });
        }

        const sqlClientId = clientRow.id;

        // Get upload status aggregated by campaign and source
        const uploadsResult = await pool.query(
            `SELECT 
                ic.id as campaign_id,
                ic.name as campaign_name,
                ic.instantly_campaign_id,
                cic.upload_source,
                COUNT(cic.contact_id) as contact_count,
                MIN(cic.added_at) as first_uploaded_at,
                MAX(cic.added_at) as last_uploaded_at,
                cic.notes
             FROM contact_instantly_campaigns cic
             JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
             JOIN contacts c ON c.id = cic.contact_id
             WHERE cic.job_id = $1 
             AND ic.agency_id = $2 
             AND c.client_id = $3
             GROUP BY ic.id, ic.name, ic.instantly_campaign_id, cic.upload_source, cic.notes
             ORDER BY last_uploaded_at DESC`,
            [jobId, agencyId, sqlClientId]
        );

        res.json({ uploads: uploadsResult.rows });

    } catch (error) {
        console.error('Error fetching upload status:', error);
        res.status(500).json({ error: 'Failed to fetch upload status.' });
    }
});

// GET /api/jobs/:jobId/qualified-count - Get count of qualified contacts for manual upload
router.get('/jobs/:jobId/qualified-count', async (req, res) => {
    try {
        const { jobId } = req.params;
        const { clientId, agencyId } = req.query;

        if (!clientId || !agencyId) {
            return res.status(400).json({ error: 'Missing clientId or agencyId query parameters.' });
        }

        // Get or create SQL client_id using the Firestore client slug
        const sqlClientId = await getOrCreateClient(agencyId, clientId);

        // Get counts for qualified contacts from this specific job
        const countsResult = await pool.query(
            `SELECT 
                COUNT(*) FILTER (
                    WHERE (email_status = 'valid' OR email_status = 'risky')
                    AND personalization_first_line IS NOT NULL
                    AND personalization_first_line != 'invalid'
                    AND personalization_first_line != ''
                ) as qualified_count,
                COUNT(*) as total_count
             FROM contacts 
             WHERE client_id = $1 AND job_id = $2`,
            [sqlClientId, jobId]
        );

        res.json({
            qualifiedCount: parseInt(countsResult.rows[0].qualified_count) || 0,
            totalCount: parseInt(countsResult.rows[0].total_count) || 0
        });

    } catch (error) {
        console.error('Error fetching qualified count:', error);
        res.status(500).json({ error: 'Failed to fetch qualified count.' });
    }
});

// DELETE /api/jobs/:jobId/revert-manual-upload - Revert manual upload
router.delete('/jobs/:jobId/revert-manual-upload', async (req, res) => {
    try {
        const { jobId } = req.params;
        const { campaignId } = req.body;

        if (!campaignId) return res.status(400).json({ error: 'Missing campaign ID.' });
        if (!jobId) return res.status(400).json({ error: 'Missing job ID.' });

        const uid = await agencyFromRequest(req);

        // Delete only manual uploads for this job and campaign by this user
        const result = await pool.query(
            `DELETE FROM contact_instantly_campaigns 
             WHERE job_id = $1 
             AND campaign_id = $2 
             AND upload_source = 'manual'
             AND uploaded_by = $3
             RETURNING contact_id`,
            [jobId, campaignId, uid]
        );

        console.log(`[Manual Upload Revert] Removed ${result.rows.length} contacts from campaign ${campaignId} for job ${jobId}`);

        res.json({
            success: true,
            removedCount: result.rows.length
        });

    } catch (error) {
        console.error('Error reverting manual upload:', error);
        res.status(500).json({ error: 'Failed to revert manual upload.' });
    }
});

// POST /api/jobs/check-domains - Check which domains already exist in the database
router.post('/jobs/check-domains', async (req, res) => {
    try {
        const { domains, clientId: clientSlug } = req.body;

        if (!Array.isArray(domains) || domains.length === 0) {
            return res.status(400).json({ error: 'domains must be a non-empty array.' });
        }

        if (!clientSlug) {
            return res.status(400).json({ error: 'Missing clientId.' });
        }

        const agencyId = await agencyFromRequest(req);

        const normalizedDomainsRaw = domains.map((d) => normalizeDomain(d)).filter(Boolean);
        const uniqueDomains = Array.from(new Set(normalizedDomainsRaw));
        const startedAt = Date.now();

        const clientRow = await resolveClientRow(agencyId, String(clientSlug).trim());
        const stats = clientRow?.id
            ? await summarizeDomains(
                (sql, params) => pool.query(sql, params),
                clientRow.id,
                uniqueDomains
            )
            : { existing: 0, run: 0, withFounders: 0, withEmails: 0, withPersonalization: 0 };

        console.log(
            `[check-domains] rows=${normalizedDomainsRaw.length} unique=${uniqueDomains.length} `
            + `existing=${stats.existing} ${Date.now() - startedAt}ms`
        );

        res.json({
            totalDomains: normalizedDomainsRaw.length,
            uniqueDomains: uniqueDomains.length,
            existingDomains: stats.existing,
            newDomains: uniqueDomains.length - stats.existing,
            run: stats.run,
            notRun: stats.existing - stats.run,
            withFounders: stats.withFounders,
            withEmails: stats.withEmails,
            withPersonalization: stats.withPersonalization
        });

    } catch (error) {
        console.error('Error checking domains:', error);
        res.status(500).json({ error: 'Failed to check domains.' });
    }
});

// POST /api/jobs/check-domains/new.csv — unique new domains only (download on demand)
router.post('/jobs/check-domains/new.csv', async (req, res) => {
    try {
        const { domains, clientId: clientSlug } = req.body;

        if (!Array.isArray(domains) || domains.length === 0) {
            return res.status(400).json({ error: 'domains must be a non-empty array.' });
        }

        if (!clientSlug) {
            return res.status(400).json({ error: 'Missing clientId.' });
        }

        const agencyId = await agencyFromRequest(req);
        const uniqueDomains = Array.from(new Set(domains.map((d) => normalizeDomain(d)).filter(Boolean)));

        let newDomainList = uniqueDomains;
        const clientRow = await resolveClientRow(agencyId, String(clientSlug).trim());
        if (clientRow?.id) {
            const existingSet = await collectExistingDomains(
                (sql, params) => pool.query(sql, params),
                clientRow.id,
                uniqueDomains
            );
            newDomainList = uniqueDomains.filter((domain) => !existingSet.has(domain));
        }

        const escapeCsvCell = (value) => {
            const text = String(value || '');
            if (/[",\n\r]/.test(text)) {
                return `"${text.replace(/"/g, '""')}"`;
            }
            return text;
        };

        const csv = ['domain', ...newDomainList.map(escapeCsvCell)].join('\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="new_domains.csv"');
        return res.send(csv);
    } catch (error) {
        console.error('Error exporting new domains:', error);
        res.status(500).json({ error: 'Failed to export new domains.' });
    }
});

// POST /api/jobs/check-domains/not-run.csv — existing domains no job has processed yet
router.post('/jobs/check-domains/not-run.csv', async (req, res) => {
    try {
        const { domains, clientId: clientSlug } = req.body;

        if (!Array.isArray(domains) || domains.length === 0) {
            return res.status(400).json({ error: 'domains must be a non-empty array.' });
        }

        if (!clientSlug) {
            return res.status(400).json({ error: 'Missing clientId.' });
        }

        const agencyId = await agencyFromRequest(req);
        const uniqueDomains = Array.from(new Set(domains.map((d) => normalizeDomain(d)).filter(Boolean)));

        const clientRow = await resolveClientRow(agencyId, String(clientSlug).trim());
        if (!clientRow?.id) {
            return res.status(404).json({ error: 'Client not found.' });
        }

        const notRunDomains = await collectNotRunDomains(
            (sql, params) => pool.query(sql, params),
            clientRow.id,
            uniqueDomains
        );
        notRunDomains.sort((a, b) => a.localeCompare(b));

        const csv = ['domain', ...notRunDomains.map((domain) => formatUnifiedCsvLine(['domain'], { domain }))].join('\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="not_run_domains.csv"');
        return res.send(csv);
    } catch (error) {
        console.error('Error exporting not-run domains:', error);
        res.status(500).json({ error: 'Failed to export not-run domains.' });
    }
});

// POST /api/jobs/check-domains/existing.csv — existing domains with their enriched data.
// `scope` selects which subset to export; the predicates mirror the counts returned by
// POST /jobs/check-domains so the row count matches the number shown in the modal.
const EXISTING_DOMAIN_EXPORT_SCOPES = {
    founders: {
        predicate: `c.full_name IS NOT NULL AND c.full_name != ''`,
        headers: ['domain', 'founder_name', 'first_name', 'last_name']
    },
    emails: {
        predicate: `c.email IS NOT NULL AND c.email != ''`,
        headers: ['domain', 'founder_name', 'first_name', 'last_name', 'email', 'email_status']
    },
    personalization: {
        predicate: `c.personalization_first_line IS NOT NULL AND c.personalization_first_line != ''`,
        headers: ['domain', 'founder_name', 'first_name', 'last_name', 'email', 'email_status', 'personalization']
    }
};

router.post('/jobs/check-domains/existing.csv', async (req, res) => {
    try {
        const { domains, clientId: clientSlug, scope } = req.body;

        if (!Array.isArray(domains) || domains.length === 0) {
            return res.status(400).json({ error: 'domains must be a non-empty array.' });
        }

        if (!clientSlug) {
            return res.status(400).json({ error: 'Missing clientId.' });
        }

        const exportScope = EXISTING_DOMAIN_EXPORT_SCOPES[String(scope || '')];
        if (!exportScope) {
            return res.status(400).json({
                error: `scope must be one of: ${Object.keys(EXISTING_DOMAIN_EXPORT_SCOPES).join(', ')}.`
            });
        }

        const agencyId = await agencyFromRequest(req);
        const uniqueDomains = Array.from(new Set(domains.map((d) => normalizeDomain(d)).filter(Boolean)));

        const clientRow = await resolveClientRow(agencyId, String(clientSlug).trim());
        if (!clientRow?.id) {
            return res.status(404).json({ error: 'Client not found.' });
        }

        // One row per domain. Only 'founder' contacts are written in practice, but prefer
        // them explicitly so the row count stays aligned with the distinct-domain stats.
        // Chunked from unnest so a 50k download does not seq-scan companies.
        const exportSql = `
            SELECT DISTINCT ON (co.domain_normalized)
                co.domain_normalized AS domain,
                c.full_name AS founder_name,
                c.email,
                c.email_status,
                c.personalization_first_line AS personalization
            FROM (SELECT DISTINCT domain FROM unnest($2::text[]) AS input(domain)) input
            JOIN LATERAL (
                SELECT id, domain_normalized
                FROM companies
                WHERE client_id = $1 AND domain_normalized = input.domain
                LIMIT 1
            ) co ON true
            JOIN contacts c ON c.company_id = co.id
            WHERE c.job_id IS NOT NULL
            AND ${exportScope.predicate}
            ORDER BY co.domain_normalized ASC, (c.role_type = 'founder') DESC, c.updated_at DESC`;
        const rows = [];
        for (const chunk of chunkList(uniqueDomains)) {
            const result = await pool.query(exportSql, [clientRow.id, chunk]);
            rows.push(...result.rows);
        }
        rows.sort((a, b) => String(a.domain).localeCompare(String(b.domain)));

        const { headers } = exportScope;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="existing_${scope}.csv"`);
        res.setHeader('X-Accel-Buffering', 'no');
        res.write(`${headers.join(',')}\n`);
        for (const row of rows) {
            const parts = String(row.founder_name || '').trim().split(/\s+/);
            res.write(`${formatUnifiedCsvLine(headers, {
                domain: row.domain,
                founder_name: row.founder_name || '',
                first_name: parts[0] || '',
                last_name: parts.length > 1 ? parts.slice(1).join(' ') : '',
                email: row.email || '',
                email_status: row.email_status || '',
                personalization: row.personalization || ''
            })}\n`);
        }
        res.end();
    } catch (error) {
        console.error('Error exporting existing domains:', error);
        if (res.headersSent) {
            return res.end();
        }
        res.status(500).json({ error: 'Failed to export existing domains.' });
    }
});

// Personalizer endpoint - simplified pipeline for Shopify personalization
const personalizerFields = upload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'idToken', maxCount: 1 },
    { name: 'clientId', maxCount: 1 },
    { name: 'productsToPull', maxCount: 1 },
    { name: 'checkKlaviyo', maxCount: 1 },
    { name: 'removeB2B', maxCount: 1 }
]);

// Test endpoint for iterating on personalization prompts.
// Replace PERSONALIZATION_TEST_PROMPT above with your hardcoded prompt as needed.
router.get('/jobs/personalizer/test-prompt', async (req, res) => {
    try {
        let openaiKey = '';
        try {
            const agencyId = await agencyFromRequest(req);
            const keys = await loadApiKeys(agencyId);
            openaiKey = (keys.openai || '').toString().trim();
        } catch {
            openaiKey = '';
        }

        if (!openaiKey) {
            openaiKey = (process.env.OPENAI_API_KEY || '').toString().trim();
        }

        if (!openaiKey) {
            return res.status(400).json({
                error: 'Missing OpenAI key. Set OPENAI_API_KEY in server env, or sign in with agency vault keys configured.'
            });
        }

        const domain = (req.query?.domain || '').toString().trim();
        const productListFromQuery = (req.query?.productList || '').toString().trim();
        const productsLimitRaw = parseInt((req.query?.productsLimit || '20').toString(), 10);
        const productsLimit = Number.isFinite(productsLimitRaw)
            ? Math.max(1, Math.min(productsLimitRaw, 100))
            : 20;
        const model = (req.query?.model || 'gpt-5-mini').toString().trim();

        if (!domain) {
            return res.status(400).json({ error: 'Missing required query param: domain.' });
        }

        let productList = productListFromQuery;
        let productsFetched = 0;
        let normalizedDomain = normalizeShopifyDomain(domain);
        if (!productList) {
            const fetched = await fetchShopifyProductList(domain, productsLimit);
            productList = fetched.productList;
            productsFetched = fetched.productCount;
            normalizedDomain = fetched.normalizedDomain;
        }

        const openai = new OpenAI({ apiKey: openaiKey });
        const variationPromises = Array.from({ length: 5 }, (_, index) => {
            const prompt = PERSONALIZATION_FIRST_LINE_PROMPT({
                domain: normalizedDomain || domain,
                productList,
                variantNumber: index + 1
            });

            return openai.chat.completions.create({
                model,
                messages: [{ role: 'user', content: prompt }]
            });
        });

        const variationCompletions = await Promise.all(variationPromises);
        const firstLines = variationCompletions.map((completion) => {
            const output = completion.choices?.[0]?.message?.content?.trim() || '';
            const parsed = parseFirstLinesFromModelOutput(output);
            return parsed?.[0] || null;
        });

        const validFirstLines = firstLines.filter((line) => typeof line === 'string' && line !== 'invalid');
        if (validFirstLines.length === 0) {
            return res.json({ first_lines: ['invalid'] });
        }

        if (validFirstLines.length < 5) {
            return res.status(502).json({ error: 'Model returned fewer than 5 valid first lines.' });
        }

        return res.json({ first_lines: validFirstLines.slice(0, 5) });
    } catch (error) {
        console.error('Personalization test-prompt error:', error);
        return res.status(500).json({ error: 'Failed to run personalization test prompt.' });
    }
});

router.get('/jobs/personalizer/:jobId/status', async (req, res) => {
    try {
        const status = readPersonalizerStatus(req.params.jobId);
        if (!status) {
            return res.status(404).json({ error: 'Personalizer job not found.' });
        }
        return res.json({ job: status });
    } catch (error) {
        console.error('Personalizer status error:', error);
        return res.status(500).json({ error: 'Failed to load personalizer status.' });
    }
});

router.post('/jobs/personalizer', personalizerFields, async (req, res) => {
    try {
        if (!req.files?.file || !req.files.file[0]) {
            return res.status(400).json({ error: 'Missing CSV file upload.' });
        }

        const agencyId = await agencyFromRequest(req);
        const apiKeys = await loadApiKeys(agencyId);
        if (!apiKeys.openai) {
            return res.status(400).json({ error: 'Missing OpenAI API key in agency vault.' });
        }

        const file = req.files.file[0];
        const clientId = (req.body.clientId || '').toString().trim();
        const productsToPull = parseInt(req.body.productsToPull || '3', 10);
        const checkKlaviyo = String(req.body.checkKlaviyo || '').toLowerCase() === 'true';
        const removeB2B = String(req.body.removeB2B || '').toLowerCase() === 'true';

        const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const jobDir = path.join(TMP_ROOT, 'jobs', jobId);
        fs.mkdirSync(jobDir, { recursive: true });

        const inputCsv = path.join(jobDir, 'input.csv');
        const outputCsv = path.join(jobDir, 'personalized.csv');
        fs.writeFileSync(inputCsv, file.buffer);

        writePersonalizerStatus(jobId, {
            fileName: file.originalname,
            status: 'running',
            clientId,
            config: { productsToPull, checkKlaviyo, removeB2B }
        });

        const updateStage = async (stage, updates) => {
            const current = readPersonalizerStatus(jobId) || {};
            writePersonalizerStatus(jobId, {
                stages: {
                    ...(current.stages || {}),
                    [stage]: {
                        ...((current.stages || {})[stage] || {}),
                        ...updates,
                        ...(updates.startedAt ? { startedAt: new Date().toISOString() } : {}),
                        ...(updates.completedAt ? { completedAt: new Date().toISOString() } : {})
                    }
                }
            });
        };

        (async () => {
            try {
                await updateStage('shopifyDetection', { status: 'running', startedAt: true });

                const log = (message, meta) => {
                    console.log(`[${jobId}] ${message || ''}`);
                    if (meta?.progress?.stage) {
                        updateStage(meta.progress.stage, { progress: meta.progress }).catch(() => {});
                    }
                };

                const result = await runPersonalizerPipeline({
                    inputCsv,
                    outputCsv,
                    apiKeys,
                    log,
                    productsToPull,
                    checkKlaviyo,
                    removeB2B,
                    jobRef: null,
                    updateStage
                });

                writePersonalizerStatus(jobId, {
                    status: 'completed',
                    completedAt: new Date().toISOString(),
                    result: {
                        shopifyStores: result.shopifyStores,
                        klaviyoStores: result.klaviyoStores,
                        productsFetched: result.productsFetched,
                        personalized: result.personalized,
                        estimatedCost: result.estimatedCost
                    }
                });
                console.log(`[${jobId}] ✓ Pipeline completed successfully`);
            } catch (error) {
                console.error(`[${jobId}] Pipeline error:`, error);
                writePersonalizerStatus(jobId, {
                    status: 'failed',
                    error: error.message,
                    completedAt: new Date().toISOString()
                });
            }
        })();

        res.status(201).json({
            jobId,
            message: 'Personalizer job started'
        });
    } catch (error) {
        console.error('Personalizer job creation error:', error);
        const status = error.statusCode || 500;
        res.status(status).json({ error: error.message || 'Failed to create personalizer job.' });
    }
});

// Download personalizer results
router.get('/jobs/personalizer/:jobId/result', async (req, res) => {
    const { jobId } = req.params;
    
    try {
        const jobDir = path.join(TMP_ROOT, 'jobs', jobId);
        const outputCsv = path.join(jobDir, 'personalized.csv');
        
        if (!fs.existsSync(outputCsv)) {
            return res.status(404).json({ error: 'Personalization results not found' });
        }
        
        const filename = `personalized-${jobId}.csv`;
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        
        const fileStream = fs.createReadStream(outputCsv);
        fileStream.pipe(res);
        
    } catch (error) {
        console.error('Personalizer result download error:', error);
        res.status(500).json({ error: 'Failed to download results' });
    }
});

export default router;
