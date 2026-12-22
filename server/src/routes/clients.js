/**
 * Clients API — tenant clients, segments, Instantly sync, and related SQL-backed state.
 */

import express from 'express';
import multer from 'multer';
import { parse as csvParse } from 'csv-parse/sync';
import { pool } from '../config/db.js';
import { verifyFirebaseToken as requireAuth } from '../middleware/auth.js';
import { resolveAgencyId } from '../utils/bearerAuth.js';
import {
    getOrCreateClient,
    getClientRowBySlug,
    resolveClientRow,
    deleteClientForAgency,
    clientRowToApi,
    patchClientRow,
    listClientSegments,
    upsertClientSegment,
    deleteClientSegment,
    listClientsForAgency,
    upsertClientBySlug
} from '../services/db/queries.js';
import {
    beginInstantlySyncRun,
    buildInstantlyWebhookTargetUrl,
    getInstantlySyncRun,
    getLatestInstantlySyncRun,
    listInstantlyLeadLabels,
    requestStopInstantlySyncRun,
    registerInstantlyWebhook
    ,
    syncClientEmailAccounts,
    fetchInstantlyCampaigns
} from '../services/instantlyState.js';
import { mergeLeadLabelsWithDefaults, normalizeLeadLabels } from '../services/warmFollowUpStatus.js';
import {
    choosePreferredCampaign,
    extractCampaignApiItems,
    getCsvValueByAliases,
    mapCsvEmailStatus,
    normalizeCampaignName,
    normalizeDomainForMatch,
    normalizeEmailForMatch,
    normalizeHeaderKey,
    normalizePersonName,
    shouldBackfillEmailStatus
} from '../utils/instantlyImportMerge.js';
import {
    htmlToPlainText,
    renderTemplate,
    resolveTemplateVars,
    sanitizeHtml
} from '../services/followUpSender.js';
import { resolveFollowUpDelivery, runFollowUpsForClient, varsForDelivery } from '../services/followUpSender.js';
import {
    getCleanupSettings,
    getLatestCleanupRun,
    previewCleanup,
    updateCleanupSettings
} from '../services/instantlyCleanup.js';
import {
    getPollReconcileSettings,
    updatePollReconcileSettings
} from '../services/instantlyPollReconcile.js';
import {
    getLatestRefillRun,
    getRefillSettings,
    listRefillCampaigns,
    previewRefill,
    runInstantlyRefill,
    updateRefillSettings
} from '../services/instantlyRefill.js';
import {
    assertFeedNotRunning,
    campaignHasEnabledFeed,
    createCampaignFeed,
    deleteCampaignFeed,
    getCampaignFeed,
    loadSendingOverview,
    runCampaignFeed,
    updateCampaignFeed
} from '../services/instantlyCampaignFeeds.js';
import { shouldUseAiFollowUpCopy } from '../services/warmFollowUpGeneration/prompt.js';
import {
    getGenerationRun,
    startFollowUpGeneration
} from '../services/warmFollowUpGeneration/index.js';
import {
    isWarmFollowUpWorkflowConfigured,
    triggerWarmFollowUpWorkflow
} from '../services/warmFollowUpGeneration/trigger.js';
import {
    loadInstantlyEventAnalytics,
    loadInstantlyEventAnalyticsCore,
    loadInstantlyEventAnalyticsDetails,
    parseAnalyticsCampaignId
} from '../utils/instantlyEventAnalytics.js';
import { resolveInstantlyAnalyticsPeriod } from '../utils/instantlyAnalyticsPeriods.js';
import { loadCoreAnalyticsWithSnapshot } from '../services/analyticsSnapshots.js';
import { loadSendingRunway } from '../services/sendingRunway.js';

const router = express.Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }
});

const CAMPAIGN_NAME_ALIASES = ['campaign name', 'campaign', 'campaign_name'];
const EMAIL_ALIASES = ['email', 'email address', 'lead email'];
const DOMAIN_ALIASES = ['domain', 'website', 'company domain', 'company website', 'url'];
const NAME_ALIASES = ['founder name', 'full name', 'name', 'founder_name', 'full_name'];
const FIRST_NAME_ALIASES = ['first name', 'first_name'];
const LAST_NAME_ALIASES = ['last name', 'last_name'];
const EMAIL_STATUS_ALIASES = ['email_status', 'email status', 'verification status', 'lookup_status'];
const MAX_BIND_PARAMS_PER_QUERY = 30000;
const DEFAULT_SUPABASE_URL = process.env.SUPABASE_URL || 'https://xfamwraegljpmvsdimrp.supabase.co';
const DEFAULT_SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY
    || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
    || 'sb_publishable_d2nU2wfLmfxCa4fjdyhRrw_T3pHokH3';
const INSTANTLY_EVENT_TYPE_LABELS = {
    all: 'All event types',
    email_sent: 'Email Sent',
    email_opened: 'Email Opened',
    email_link_clicked: 'Link Clicked',
    reply_received: 'Reply Received',
    email_bounced: 'Email Bounced',
    email_complained: 'Marked as spam',
    email_failed: 'Email Failed',
    lead_unsubscribed: 'Unsubscribed',
    lead_interested: 'Interested',
    lead_meeting_booked: 'Meeting Booked',
    lead_meeting_completed: 'Meeting Completed',
    lead_closed: 'Closed Won',
    lead_out_of_office: 'Out of Office',
    lead_not_interested: 'Not Interested',
    lead_wrong_person: 'Wrong Person',
    lead_neutral: 'Neutral',
    lead_no_show: 'No Show',
    state_sync: 'State Sync',
    unknown: 'Unknown'
};

function normalizeInstantlyEventType(eventType) {
    const normalized = String(eventType || '').trim().toLowerCase();
    if (!normalized) return 'unknown';
    if (normalized === 'reply' || normalized === 'replied') return 'reply_received';
    if (normalized.includes('bounce')) return 'email_bounced';
    return normalized;
}

function formatInstantlyEventTypeLabel(eventType) {
    const normalized = normalizeInstantlyEventType(eventType);
    if (INSTANTLY_EVENT_TYPE_LABELS[normalized]) {
        return INSTANTLY_EVENT_TYPE_LABELS[normalized];
    }

    return normalized
        .split(/[_\s-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

function buildInstantlyEventTypeFilterClause(eventType, tableAlias, placeholder) {
    const normalized = normalizeInstantlyEventType(eventType);
    if (!normalized || normalized === 'all') {
        return { clause: '', params: [], normalized: 'all' };
    }
    if (normalized === 'reply_received') {
        return {
            clause: ` AND LOWER(COALESCE(${tableAlias}.event_type, '')) IN ('reply_received', 'reply', 'replied')`,
            params: [],
            normalized
        };
    }
    if (normalized === 'email_bounced') {
        return {
            clause: ` AND LOWER(COALESCE(${tableAlias}.event_type, '')) LIKE '%bounce%'`,
            params: [],
            normalized
        };
    }

    return {
        clause: ` AND LOWER(COALESCE(${tableAlias}.event_type, '')) = ${placeholder}`,
        params: [normalized],
        normalized
    };
}

function setNoStoreHeaders(res) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
}

function chunkArray(items, size) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const chunks = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}

function buildHeaderLookup(rows) {
    const firstRow = rows[0] || {};
    const headerLookup = new Map();
    Object.keys(firstRow).forEach((header) => {
        const normalized = normalizeHeaderKey(header);
        if (!normalized || headerLookup.has(normalized)) return;
        headerLookup.set(normalized, header);
    });
    return headerLookup;
}

function hasAnyHeaderAlias(headerLookup, aliases) {
    return aliases.some((alias) => headerLookup.has(normalizeHeaderKey(alias)));
}

function extractContactNameFromRow(row, headerLookup) {
    const directName = getCsvValueByAliases(row, NAME_ALIASES, headerLookup);
    if (directName) return directName;

    const firstName = getCsvValueByAliases(row, FIRST_NAME_ALIASES, headerLookup);
    const lastName = getCsvValueByAliases(row, LAST_NAME_ALIASES, headerLookup);
    return `${firstName} ${lastName}`.trim();
}

async function requireClientWithInstantly(agencyId, clientIdOrSlug) {
    const row = await resolveClientRow(agencyId, clientIdOrSlug);
    if (!row) {
        const error = new Error('Client not found.');
        error.statusCode = 404;
        throw error;
    }
    const instantlyKey = String(row.instantly_key || '').trim();
    if (!instantlyKey) {
        const error = new Error('Client is missing Instantly API key.');
        error.statusCode = 400;
        throw error;
    }
    return { row, instantlyKey };
}

async function verifyAgencyIdFromRequest(req) {
    return resolveAgencyId(req);
}

router.get('/clients', requireAuth, async (req, res) => {
    try {
        const rows = await listClientsForAgency(req.agencyId);
        res.json({
            clients: rows.map((r) => ({
                id: r.slug,
                sqlId: r.id,
                name: r.name || r.slug,
                industry: r.industry || null,
                instantly_key: r.instantly_key || ''
            }))
        });
    } catch (error) {
        console.error('List clients error:', error);
        res.status(500).json({ error: 'Failed to list clients.' });
    }
});

// Create client via server (uses Admin SDK; bypasses client-side rules)
router.post('/clients', async (req, res) => {
    try {
        const { name, industry, instantly_key } = req.body || {};
        if (!name || typeof name !== 'string') return res.status(400).json({ error: 'Client name is required.' });
        const allowedIndustries = new Set(['ecom', 'saas', 'agency', 'local']);
        const industryVal = typeof industry === 'string' ? industry : '';
        if (!allowedIndustries.has(industryVal)) return res.status(400).json({ error: 'Invalid industry.' });

        const uid = await resolveAgencyId(req);
        const slug = name.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 60);
        await upsertClientBySlug(uid, {
            slug,
            name: name.trim(),
            industry: industryVal,
            instantly_key: (instantly_key || '').toString().trim()
        });

        res.status(201).json({ id: slug });
    } catch (error) {
        console.error('Client creation error:', error);
        const status = error.statusCode || 500;
        res.status(status).json({ error: error.message || 'Failed to create client.' });
    }
});

router.get('/clients/:id', requireAuth, async (req, res) => {
    try {
        const row = await resolveClientRow(req.agencyId, req.params.id);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        res.json({ client: clientRowToApi(row) });
    } catch (error) {
        console.error('GET client error:', error);
        res.status(500).json({ error: 'Failed to load client.' });
    }
});

router.patch('/clients/:id', requireAuth, async (req, res) => {
    try {
        const body = req.body || {};
        const row = await patchClientRow(req.agencyId, req.params.id, {
            name: body.name,
            industry: body.industry,
            instantly_key: body.instantly_key,
            ntfy_topic: body.ntfy_topic
        });
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        res.json({ client: clientRowToApi(row) });
    } catch (error) {
        console.error('PATCH client error:', error);
        res.status(500).json({ error: 'Failed to update client.' });
    }
});

router.get('/clients/:id/segments', requireAuth, async (req, res) => {
    try {
        const row = await resolveClientRow(req.agencyId, req.params.id);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const segments = await listClientSegments(req.agencyId, row.id);
        res.json({ segments });
    } catch (error) {
        console.error('List segments error:', error);
        res.status(500).json({ error: 'Failed to list segments.' });
    }
});

router.post('/clients/:id/segments', requireAuth, async (req, res) => {
    try {
        const row = await resolveClientRow(req.agencyId, req.params.id);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const { id, name, filters } = req.body || {};
        if (!name || typeof name !== 'string') {
            return res.status(400).json({ error: 'Segment name is required.' });
        }
        const segmentId = await upsertClientSegment(req.agencyId, row.id, {
            id,
            name: name.trim(),
            filters: filters || {}
        });
        res.status(201).json({ id: segmentId });
    } catch (error) {
        console.error('Upsert segment error:', error);
        res.status(500).json({ error: 'Failed to save segment.' });
    }
});

router.delete('/clients/:id/segments/:segmentId', requireAuth, async (req, res) => {
    try {
        const row = await resolveClientRow(req.agencyId, req.params.id);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const ok = await deleteClientSegment(req.agencyId, row.id, req.params.segmentId);
        if (!ok) return res.status(404).json({ error: 'Segment not found.' });
        res.json({ ok: true });
    } catch (error) {
        console.error('Delete segment error:', error);
        res.status(500).json({ error: 'Failed to delete segment.' });
    }
});

router.post('/clients/:id/delete', async (req, res) => {
    try {
        const clientId = req.params.id;
        if (!clientId) return res.status(400).json({ error: 'Missing client id.' });
        const agencyId = await resolveAgencyId(req);
        const deleted = await deleteClientForAgency(agencyId, clientId);
        if (!deleted) return res.status(404).json({ error: 'Client not found.' });
        res.json({ ok: true });
    } catch (error) {
        const status = error.statusCode || 500;
        console.error('Client delete error:', error);
        res.status(status).json({ error: error.message || 'Failed to delete client.' });
    }
});

// Fetch Instantly campaigns for a client and store as subcollection 'campaigns'
router.post('/clients/:id/campaigns', async (req, res) => {
    try {
        console.log('[campaigns] incoming request', {
            path: req.path,
            params: req.params,
            hasBody: !!req.body,
        });
        const clientId = req.params.id;
        if (!clientId) return res.status(400).json({ error: 'Missing client id.' });

        const uid = await resolveAgencyId(req);
        console.log('[campaigns] verified user', { uid, clientId });

        const clientRow = await getClientRowBySlug(uid, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found.' });
        const instantlyKey = (clientRow.instantly_key || '').toString().trim();
        if (!instantlyKey) return res.status(400).json({ error: 'Client is missing Instantly API key.' });

        // Fetch campaigns from Instantly API (prefer v2) for last N days
        const daysStr = (req.query?.days || '').toString();
        const days = Number.isFinite(Number(daysStr)) && Number(daysStr) > 0 ? Number(daysStr) : 90;
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
        console.log('[campaigns] window', { days, since: since.toISOString() });
        let campaigns = [];
        // Paged: a bare /api/v2/campaigns call only returns the first 10 campaigns.
        const fetchInstantlyCampaignsV2 = (key) => fetchInstantlyCampaigns(key);
        try {
            let items = [];
            try {
                items = await fetchInstantlyCampaignsV2(instantlyKey);
            } catch (e2) {
                console.warn('Instantly v2 failed:', e2?.message || e2);
                // Do not fallback to v1 since route may be deprecated; surface error
                throw e2;
            }
            console.log('[campaigns] fetched items', { count: Array.isArray(items) ? items.length : 0 });
            campaigns = items.filter(c => {
                const createdRaw = c.timestamp_created || c.createdAt || c.created_at || c.created || c.created_at_utc || null;
                const created = createdRaw ? new Date(createdRaw) : null;
                return created && created instanceof Date && !isNaN(created.getTime()) && created >= since;
            });
            console.log('[campaigns] filtered items (lastNd)', { count: campaigns.length });
        } catch (err) {
            console.error('Instantly fetch campaigns error:', err?.message);
            return res.status(502).json({ error: 'Failed to fetch campaigns from Instantly.' });
        }

        // Sync campaigns to SQL (instantly_campaigns table)
        try {
            if (campaigns.length > 0) {
                const sqlClientId = await getOrCreateClient(uid, clientId);

                // Build bulk upsert query
                const values = [];
                const params = [];
                let paramIndex = 1;

                campaigns.forEach((c) => {
                    const instantlyId = (c.id || c.campaignId || c.uuid || c._id || '').toString();
                    const name = c.name || c.title || c.campaign_name || '';
                    const created = c.timestamp_created || c.createdAt || c.created_at || c.created || c.created_at_utc || null;
                    const startDate = created ? new Date(created) : null;

                    params.push(uid, sqlClientId, instantlyId, name, startDate, typeof c.status !== 'undefined' ? Number(c.status) : (c.state ?? null), JSON.stringify(c));
                    values.push(`($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}::jsonb, NOW())`);
                    paramIndex += 7;
                });

                const query = `
                    INSERT INTO instantly_campaigns (
                        agency_id, client_id, instantly_campaign_id, name, start_date, status, raw_campaign_payload, last_synced_at
                    )
                    VALUES ${values.join(', ')}
                    ON CONFLICT (agency_id, client_id, instantly_campaign_id)
                    DO UPDATE SET 
                        name = EXCLUDED.name,
                        start_date = COALESCE(EXCLUDED.start_date, instantly_campaigns.start_date),
                        status = COALESCE(EXCLUDED.status, instantly_campaigns.status),
                        raw_campaign_payload = EXCLUDED.raw_campaign_payload,
                        last_synced_at = EXCLUDED.last_synced_at
                `;

                await pool.query(query, params);
                console.log('[campaigns] synced to SQL', { count: campaigns.length, sqlClientId });
            }
        } catch (sqlErr) {
            console.error('[campaigns] failed to sync to SQL', sqlErr?.message || sqlErr);
            // Don't fail the request if SQL sync fails
        }

        // Return count
        res.json({ count: campaigns.length });
    } catch (error) {
        console.error('Client campaigns sync error:', error);
        res.status(500).json({ error: 'Failed to sync campaigns.' });
    }
});

router.post('/clients/:id/instantly/webhook', async (req, res) => {
    try {
        const { rotateSecret = false } = req.body || {};
        const clientSlug = req.params.id;
        if (!clientSlug) return res.status(400).json({ error: 'Missing client id.' });

        const agencyId = await resolveAgencyId(req);
        const { instantlyKey } = await requireClientWithInstantly(agencyId, clientSlug);

        const targetUrl = buildInstantlyWebhookTargetUrl(req, agencyId, clientSlug);
        if (!targetUrl) return res.status(400).json({ error: 'Could not determine webhook target URL.' });

        await getOrCreateClient(agencyId, clientSlug);
        const result = await registerInstantlyWebhook({
            agencyId,
            clientSlug,
            instantlyKey,
            targetUrl,
            rotateSecret: !!rotateSecret
        });

        res.json({
            clientId: result.clientId,
            webhookId: result.webhook?.id || null,
            targetUrl: result.webhook?.target_hook_url || targetUrl,
            status: result.webhook?.status ?? null,
            secret: result.secret
        });
    } catch (error) {
        const status = error.statusCode || 500;
        console.error('Error registering Instantly webhook:', error);
        res.status(status).json({ error: error.message || 'Failed to register Instantly webhook.' });
    }
});

router.post('/clients/:id/instantly/sync', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const clientSlug = req.params.id;
        if (!clientSlug) return res.status(400).json({ error: 'Missing client id.' });

        const agencyId = await resolveAgencyId(req);
        const { instantlyKey } = await requireClientWithInstantly(agencyId, clientSlug);
        const instantlyCampaignId = String(req.body?.instantlyCampaignId || '').trim() || null;

        const result = await beginInstantlySyncRun({
            agencyId,
            clientSlug,
            instantlyKey,
            instantlyCampaignId,
            triggerSource: 'manual',
            logger: (message) => console.log(`[instantly-sync][${agencyId}/${clientSlug}] ${message}`)
        });

        res.status(result.alreadyRunning ? 200 : 202).json({
            run: result.run,
            alreadyRunning: result.alreadyRunning
        });
    } catch (error) {
        console.error('Error syncing Instantly state:', error);
        if (String(error?.message || '').startsWith('Instantly campaign not found:')) {
            return res.status(404).json({ error: error.message });
        }
        res.status(500).json({ error: 'Failed to sync Instantly state.' });
    }
});

router.post('/clients/:id/instantly/email-accounts/sync', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const clientSlug = req.params.id;
        if (!clientSlug) return res.status(400).json({ error: 'Missing client id.' });

        const agencyId = await resolveAgencyId(req);
        const { instantlyKey } = await requireClientWithInstantly(agencyId, clientSlug);

        const result = await syncClientEmailAccounts({
            agencyId,
            clientSlug,
            instantlyKey,
            logger: (message) => console.log(`[instantly-email-accounts][${agencyId}/${clientSlug}] ${message}`)
        });

        res.json(result);
    } catch (error) {
        console.error('Error syncing Instantly email accounts:', error);
        res.status(500).json({ error: 'Failed to sync Instantly email accounts.' });
    }
});

// List the client's Instantly lead labels (interest statuses) for the
// Warm Follow Ups status picker.
router.get('/clients/:clientId/instantly/lead-labels', requireAuth, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const { instantlyKey } = await requireClientWithInstantly(req.agencyId, req.params.clientId);
        const rawLabels = await listInstantlyLeadLabels(instantlyKey);
        res.json({ labels: mergeLeadLabelsWithDefaults(normalizeLeadLabels(rawLabels)) });
    } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 502;
        console.error('GET instantly lead-labels error:', error?.message || error);
        res.status(statusCode).json({ error: error?.statusCode ? error.message : 'Failed to fetch Instantly lead labels.' });
    }
});

// Automatic Instantly lead cleanup (Sending tab): settings, what a run would
// delete right now, and the latest run's summary.
router.get('/clients/:clientId/instantly-cleanup', requireAuth, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const settings = await getCleanupSettings(row.id);
        const instantlyKey = String(row.instantly_key || '').trim();
        let preview = null;
        let previewError = null;
        if (instantlyKey) {
            try {
                preview = await previewCleanup({ clientSqlId: row.id, instantlyKey, days: settings.days });
            } catch (error) {
                previewError = error?.message || 'Preview failed';
            }
        } else {
            previewError = 'Client is missing Instantly API key.';
        }
        res.json({ settings, preview, previewError, lastRun: await getLatestCleanupRun(row.id) });
    } catch (error) {
        console.error('GET instantly-cleanup error:', error?.message || error);
        res.status(500).json({ error: 'Failed to load Instantly cleanup settings.' });
    }
});

// Body: { enabled?: boolean, days?: integer 1–365 }
router.put('/clients/:clientId/instantly-cleanup', requireAuth, async (req, res) => {
    try {
        const body = req.body || {};
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
            return res.status(400).json({ error: 'enabled must be a boolean.' });
        }
        if (body.days !== undefined && (!Number.isInteger(body.days) || body.days < 1 || body.days > 365)) {
            return res.status(400).json({ error: 'days must be a whole number between 1 and 365.' });
        }
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const settings = await updateCleanupSettings(row.id, { enabled: body.enabled, days: body.days });
        res.json({ settings });
    } catch (error) {
        console.error('PUT instantly-cleanup error:', error?.message || error);
        res.status(500).json({ error: 'Failed to save Instantly cleanup settings.' });
    }
});

// Webhook stand-in: poll Instantly for interested leads when a webhook cannot be linked.
router.get('/clients/:clientId/instantly-poll', requireAuth, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const settings = await getPollReconcileSettings(row.id);
        res.json({ settings });
    } catch (error) {
        console.error('GET instantly-poll error:', error?.message || error);
        res.status(500).json({ error: 'Failed to load Instantly reply poll settings.' });
    }
});

router.put('/clients/:clientId/instantly-poll', requireAuth, async (req, res) => {
    try {
        const body = req.body || {};
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
            return res.status(400).json({ error: 'enabled must be a boolean.' });
        }
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        if (body.enabled === true && !String(row.instantly_key || '').trim()) {
            return res.status(400).json({ error: 'Add an Instantly API key before turning the reply poll on.' });
        }
        const settings = await updatePollReconcileSettings(row.id, { enabled: body.enabled });
        res.json({ settings });
    } catch (error) {
        console.error('PUT instantly-poll error:', error?.message || error);
        res.status(500).json({ error: 'Failed to save Instantly reply poll settings.' });
    }
});

// Automatic Instantly lead refill from the lead bank (Sending tab): settings, the campaigns it can
// target and the latest run. The preview is separate because it scans the lead bank.
router.get('/clients/:clientId/instantly-refill', requireAuth, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const [settings, campaigns, lastRun] = await Promise.all([
            getRefillSettings(row.id),
            listRefillCampaigns(req.agencyId, row.id),
            getLatestRefillRun(row.id)
        ]);
        res.json({ settings, campaigns, lastRun, hasInstantlyKey: Boolean(String(row.instantly_key || '').trim()) });
    } catch (error) {
        console.error('GET instantly-refill error:', error?.message || error);
        res.status(500).json({ error: 'Failed to load Instantly refill settings.' });
    }
});

router.get('/clients/:clientId/instantly-refill/preview', requireAuth, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const { row, instantlyKey } = await requireClientWithInstantly(req.agencyId, req.params.clientId);
        res.json(await previewRefill({ agencyId: req.agencyId, clientSqlId: Number(row.id), instantlyKey }));
    } catch (error) {
        console.error('GET instantly-refill preview error:', error?.message || error);
        res.status(error?.statusCode || 502).json({ error: error?.message || 'Failed to preview the refill.' });
    }
});

// Body: { enabled?: boolean, campaignId?: string | null, cooldownDays?: 30–365, backlogDays?: 1–5 }
router.put('/clients/:clientId/instantly-refill', requireAuth, async (req, res) => {
    try {
        const body = req.body || {};
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
            return res.status(400).json({ error: 'enabled must be a boolean.' });
        }
        if (body.cooldownDays !== undefined && (!Number.isInteger(body.cooldownDays) || body.cooldownDays < 30 || body.cooldownDays > 365)) {
            return res.status(400).json({ error: 'cooldownDays must be a whole number between 30 and 365.' });
        }
        if (body.backlogDays !== undefined && (!Number.isInteger(body.backlogDays) || body.backlogDays < 1 || body.backlogDays > 5)) {
            return res.status(400).json({ error: 'backlogDays must be a whole number between 1 and 5.' });
        }
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        if (body.campaignId !== undefined && body.campaignId !== null) {
            const campaigns = await listRefillCampaigns(req.agencyId, row.id);
            if (!campaigns.some((c) => c.id === body.campaignId)) {
                return res.status(400).json({ error: 'Unknown campaign for this client. Sync Instantly first.' });
            }
        }
        const current = await getRefillSettings(row.id);
        const campaignAfter = body.campaignId !== undefined ? body.campaignId : current?.campaign_id;
        if (body.enabled === true && !campaignAfter) {
            return res.status(400).json({ error: 'Pick a campaign before turning the refill on.' });
        }
        const enabledAfter = body.enabled !== undefined ? body.enabled : current?.enabled;
        if (enabledAfter && await campaignHasEnabledFeed(row.id, campaignAfter)) {
            return res.status(409).json({ error: 'A campaign feed already fills this campaign. Turn the feed off first.' });
        }
        const settings = await updateRefillSettings(row.id, {
            enabled: body.enabled,
            campaignId: body.campaignId,
            cooldownDays: body.cooldownDays,
            backlogDays: body.backlogDays
        });
        res.json({ settings });
    } catch (error) {
        console.error('PUT instantly-refill error:', error?.message || error);
        res.status(500).json({ error: 'Failed to save Instantly refill settings.' });
    }
});

// Start a run now (in the background; the Sending tab polls the latest run).
router.post('/clients/:clientId/instantly-refill/run', requireAuth, async (req, res) => {
    try {
        const { row, instantlyKey } = await requireClientWithInstantly(req.agencyId, req.params.clientId);
        const lastRun = await getLatestRefillRun(row.id);
        if (lastRun?.status === 'running' && Date.now() - new Date(lastRun.started_at).getTime() < 6 * 60 * 60 * 1000) {
            return res.status(409).json({ error: 'A refill is already running.' });
        }
        const settings = await getRefillSettings(row.id);
        if (!settings?.campaign_id) return res.status(400).json({ error: 'Pick a campaign first.' });
        const label = `${req.agencyId}/${row.slug}`;
        void runInstantlyRefill({
            agencyId: req.agencyId,
            clientSqlId: Number(row.id),
            clientSlug: row.slug,
            instantlyKey,
            triggerSource: 'manual',
            force: true,
            logger: (m) => console.log(`[instantly-refill][${label}] ${m}`)
        }).catch((error) => console.error(`[instantly-refill][${label}] failed:`, error?.message || error));
        res.status(202).json({ started: true });
    } catch (error) {
        console.error('POST instantly-refill run error:', error?.message || error);
        res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to start the refill.' });
    }
});

// Sending tab: the Instantly plan's lead allowance, leads in Instantly per
// campaign, and campaign feeds (each campaign fed from its own lead list).
router.get('/clients/:clientId/sending', requireAuth, async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        res.json(await loadSendingOverview({
            agencyId: req.agencyId,
            clientSqlId: Number(row.id),
            instantlyKey: String(row.instantly_key || '').trim() || null,
            refresh: String(req.query?.refresh || '') === '1'
        }));
    } catch (error) {
        console.error('GET sending error:', error?.message || error);
        res.status(error?.statusCode || 500).json({ error: error?.statusCode ? error.message : 'Failed to load the Sending tab.' });
    }
});

function parseFeedBody(body, { requireCampaign = false } = {}) {
    const out = {};
    if (requireCampaign || body.campaignId !== undefined) {
        if (typeof body.campaignId !== 'string' || !body.campaignId.trim()) return { error: 'campaignId is required.' };
        out.campaignId = body.campaignId.trim();
    }
    if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') return { error: 'enabled must be a boolean.' };
        out.enabled = body.enabled;
    }
    if (body.leadListId !== undefined) {
        if (body.leadListId !== null && (!Number.isInteger(body.leadListId) || body.leadListId <= 0)) {
            return { error: 'leadListId must be a list id or null.' };
        }
        out.leadListId = body.leadListId;
    }
    if (body.backlogDays !== undefined) {
        if (!Number.isInteger(body.backlogDays) || body.backlogDays < 1 || body.backlogDays > 5) {
            return { error: 'backlogDays must be a whole number between 1 and 5.' };
        }
        out.backlogDays = body.backlogDays;
    }
    return { value: out };
}

function parseFeedId(raw) {
    const id = Number.parseInt(String(raw ?? ''), 10);
    return Number.isInteger(id) && id > 0 ? id : null;
}

// Body: { campaignId: string, leadListId?: number | null, backlogDays?: 1–5 }. Created off.
router.post('/clients/:clientId/sending/feeds', requireAuth, async (req, res) => {
    try {
        const parsed = parseFeedBody(req.body || {}, { requireCampaign: true });
        if (parsed.error) return res.status(400).json({ error: parsed.error });
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const { campaignId, leadListId, backlogDays } = parsed.value;
        const feed = await createCampaignFeed(req.agencyId, Number(row.id), { campaignId, leadListId, backlogDays });
        res.status(201).json({ feed });
    } catch (error) {
        console.error('POST sending feed error:', error?.message || error);
        res.status(error?.statusCode || 500).json({ error: error?.statusCode ? error.message : 'Failed to add the campaign.' });
    }
});

// Body: { enabled?: boolean, leadListId?: number | null, backlogDays?: 1–5 }
router.put('/clients/:clientId/sending/feeds/:feedId', requireAuth, async (req, res) => {
    try {
        const feedId = parseFeedId(req.params.feedId);
        if (!feedId) return res.status(400).json({ error: 'Invalid feed id.' });
        const parsed = parseFeedBody(req.body || {});
        if (parsed.error) return res.status(400).json({ error: parsed.error });
        if (parsed.value.campaignId !== undefined) {
            return res.status(400).json({ error: 'A feed\'s campaign can\'t be changed; remove it and add the other campaign.' });
        }
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        const feed = await updateCampaignFeed(req.agencyId, Number(row.id), feedId, parsed.value);
        res.json({ feed });
    } catch (error) {
        console.error('PUT sending feed error:', error?.message || error);
        res.status(error?.statusCode || 500).json({ error: error?.statusCode ? error.message : 'Failed to save the feed.' });
    }
});

router.delete('/clients/:clientId/sending/feeds/:feedId', requireAuth, async (req, res) => {
    try {
        const feedId = parseFeedId(req.params.feedId);
        if (!feedId) return res.status(400).json({ error: 'Invalid feed id.' });
        const row = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!row) return res.status(404).json({ error: 'Client not found.' });
        await assertFeedNotRunning(feedId);
        const removed = await deleteCampaignFeed(req.agencyId, Number(row.id), feedId);
        if (!removed) return res.status(404).json({ error: 'Feed not found.' });
        res.json({ removed: true });
    } catch (error) {
        console.error('DELETE sending feed error:', error?.message || error);
        res.status(error?.statusCode || 500).json({ error: error?.statusCode ? error.message : 'Failed to remove the feed.' });
    }
});

// Start a feed run now, even when the feed is off (in the background; the tab polls).
router.post('/clients/:clientId/sending/feeds/:feedId/run', requireAuth, async (req, res) => {
    try {
        const feedId = parseFeedId(req.params.feedId);
        if (!feedId) return res.status(400).json({ error: 'Invalid feed id.' });
        const { row } = await requireClientWithInstantly(req.agencyId, req.params.clientId);
        const feed = await getCampaignFeed(req.agencyId, Number(row.id), feedId);
        if (!feed) return res.status(404).json({ error: 'Feed not found.' });
        if (!feed.lead_list_id) return res.status(400).json({ error: 'Pick a lead list first.' });
        const refill = await getRefillSettings(row.id);
        if (refill?.enabled && refill.campaign_id === feed.campaign_id) {
            return res.status(409).json({ error: 'The lead bank refill already fills this campaign. Turn it off first.' });
        }
        await assertFeedNotRunning(feedId);
        const label = `${req.agencyId}/${row.slug} feed ${feedId}`;
        void runCampaignFeed({
            feedId,
            triggerSource: 'manual',
            force: true,
            logger: (m) => console.log(`[instantly-refill][${label}] ${m}`)
        }).catch((error) => console.error(`[instantly-refill][${label}] failed:`, error?.message || error));
        res.status(202).json({ started: true });
    } catch (error) {
        console.error('POST sending feed run error:', error?.message || error);
        res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to start the feed.' });
    }
});

// Persist which Instantly status is applied after an autoresponder send.
// Body: { interest_value: number, label: string } to set, or both null to clear.
router.put('/clients/:clientId/warm-follow-up-status', requireAuth, async (req, res) => {
    try {
        const body = req.body || {};
        const rawValue = body.interest_value;
        const rawLabel = body.label;

        let interestValue = null;
        let label = null;
        if (rawValue !== null && rawValue !== undefined) {
            interestValue = Number(rawValue);
            if (!Number.isInteger(interestValue)) {
                return res.status(400).json({ error: 'interest_value must be an integer or null.' });
            }
            label = String(rawLabel || '').trim();
            if (!label) {
                return res.status(400).json({ error: 'label is required when interest_value is set.' });
            }
        }

        const clientRow = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found.' });

        await pool.query(
            `UPDATE clients
             SET warm_follow_up_interest_value = $1,
                 warm_follow_up_interest_label = $2,
                 updated_at = NOW()
             WHERE id = $3`,
            [interestValue, label, clientRow.id]
        );
        res.json({
            warm_follow_up_status: interestValue === null ? null : { interest_value: interestValue, label }
        });
    } catch (error) {
        console.error('PUT warm-follow-up-status error:', error);
        res.status(500).json({ error: 'Failed to save warm follow-up status.' });
    }
});

router.post('/clients/:id/follow-ups/run-now', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const { dryRun = false } = req.body || {};
        const clientSlug = req.params.id;
        if (!clientSlug) return res.status(400).json({ error: 'Missing client id.' });

        const agencyId = await resolveAgencyId(req);
        const { row, instantlyKey } = await requireClientWithInstantly(agencyId, clientSlug);
        const sqlClientId = row.id;
        const summary = await runFollowUpsForClient({
            agencyId,
            clientSlug,
            instantlyKey,
            clientId: sqlClientId,
            dryRun: dryRun === true,
            logger: (message) => console.log(`[follow-ups-run-now][${agencyId}/${clientSlug}] ${message}`)
        });

        res.json({
            clientId: sqlClientId,
            dryRun: dryRun === true,
            summary
        });
    } catch (error) {
        console.error('Error running follow-ups now:', error);
        res.status(500).json({ error: 'Failed to run follow-ups now.' });
    }
});

router.get('/clients/:id/instantly/sync-runs/latest', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const clientSlug = req.params.id;
        if (!clientSlug) return res.status(400).json({ error: 'Missing client id.' });

        const agencyId = await verifyAgencyIdFromRequest(req);
        const run = await getLatestInstantlySyncRun({ agencyId, clientSlug });
        res.json({ run });
    } catch (error) {
        const statusCode = Number(error?.statusCode || 500);
        console.error('Error fetching latest Instantly sync run:', error);
        res.status(statusCode).json({ error: error?.message || 'Failed to fetch latest Instantly sync run.' });
    }
});

router.get('/clients/:id/instantly/sync-runs/:runId', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const clientSlug = req.params.id;
        const runId = Number.parseInt(req.params.runId, 10);
        if (!clientSlug) return res.status(400).json({ error: 'Missing client id.' });
        if (!Number.isInteger(runId) || runId <= 0) return res.status(400).json({ error: 'Invalid sync run id.' });

        const agencyId = await verifyAgencyIdFromRequest(req);
        const run = await getInstantlySyncRun({ agencyId, clientSlug, runId });
        if (!run) return res.status(404).json({ error: 'Sync run not found.' });
        res.json({ run });
    } catch (error) {
        const statusCode = Number(error?.statusCode || 500);
        console.error('Error fetching Instantly sync run:', error);
        res.status(statusCode).json({ error: error?.message || 'Failed to fetch Instantly sync run.' });
    }
});

router.post('/clients/:id/instantly/sync-runs/:runId/stop', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const clientSlug = req.params.id;
        const runId = Number.parseInt(req.params.runId, 10);
        if (!clientSlug) return res.status(400).json({ error: 'Missing client id.' });
        if (!Number.isInteger(runId) || runId <= 0) return res.status(400).json({ error: 'Invalid sync run id.' });

        const agencyId = await verifyAgencyIdFromRequest(req);
        const run = await requestStopInstantlySyncRun({ agencyId, clientSlug, runId });
        res.json({ run });
    } catch (error) {
        const statusCode = Number(error?.statusCode || 500);
        console.error('Error stopping Instantly sync run:', error);
        res.status(statusCode).json({ error: error?.message || 'Failed to stop Instantly sync run.' });
    }
});

const INSTANTLY_ANALYTICS_SUMMARY_DEFAULTS = {
    total_events: 0,
    unique_contacts: 0,
    unique_campaigns: 0,
    emails_sent: 0,
    contacts_emailed: 0,
    meetings_booked: 0,
    reply_events: 0,
    bounce_events: 0,
    first_event_at: null,
    last_event_at: null,
    positive_replies: 0,
    replied_contacts: 0,
    bounced_contacts: 0
};

function buildInstantlyAnalyticsRealtimeConfig() {
    try {
        const wsUrl = new URL(DEFAULT_SUPABASE_URL);
        wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
        wsUrl.pathname = '/realtime/v1/websocket';
        wsUrl.search = '';
        wsUrl.searchParams.set('apikey', DEFAULT_SUPABASE_PUBLISHABLE_KEY);
        wsUrl.searchParams.set('vsn', '1.0.0');
        return {
            websocketUrl: wsUrl.toString(),
            supabaseUrl: DEFAULT_SUPABASE_URL,
            publishableKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY
        };
    } catch {
        return null;
    }
}

function buildInstantlyAnalyticsEventTypes(eventTypeRows = []) {
    return [
        { value: 'all', label: formatInstantlyEventTypeLabel('all') },
        ...Array.from(
            new Map(
                eventTypeRows
                    .map((row) => normalizeInstantlyEventType(row.event_type))
                    .filter(Boolean)
                    .map((value) => [value, { value, label: formatInstantlyEventTypeLabel(value) }])
            ).values()
        )
    ];
}

function buildInstantlyAnalyticsPayload({
    sqlClientId,
    periodConfig,
    eventTypeFilter,
    campaignId = null,
    analytics,
    scope,
    availableEventTypes = [{ value: 'all', label: formatInstantlyEventTypeLabel('all') }]
}) {
    return {
        scope,
        clientSqlId: sqlClientId,
        realtimeConfig: buildInstantlyAnalyticsRealtimeConfig(),
        window: {
            period: periodConfig.period,
            label: periodConfig.label,
            bucketUnit: periodConfig.bucketUnit,
            startAt: new Date(analytics.byHour[0]?.bucket || Date.now()).toISOString(),
            endAt: new Date(analytics.byHour[analytics.byHour.length - 1]?.bucket || Date.now()).toISOString()
        },
        eventType: {
            value: eventTypeFilter.normalized,
            label: formatInstantlyEventTypeLabel(eventTypeFilter.normalized)
        },
        campaign: {
            id: campaignId
        },
        availableEventTypes,
        summary: {
            ...INSTANTLY_ANALYTICS_SUMMARY_DEFAULTS,
            ...(analytics.summary || {}),
            ...(analytics.replyBounceStats || {})
        },
        byHour: analytics.byHour || [],
        recentEvents: analytics.recentEvents || []
    };
}

/**
 * Sending runway: sending days until active campaigns stop starting new
 * prospects, from live Instantly campaign + inbox settings. ?refresh=1 skips
 * the 15-minute cache.
 */
router.get('/clients/:clientId/analytics/runway', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const agencyId = await verifyAgencyIdFromRequest(req);
        const { row, instantlyKey } = await requireClientWithInstantly(agencyId, req.params.clientId);
        const runway = await loadSendingRunway({
            pool,
            agencyId,
            sqlClientId: Number(row.id),
            instantlyKey,
            refresh: String(req.query?.refresh || '') === '1'
        });
        res.json(runway);
    } catch (error) {
        console.error('Sending runway error:', error?.message || error);
        res.status(error?.statusCode || 502).json({ error: error?.message || 'Failed to compute sending runway.' });
    }
});

router.get('/clients/:clientId/analytics/instantly-events', async (req, res) => {
    try {
        setNoStoreHeaders(res);

        const { clientId } = req.params;
        const agencyId = await verifyAgencyIdFromRequest(req);
        const sqlClientId = await getOrCreateClient(agencyId, clientId);
        let periodConfig;
        try {
            periodConfig = resolveInstantlyAnalyticsPeriod(req.query?.period || '24h');
        } catch (error) {
            return res.status(error?.statusCode || 400).json({ error: error.message });
        }
        const requestedEventType = String(req.query?.eventType || 'all').trim().toLowerCase();
        const eventTypeFilter = buildInstantlyEventTypeFilterClause(requestedEventType, 'cie', '$3');
        const campaignId = parseAnalyticsCampaignId(req.query?.campaignId);
        const requestedScope = String(req.query?.scope || 'full').trim().toLowerCase();
        const scope = requestedScope === 'core' || requestedScope === 'details' ? requestedScope : 'full';

        const loadArgs = {
            pool,
            agencyId,
            sqlClientId,
            periodConfig,
            eventTypeFilter,
            campaignId
        };

        if (scope === 'core') {
            // All-campaigns presets read the precomputed snapshot (refreshed every ~10 min);
            // a campaign filter or a custom range computes live.
            const { analytics, computedAt } = campaignId || periodConfig.custom
                ? { analytics: await loadInstantlyEventAnalyticsCore(loadArgs), computedAt: new Date() }
                : await loadCoreAnalyticsWithSnapshot({ pool, agencyId, sqlClientId, periodConfig });
            return res.json({
                ...buildInstantlyAnalyticsPayload({
                    sqlClientId,
                    periodConfig,
                    eventTypeFilter,
                    campaignId,
                    analytics,
                    scope: 'core'
                }),
                computedAt: new Date(computedAt).toISOString()
            });
        }

        if (scope === 'details') {
            const analytics = await loadInstantlyEventAnalyticsDetails(loadArgs);
            return res.json(buildInstantlyAnalyticsPayload({
                sqlClientId,
                periodConfig,
                eventTypeFilter,
                campaignId,
                analytics,
                scope: 'details',
                availableEventTypes: buildInstantlyAnalyticsEventTypes(analytics.eventTypeRows)
            }));
        }

        const analytics = await loadInstantlyEventAnalytics(loadArgs);
        res.json(buildInstantlyAnalyticsPayload({
            sqlClientId,
            periodConfig,
            eventTypeFilter,
            campaignId,
            analytics,
            scope: 'full',
            availableEventTypes: buildInstantlyAnalyticsEventTypes(analytics.eventTypeRows)
        }));
    } catch (error) {
        const statusCode = Number(error?.statusCode || 500);
        console.error('Error fetching Instantly event analytics:', error);
        res.status(statusCode).json({ error: error?.message || 'Failed to fetch Instantly event analytics.' });
    }
});

// GET /api/clients/:id/campaigns/list - Fetch campaigns from SQL for dropdown
router.get('/clients/:clientId/campaigns/list', requireAuth, async (req, res) => {
    try {
        const { clientId } = req.params;
        const agencyId = req.agencyId || req.query.agencyId;

        console.log('[campaigns/list] Request:', { clientId, agencyId });

        if (!agencyId) {
            return res.status(400).json({ error: 'Missing agencyId.' });
        }

        // Get or create SQL client_id using the Firestore client slug
        const sqlClientId = await getOrCreateClient(agencyId, clientId);
        console.log('[campaigns/list] SQL client_id:', sqlClientId);
        
        // Fetch campaigns from SQL
        const campaignsResult = await pool.query(
            `SELECT id, name, instantly_campaign_id, start_date
             FROM instantly_campaigns
             WHERE client_id = $1 AND agency_id = $2
             ORDER BY start_date DESC NULLS LAST, name ASC`,
            [sqlClientId, agencyId]
        );
        
        console.log('[campaigns/list] Found campaigns:', campaignsResult.rows.length);
        
        res.json({ campaigns: campaignsResult.rows });
    } catch (error) {
        console.error('Error fetching campaigns list:', error);
        res.status(500).json({ error: 'Failed to fetch campaigns list.' });
    }
});

// POST /api/clients/:clientId/instantly-import/merge - Merge Instantly CSV into SQL (no-delete)
router.post('/clients/:clientId/instantly-import/merge', upload.single('file'), async (req, res) => {
    try {
        const { clientId } = req.params;
        const notesRaw = String(req.body?.notes || '').trim();
        const campaignNameOverridesRaw = String(req.body?.campaignNameOverrides || '').trim();
        const file = req.file;

        if (!clientId) return res.status(400).json({ error: 'Missing client id.' });
        if (!file?.buffer) return res.status(400).json({ error: 'Missing CSV file upload.' });

        const uid = await resolveAgencyId(req);
        const clientRow = await resolveClientRow(uid, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found.' });

        const instantlyKey = String(clientRow.instantly_key || '').trim();
        if (!instantlyKey) {
            return res.status(400).json({ error: 'Client has no Instantly API key configured.' });
        }

        let rows;
        try {
            rows = csvParse(file.buffer.toString('utf8'), {
                columns: true,
                skip_empty_lines: true,
                trim: true,
                bom: true,
                relax_column_count: true,
                relax_quotes: true,
                skip_records_with_error: true
            });
        } catch (error) {
            console.error('[instantly-import/merge] CSV parse failed:', error?.message || error);
            return res.status(400).json({ error: 'Malformed CSV file.' });
        }

        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ error: 'CSV file contains no data rows.' });
        }

        const headerLookup = buildHeaderLookup(rows);
        if (!hasAnyHeaderAlias(headerLookup, CAMPAIGN_NAME_ALIASES)) {
            return res.status(400).json({ error: 'Missing required "Campaign Name" column.' });
        }

        const sqlClientId = await getOrCreateClient(uid, clientId);
        let campaignNameOverridesInput = {};
        if (campaignNameOverridesRaw) {
            try {
                const parsed = JSON.parse(campaignNameOverridesRaw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    return res.status(400).json({ error: 'campaignNameOverrides must be a JSON object.' });
                }
                campaignNameOverridesInput = parsed;
            } catch {
                return res.status(400).json({ error: 'campaignNameOverrides must be valid JSON.' });
            }
        }

        // Fetch campaigns from Instantly API (live) and resolve duplicate names deterministically
        // Paged: a bare /api/v2/campaigns call only returns the first 10 campaigns.
        let instantlyItems;
        try {
            instantlyItems = await fetchInstantlyCampaigns(instantlyKey);
        } catch (err) {
            console.error('[instantly-import/merge] Instantly campaigns fetch failed:', err?.message || err);
            return res.status(502).json({ error: 'Failed to fetch campaigns from Instantly API.' });
        }
        const parsedCampaigns = instantlyItems
            .map((item) => {
                const instantlyCampaignId = String(item?.id || item?.campaignId || item?.uuid || item?._id || '').trim();
                const name = String(item?.name || item?.title || item?.campaign_name || '').trim();
                if (!instantlyCampaignId || !name) return null;
                const createdRaw = item?.timestamp_created || item?.createdAt || item?.created_at || item?.created || item?.created_at_utc || null;
                const createdAt = createdRaw ? new Date(createdRaw) : null;
                const createdAtIso = createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt.toISOString() : null;
                return {
                    instantlyCampaignId,
                    name,
                    status: item?.status ?? item?.state ?? null,
                    startDate: createdAtIso ? new Date(createdAtIso) : null,
                    raw: item
                };
            })
            .filter(Boolean);

        if (!parsedCampaigns.length) {
            return res.status(502).json({ error: 'No campaigns were returned from Instantly API.' });
        }

        // Upsert all fetched campaigns to SQL cache
        const campaignChunks = chunkArray(parsedCampaigns, 300);
        for (const campaignChunk of campaignChunks) {
            const params = [];
            const values = [];
            let paramIndex = 1;
            for (const campaign of campaignChunk) {
                params.push(uid, sqlClientId, campaign.instantlyCampaignId, campaign.name, campaign.startDate, campaign.status ?? null, JSON.stringify(campaign.raw || {}));
                values.push(`($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}::jsonb)`);
                paramIndex += 7;
            }

            await pool.query(
                `INSERT INTO instantly_campaigns (agency_id, client_id, instantly_campaign_id, name, start_date, status, raw_campaign_payload)
                 VALUES ${values.join(', ')}
                 ON CONFLICT (agency_id, client_id, instantly_campaign_id)
                 DO UPDATE SET
                    name = EXCLUDED.name,
                    start_date = COALESCE(EXCLUDED.start_date, instantly_campaigns.start_date),
                    status = COALESCE(EXCLUDED.status, instantly_campaigns.status),
                    raw_campaign_payload = EXCLUDED.raw_campaign_payload,
                    last_synced_at = now(),
                    created_at = COALESCE(instantly_campaigns.created_at, now())`,
                params
            );
        }

        const campaignsByNormalizedName = new Map();
        parsedCampaigns.forEach((campaign) => {
            const normalizedName = normalizeCampaignName(campaign.name);
            if (!normalizedName) return;
            const existing = campaignsByNormalizedName.get(normalizedName) || [];
            existing.push(campaign);
            campaignsByNormalizedName.set(normalizedName, existing);
        });

        const resolvedCampaignByNormalizedName = new Map();
        const duplicateNameResolutionByNormalizedName = new Map();
        for (const [normalizedName, candidates] of campaignsByNormalizedName.entries()) {
            const resolution = choosePreferredCampaign(candidates.map((candidate) => ({
                id: candidate.instantlyCampaignId,
                status: candidate.status,
                createdAt: candidate.startDate
            })));
            if (!resolution.selected) continue;
            const selectedCampaign = candidates.find((candidate) => candidate.instantlyCampaignId === String(resolution.selected.id));
            if (!selectedCampaign) continue;
            resolvedCampaignByNormalizedName.set(normalizedName, {
                campaign: selectedCampaign,
                resolutionReason: resolution.resolutionReason
            });
            if (candidates.length > 1) {
                duplicateNameResolutionByNormalizedName.set(normalizedName, resolution.resolutionReason);
            }
        }

        const resolvedInstantlyCampaignIds = Array.from(
            new Set(Array.from(resolvedCampaignByNormalizedName.values()).map((entry) => entry.campaign.instantlyCampaignId))
        );
        const sqlCampaignIdByInstantlyId = new Map();
        if (resolvedInstantlyCampaignIds.length > 0) {
            const sqlCampaignResult = await pool.query(
                `SELECT id, instantly_campaign_id
                 FROM instantly_campaigns
                 WHERE agency_id = $1
                 AND client_id = $2
                 AND instantly_campaign_id = ANY($3::text[])`,
                [uid, sqlClientId, resolvedInstantlyCampaignIds]
            );
            sqlCampaignResult.rows.forEach((row) => {
                sqlCampaignIdByInstantlyId.set(String(row.instantly_campaign_id), Number(row.id));
            });
        }

        const manualOverridePairs = Object.entries(campaignNameOverridesInput || {})
            .map(([campaignName, campaignId]) => ({
                normalizedCampaignName: normalizeCampaignName(campaignName),
                sqlCampaignId: Number(campaignId)
            }))
            .filter((item) => item.normalizedCampaignName && Number.isInteger(item.sqlCampaignId) && item.sqlCampaignId > 0);

        const manualOverrideCampaignByNormalizedName = new Map();
        if (manualOverridePairs.length > 0) {
            const manualOverrideIds = Array.from(new Set(manualOverridePairs.map((item) => item.sqlCampaignId)));
            const manualOverrideResult = await pool.query(
                `SELECT id, instantly_campaign_id, name
                 FROM instantly_campaigns
                 WHERE agency_id = $1
                 AND client_id = $2
                 AND id = ANY($3::bigint[])`,
                [uid, sqlClientId, manualOverrideIds]
            );
            const campaignById = new Map();
            manualOverrideResult.rows.forEach((row) => {
                campaignById.set(Number(row.id), {
                    sqlCampaignId: Number(row.id),
                    instantlyCampaignId: String(row.instantly_campaign_id || ''),
                    name: String(row.name || '')
                });
            });

            manualOverridePairs.forEach((item) => {
                const campaign = campaignById.get(item.sqlCampaignId);
                if (!campaign) return;
                manualOverrideCampaignByNormalizedName.set(item.normalizedCampaignName, campaign);
            });
        }

        const uniqueCsvEmails = new Set();
        const uniqueCsvDomains = new Set();
        const campaignNameByNormalizedNameFromCsv = new Map();

        rows.forEach((row) => {
            const campaignName = getCsvValueByAliases(row, CAMPAIGN_NAME_ALIASES, headerLookup);
            const normalizedCampaign = normalizeCampaignName(campaignName);
            if (normalizedCampaign && !campaignNameByNormalizedNameFromCsv.has(normalizedCampaign)) {
                campaignNameByNormalizedNameFromCsv.set(normalizedCampaign, campaignName);
            }

            const email = normalizeEmailForMatch(getCsvValueByAliases(row, EMAIL_ALIASES, headerLookup));
            if (email) uniqueCsvEmails.add(email);

            const domain = normalizeDomainForMatch(getCsvValueByAliases(row, DOMAIN_ALIASES, headerLookup));
            if (domain) uniqueCsvDomains.add(domain);
        });

        const contactByEmail = new Map();
        if (uniqueCsvEmails.size > 0) {
            const emailMatches = await pool.query(
                `SELECT c.id, c.email, c.email_status, c.full_name, co.domain_normalized
                 FROM contacts c
                 JOIN companies co ON co.id = c.company_id
                 WHERE c.client_id = $1 AND lower(c.email) = ANY($2::text[])`,
                [sqlClientId, Array.from(uniqueCsvEmails)]
            );
            emailMatches.rows.forEach((row) => {
                const key = normalizeEmailForMatch(row.email);
                if (!key || contactByEmail.has(key)) return;
                contactByEmail.set(key, {
                    id: Number(row.id),
                    email: row.email,
                    emailStatus: row.email_status,
                    fullName: row.full_name,
                    domain: row.domain_normalized
                });
            });
        }

        const contactsByDomain = new Map();
        if (uniqueCsvDomains.size > 0) {
            const domainMatches = await pool.query(
                `SELECT c.id, c.email, c.email_status, c.full_name, co.domain_normalized
                 FROM contacts c
                 JOIN companies co ON co.id = c.company_id
                 WHERE c.client_id = $1 AND co.domain_normalized = ANY($2::text[])
                 ORDER BY co.domain_normalized ASC, c.updated_at DESC`,
                [sqlClientId, Array.from(uniqueCsvDomains)]
            );

            domainMatches.rows.forEach((row) => {
                const domainKey = normalizeDomainForMatch(row.domain_normalized);
                if (!domainKey) return;
                const existing = contactsByDomain.get(domainKey) || [];
                existing.push({
                    id: Number(row.id),
                    email: row.email,
                    emailStatus: row.email_status,
                    fullName: row.full_name,
                    domain: row.domain_normalized
                });
                contactsByDomain.set(domainKey, existing);
            });
        }

        const unresolvedCampaignNames = new Set();
        const skippedRows = [];
        const linkPairs = new Map();
        const pendingEmailStatusUpdates = new Map();
        let rowsMatched = 0;
        let contactsNotFound = 0;

        rows.forEach((row, index) => {
            const rowNumber = index + 2;
            const campaignName = getCsvValueByAliases(row, CAMPAIGN_NAME_ALIASES, headerLookup);
            const normalizedCampaignName = normalizeCampaignName(campaignName);
            if (!normalizedCampaignName) {
                skippedRows.push({ row: rowNumber, reason: 'missing_campaign_name' });
                return;
            }

            const resolvedCampaign = resolvedCampaignByNormalizedName.get(normalizedCampaignName);
            const manualOverrideCampaign = manualOverrideCampaignByNormalizedName.get(normalizedCampaignName);
            if (!resolvedCampaign && !manualOverrideCampaign) {
                unresolvedCampaignNames.add(campaignName || normalizedCampaignName);
                skippedRows.push({ row: rowNumber, reason: 'campaign_name_not_found_in_instantly', campaignName });
                return;
            }

            const sqlCampaignId = manualOverrideCampaign
                ? manualOverrideCampaign.sqlCampaignId
                : sqlCampaignIdByInstantlyId.get(resolvedCampaign.campaign.instantlyCampaignId);
            if (!sqlCampaignId) {
                unresolvedCampaignNames.add(campaignName || normalizedCampaignName);
                skippedRows.push({ row: rowNumber, reason: 'campaign_name_not_found_in_sql_cache', campaignName });
                return;
            }

            const email = normalizeEmailForMatch(getCsvValueByAliases(row, EMAIL_ALIASES, headerLookup));
            const domain = normalizeDomainForMatch(getCsvValueByAliases(row, DOMAIN_ALIASES, headerLookup));
            const normalizedName = normalizePersonName(extractContactNameFromRow(row, headerLookup));
            let matchedContact = email ? contactByEmail.get(email) : null;

            if (!matchedContact && domain) {
                const domainCandidates = contactsByDomain.get(domain) || [];
                if (domainCandidates.length === 1) {
                    matchedContact = domainCandidates[0];
                } else if (domainCandidates.length > 1 && normalizedName) {
                    const nameMatches = domainCandidates.filter((candidate) => normalizePersonName(candidate.fullName) === normalizedName);
                    if (nameMatches.length === 1) {
                        matchedContact = nameMatches[0];
                    } else if (nameMatches.length > 1) {
                        contactsNotFound += 1;
                        skippedRows.push({
                            row: rowNumber,
                            reason: 'contact_ambiguous_domain_plus_name',
                            domain
                        });
                        return;
                    }
                } else if (domainCandidates.length > 1) {
                    contactsNotFound += 1;
                    skippedRows.push({
                        row: rowNumber,
                        reason: 'contact_ambiguous_domain_requires_name',
                        domain
                    });
                    return;
                }
            }

            if (!matchedContact) {
                contactsNotFound += 1;
                skippedRows.push({
                    row: rowNumber,
                    reason: 'contact_not_found',
                    email: email || null,
                    domain: domain || null
                });
                return;
            }

            rowsMatched += 1;
            const incomingEmailStatus = mapCsvEmailStatus(getCsvValueByAliases(row, EMAIL_STATUS_ALIASES, headerLookup));
            if (shouldBackfillEmailStatus(matchedContact.emailStatus, incomingEmailStatus)) {
                pendingEmailStatusUpdates.set(matchedContact.id, incomingEmailStatus);
                matchedContact.emailStatus = incomingEmailStatus;
            }

            const pairKey = `${matchedContact.id}::${sqlCampaignId}`;
            if (!linkPairs.has(pairKey)) {
                linkPairs.set(pairKey, {
                    contactId: matchedContact.id,
                    campaignId: sqlCampaignId
                });
            } else {
                skippedRows.push({
                    row: rowNumber,
                    reason: 'duplicate_contact_campaign_in_file',
                    campaignName,
                    email: email || null
                });
            }
        });

        // Conservative merge update: only fill email_status when existing status is empty/unknown
        if (pendingEmailStatusUpdates.size > 0) {
            const updates = Array.from(pendingEmailStatusUpdates.entries());
            const maxUpdatesPerChunk = Math.max(1, Math.floor((MAX_BIND_PARAMS_PER_QUERY - 1) / 2));
            const updateChunks = chunkArray(updates, maxUpdatesPerChunk);

            for (const updateChunk of updateChunks) {
                const ids = updateChunk.map(([id]) => id);
                const params = [];
                const cases = [];
                updateChunk.forEach(([id, status], index) => {
                    const idParam = index * 2 + 1;
                    const statusParam = index * 2 + 2;
                    params.push(id, status);
                    cases.push(`WHEN $${idParam} THEN $${statusParam}`);
                });
                params.push(ids);

                await pool.query(
                    `UPDATE contacts
                     SET email_status = CASE id ${cases.join(' ')} ELSE email_status END,
                         updated_at = now()
                     WHERE id = ANY($${params.length}::bigint[])`,
                    params
                );
            }
        }

        let linksInserted = 0;
        const linkRows = Array.from(linkPairs.values());
        if (linkRows.length > 0) {
            const importJobId = `manual_csv_import_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            const notes = notesRaw || null;
            const maxLinksPerChunk = Math.max(1, Math.floor(MAX_BIND_PARAMS_PER_QUERY / 6));
            const linkChunks = chunkArray(linkRows, maxLinksPerChunk);

            for (const linkChunk of linkChunks) {
                const params = [];
                const values = [];
                let paramIndex = 1;

                linkChunk.forEach((row) => {
                    params.push(row.contactId, row.campaignId, 'manual', uid, importJobId, notes);
                    values.push(`($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5})`);
                    paramIndex += 6;
                });

                const insertResult = await pool.query(
                    `INSERT INTO contact_instantly_campaigns
                        (contact_id, campaign_id, upload_source, uploaded_by, job_id, notes)
                     VALUES ${values.join(', ')}
                     ON CONFLICT (contact_id, campaign_id) DO NOTHING
                     RETURNING contact_id, campaign_id`,
                    params
                );
                linksInserted += insertResult.rowCount || 0;
            }
        }

        const resolvedCampaigns = Array.from(campaignNameByNormalizedNameFromCsv.entries())
            .map(([normalizedName, originalName]) => {
                const manualOverrideCampaign = manualOverrideCampaignByNormalizedName.get(normalizedName);
                if (manualOverrideCampaign) {
                    return {
                        campaignName: originalName,
                        instantlyCampaignId: manualOverrideCampaign.instantlyCampaignId,
                        sqlCampaignId: manualOverrideCampaign.sqlCampaignId,
                        resolutionReason: 'manual_override'
                    };
                }
                const resolvedCampaign = resolvedCampaignByNormalizedName.get(normalizedName);
                if (!resolvedCampaign) return null;
                const sqlCampaignId = sqlCampaignIdByInstantlyId.get(resolvedCampaign.campaign.instantlyCampaignId);
                if (!sqlCampaignId) return null;
                return {
                    campaignName: originalName,
                    instantlyCampaignId: resolvedCampaign.campaign.instantlyCampaignId,
                    sqlCampaignId,
                    resolutionReason: duplicateNameResolutionByNormalizedName.get(normalizedName) || 'single_match'
                };
            })
            .filter(Boolean)
            .sort((a, b) => a.campaignName.localeCompare(b.campaignName));

        res.json({
            summary: {
                rowsTotal: rows.length,
                rowsMatched,
                linksInserted,
                linksAlreadyPresent: Math.max(linkRows.length - linksInserted, 0),
                contactsNotFound,
                campaignNamesUnresolved: unresolvedCampaignNames.size
            },
            unresolvedCampaignNames: Array.from(unresolvedCampaignNames).sort((a, b) => a.localeCompare(b)),
            skippedRows,
            resolvedCampaigns
        });
    } catch (error) {
        console.error('Error merging Instantly CSV import:', error);
        res.status(500).json({ error: 'Failed to process Instantly CSV merge import.' });
    }
});

// ─── Follow-Up Scripts CRUD ────────────────────────────────────────────────

router.post('/clients/:clientId/follow-up-preview', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId } = req.params;
        const {
            contactEmail,
            campaignId,
            scriptId,
            htmlTemplate,
            textTemplate,
            mode,
            sendNow
        } = req.body || {};

        if (!contactEmail || typeof contactEmail !== 'string') {
            return res.status(400).json({ error: 'contactEmail is required' });
        }

        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const sqlClientId = clientRow.id;
        const useAgent = mode === 'ai' && clientRow.follow_up_agent_enabled === true;

        const contactResult = await pool.query(
            `SELECT id, email
             FROM contacts
             WHERE client_id = $1
               AND LOWER(email) = LOWER($2)
             LIMIT 1`,
            [sqlClientId, contactEmail]
        );
        if (!contactResult.rows.length) {
            return res.status(404).json({ error: 'Contact not found for this client' });
        }
        const contactId = contactResult.rows[0].id;

        let resolvedCampaignId = Number(campaignId) || null;
        if (!resolvedCampaignId) {
            const campaignResult = await pool.query(
                `SELECT cic.campaign_id
                 FROM contact_instantly_campaigns cic
                 WHERE cic.contact_id = $1
                 ORDER BY cic.timestamp_last_contact DESC NULLS LAST, cic.campaign_id DESC
                 LIMIT 1`,
                [contactId]
            );
            resolvedCampaignId = Number(campaignResult.rows[0]?.campaign_id || 0) || null;
        }
        if (!resolvedCampaignId) {
            return res.status(400).json({ error: 'campaignId is required when the contact has no linked campaigns' });
        }

        const emailAccountResult = await pool.query(
            `SELECT email_account
             FROM contact_instantly_events
             WHERE contact_id = $1
               AND campaign_id = $2
               AND email_account IS NOT NULL
             ORDER BY event_timestamp DESC
             LIMIT 1`,
            [contactId, resolvedCampaignId]
        );
        const emailAccount = emailAccountResult.rows[0]?.email_account || null;

        let script = null;
        let templateHtml = typeof htmlTemplate === 'string' ? htmlTemplate : '';
        let templateText = typeof textTemplate === 'string' ? textTemplate : null;

        if (scriptId) {
            const scriptResult = await pool.query(
                `SELECT id, html_template, text_template, step_instruction
                 FROM follow_up_scripts
                 WHERE id = $1 AND client_id = $2
                 LIMIT 1`,
                [scriptId, sqlClientId]
            );
            if (!scriptResult.rows.length) {
                return res.status(404).json({ error: 'Script not found' });
            }
            script = scriptResult.rows[0];
            if (!templateHtml) {
                templateHtml = script.html_template || '';
                templateText = script.text_template || null;
            }
        } else if (!templateHtml && !useAgent) {
            return res.status(400).json({ error: 'Provide either scriptId or htmlTemplate' });
        }

        // Agent test: works without a script row. sendNow sends one real email to
        // this lead through the live send path, whether or not live AI is on.
        if (useAgent) {
            if (!String(clientRow.follow_up_system_prompt || '').trim()) {
                return res.status(400).json({ error: 'Add a follow-up prompt, then save, before testing the agent.' });
            }
            if (!isWarmFollowUpWorkflowConfigured()) {
                return res.status(503).json({
                    error: 'The follow-up agent needs WORKFLOW_TRIGGER_SECRET so it can run on Vercel Workflows.'
                });
            }
            const runMode = sendNow === true ? 'send' : 'preview';
            const run = await startFollowUpGeneration({
                agencyId,
                clientId: sqlClientId,
                contactId,
                campaignId: resolvedCampaignId,
                scriptId: script?.id || null,
                mode: runMode,
                sentForDate: runMode === 'send' ? new Date().toISOString().slice(0, 10) : null
            });
            await triggerWarmFollowUpWorkflow({ runId: run.id, agencyId });
            return res.json({
                run: {
                    id: run.id,
                    status: run.status,
                    generation_step: run.generation_step || 'hydrate',
                    mode: runMode,
                    contactId,
                    contactEmail: contactResult.rows[0].email,
                    campaignId: resolvedCampaignId
                }
            });
        }

        const previewMode = mode === 'ai' || mode === 'static'
            ? mode
            : (clientRow.follow_up_ai_enabled === true ? 'ai' : 'static');
        const useAi = previewMode === 'ai' && shouldUseAiFollowUpCopy({
            enabled: true,
            systemPrompt: clientRow.follow_up_system_prompt,
            stepInstruction: script?.step_instruction
        });

        if (previewMode === 'ai' && !useAi) {
            return res.status(400).json({
                error: 'Add a system prompt or a step instruction, then save, before generating an AI preview.'
            });
        }

        if (useAi) {
            if (!script?.id) {
                return res.status(400).json({ error: 'scriptId is required to preview an AI follow-up' });
            }
            if (!isWarmFollowUpWorkflowConfigured()) {
                return res.status(503).json({
                    error: 'AI follow-up preview needs WORKFLOW_TRIGGER_SECRET so it can run on Vercel Workflows.'
                });
            }
            const run = await startFollowUpGeneration({
                agencyId,
                clientId: sqlClientId,
                contactId,
                campaignId: resolvedCampaignId,
                scriptId: script.id,
                mode: 'preview'
            });
            await triggerWarmFollowUpWorkflow({ runId: run.id, agencyId });
            return res.json({
                run: {
                    id: run.id,
                    status: run.status,
                    generation_step: run.generation_step || 'hydrate',
                    mode: 'preview',
                    contactId,
                    contactEmail: contactResult.rows[0].email,
                    campaignId: resolvedCampaignId
                }
            });
        }

        // Same addressee as the real send: the referred colleague after a forward.
        const vars = varsForDelivery(await resolveTemplateVars(pool, contactId, resolvedCampaignId, {
            clientId: sqlClientId,
            emailAccount
        }), await resolveFollowUpDelivery(pool, contactId));
        const rawHtml = renderTemplate(templateHtml, vars);
        const renderedHtml = sanitizeHtml(rawHtml);
        const renderedText = templateText
            ? renderTemplate(templateText, vars)
            : htmlToPlainText(renderedHtml);

        res.json({
            preview: {
                contactId,
                contactEmail: contactResult.rows[0].email,
                campaignId: resolvedCampaignId,
                vars,
                renderedHtml,
                renderedText
            }
        });
    } catch (err) {
        console.error('POST follow-up-preview error:', err);
        res.status(500).json({ error: err?.message || 'Internal server error' });
    }
});

router.get('/clients/:clientId/follow-up-generations/:runId', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId, runId } = req.params;
        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const parsedRunId = Number(runId);
        if (!Number.isInteger(parsedRunId) || parsedRunId <= 0) {
            return res.status(400).json({ error: 'Valid runId is required' });
        }
        const run = await getGenerationRun(parsedRunId, agencyId, { clientId: clientRow.id });
        if (!run) return res.status(404).json({ error: 'Generation run not found' });
        res.json({
            run: {
                id: run.id,
                status: run.status,
                generation_step: run.generation_step,
                mode: run.mode,
                rendered_html: run.rendered_html,
                rendered_text: run.rendered_text,
                rendered_subject: run.rendered_subject,
                used_research_brief: run.used_research_brief,
                research_brief: run.research_brief,
                used_template_fallback: run.used_template_fallback,
                agent_outcome: run.agent_outcome,
                agent_trace: run.agent_trace,
                follow_up_send_id: run.follow_up_send_id,
                error_message: run.error_message,
                contact_id: run.contact_id,
                campaign_id: run.campaign_id
            }
        });
    } catch (err) {
        console.error('GET follow-up-generation error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.put('/clients/:clientId/follow-up-prompt', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId } = req.params;
        const systemPrompt = typeof req.body?.system_prompt === 'string'
            ? req.body.system_prompt
            : (typeof req.body?.systemPrompt === 'string' ? req.body.systemPrompt : null);
        const aiEnabled = typeof req.body?.ai_enabled === 'boolean'
            ? req.body.ai_enabled
            : (typeof req.body?.aiEnabled === 'boolean' ? req.body.aiEnabled : null);
        const agentEnabled = typeof req.body?.agent_enabled === 'boolean' ? req.body.agent_enabled : null;
        const agentMaxTouches = req.body?.agent_max_touches === undefined ? null : Number(req.body.agent_max_touches);
        const agentMinGapDays = req.body?.agent_min_gap_days === undefined ? null : Number(req.body.agent_min_gap_days);
        if (agentMaxTouches !== null && (!Number.isInteger(agentMaxTouches) || agentMaxTouches < 1 || agentMaxTouches > 30)) {
            return res.status(400).json({ error: 'Touches must be a whole number from 1 to 30.' });
        }
        if (agentMinGapDays !== null && (!Number.isInteger(agentMinGapDays) || agentMinGapDays < 1 || agentMinGapDays > 14)) {
            return res.status(400).json({ error: 'Days between touches must be a whole number from 1 to 14.' });
        }
        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const result = await pool.query(
            `UPDATE clients
             SET follow_up_system_prompt = COALESCE($1, follow_up_system_prompt),
                 follow_up_ai_enabled = COALESCE($2, follow_up_ai_enabled),
                 follow_up_agent_enabled = COALESCE($4, follow_up_agent_enabled),
                 follow_up_agent_max_touches = COALESCE($5, follow_up_agent_max_touches),
                 follow_up_agent_min_gap_days = COALESCE($6, follow_up_agent_min_gap_days),
                 updated_at = NOW()
             WHERE id = $3
             RETURNING follow_up_system_prompt, follow_up_ai_enabled, follow_up_agent_enabled,
                       follow_up_agent_max_touches, follow_up_agent_min_gap_days`,
            [systemPrompt, aiEnabled, clientRow.id, agentEnabled, agentMaxTouches, agentMinGapDays]
        );
        res.json({
            follow_up_system_prompt: result.rows[0]?.follow_up_system_prompt || '',
            follow_up_ai_enabled: result.rows[0]?.follow_up_ai_enabled === true,
            follow_up_agent_enabled: result.rows[0]?.follow_up_agent_enabled === true,
            follow_up_agent_max_touches: result.rows[0]?.follow_up_agent_max_touches,
            follow_up_agent_min_gap_days: result.rows[0]?.follow_up_agent_min_gap_days
        });
    } catch (err) {
        console.error('PUT follow-up-prompt error:', err);
        res.status(500).json({ error: 'Failed to save follow-up prompt.' });
    }
});

router.get('/clients/:clientId/follow-up-scripts', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId } = req.params;
        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const sqlClientId = clientRow.id;
        const sendDays = clientRow.follow_up_send_days ?? [1, 2, 3, 4, 5];
        const result = await pool.query(
            `SELECT id, client_id, active, script_order, html_template, text_template, step_instruction, metadata, created_at, updated_at
             FROM follow_up_scripts
             WHERE client_id = $1
             ORDER BY script_order ASC`,
            [sqlClientId]
        );
        const warmFollowUpStatus = clientRow.warm_follow_up_interest_value !== null
            && clientRow.warm_follow_up_interest_value !== undefined
            ? {
                interest_value: Number(clientRow.warm_follow_up_interest_value),
                label: clientRow.warm_follow_up_interest_label || null
            }
            : null;
        res.json({
            scripts: result.rows,
            send_days: sendDays,
            warm_follow_up_status: warmFollowUpStatus,
            follow_up_system_prompt: clientRow.follow_up_system_prompt || '',
            follow_up_ai_enabled: clientRow.follow_up_ai_enabled === true,
            follow_up_agent_enabled: clientRow.follow_up_agent_enabled === true,
            follow_up_agent_max_touches: clientRow.follow_up_agent_max_touches ?? 12,
            follow_up_agent_min_gap_days: clientRow.follow_up_agent_min_gap_days ?? 2
        });
    } catch (err) {
        console.error('GET follow-up-scripts error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

const SCRIPT_RETURNING = `id, client_id, active, script_order, html_template, text_template, step_instruction, metadata, created_at, updated_at`;

router.post('/clients/:clientId/follow-up-scripts', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId } = req.params;
        const { active = true, scriptOrder, htmlTemplate, textTemplate, stepInstruction } = req.body;
        const html = typeof htmlTemplate === 'string' ? htmlTemplate : '';
        const step = typeof stepInstruction === 'string' ? stepInstruction.trim() : '';
        if (!html.trim() && !step) {
            return res.status(400).json({ error: 'Provide a step instruction or an HTML fallback template' });
        }
        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const sqlClientId = clientRow.id;
        const result = await pool.query(
            `INSERT INTO follow_up_scripts (client_id, active, script_order, name, subject_template, html_template, text_template, step_instruction)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING ${SCRIPT_RETURNING}`,
            [sqlClientId, active, scriptOrder || 1, null, '', html, textTemplate || null, step || null]
        );
        res.status(201).json({ script: result.rows[0] });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'A script with that order already exists for this client' });
        }
        console.error('POST follow-up-scripts error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.put('/clients/:clientId/follow-up-scripts/:id', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId, id } = req.params;
        const { active, scriptOrder, htmlTemplate, textTemplate, stepInstruction } = req.body;
        const html = typeof htmlTemplate === 'string' ? htmlTemplate : '';
        const step = typeof stepInstruction === 'string' ? stepInstruction.trim() : '';
        if (!html.trim() && !step) {
            return res.status(400).json({ error: 'Provide a step instruction or an HTML fallback template' });
        }
        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const sqlClientId = clientRow.id;
        const result = await pool.query(
            `UPDATE follow_up_scripts
             SET active = $1, script_order = $2, name = $3, subject_template = $4, html_template = $5, text_template = $6, step_instruction = $7, updated_at = NOW()
             WHERE id = $8 AND client_id = $9
             RETURNING ${SCRIPT_RETURNING}`,
            [active ?? true, scriptOrder || 1, null, '', html, textTemplate || null, step || null, id, sqlClientId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Script not found' });
        res.json({ script: result.rows[0] });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'A script with that order already exists for this client' });
        }
        console.error('PUT follow-up-scripts error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.delete('/clients/:clientId/follow-up-scripts/:id', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId, id } = req.params;
        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const sqlClientId = clientRow.id;
        const result = await pool.query(
            'DELETE FROM follow_up_scripts WHERE id = $1 AND client_id = $2 RETURNING id',
            [id, sqlClientId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Script not found' });
        res.json({ deleted: true });
    } catch (err) {
        console.error('DELETE follow-up-scripts error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.put('/clients/:clientId/follow-up-schedule', requireAuth, async (req, res) => {
    try {
        const agencyId = req.agencyId;
        const { clientId } = req.params;
        const { send_days } = req.body;

        if (!Array.isArray(send_days) || send_days.length === 0) {
            return res.status(400).json({ error: 'send_days must be a non-empty array of day-of-week integers (0=Sun … 6=Sat)' });
        }
        const normalized = send_days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
        if (normalized.length === 0) {
            return res.status(400).json({ error: 'send_days contained no valid day integers (0–6)' });
        }

        const clientRow = await resolveClientRow(agencyId, clientId);
        if (!clientRow) return res.status(404).json({ error: 'Client not found' });
        const sqlClientId = clientRow.id;

        await pool.query(
            'UPDATE clients SET follow_up_send_days = $1, updated_at = NOW() WHERE id = $2',
            [normalized, sqlClientId]
        );
        res.json({ send_days: normalized });
    } catch (err) {
        console.error('PUT follow-up-schedule error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

export default router;
