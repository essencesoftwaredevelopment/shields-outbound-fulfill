/**
 * Campaign feeds (client Sending tab): each Instantly campaign is fed from its
 * own Shields lead list, in list order, a few days of leads at a time.
 *
 * Shields holds the plan (the list); Instantly only ever holds what is
 * waiting, in sequence, or finished but not yet cleaned up. That keeps the
 * workspace under the plan's lead limit while several campaigns run.
 *
 * Every few hours (the refill sweep, services/instantlyRefill.js) each feed
 * that is on tops its campaign's never-contacted backlog up to backlog_days of
 * new-lead capacity, with the shared refill engine (sync, re-verify emails
 * older than 90 days, add, alerts). A draft campaign is filled from its own
 * daily limits, so leads are waiting when it launches.
 *
 * Who a feed sends, in list order:
 *   - never in this campaign before, and nobody at the same company either
 *     (one person per company per campaign)
 *   - not bounced or unsubscribed anywhere, not won, domain not blocked
 *   - valid email, a name and a usable first line
 *   - not waiting or mid-sequence in another campaign right now (they stay
 *     queued until that finishes)
 * Past replies and labels don't block a lead: the list is the plan, and firm
 * no's are kept out by the Instantly blocklist.
 */

import { pool } from '../config/db.js';
import { loadDoNotEmailList } from './doNotEmail.js';
import { getCleanupSettings } from './instantlyCleanup.js';
import { reportRefillRun } from './instantlyRefillAlerts.js';
import {
    REFILL_MIN_INTERVAL_MS,
    countCampaignBacklog,
    getRefillSettings,
    listRefillCampaigns,
    runRefillEngine,
    usableFirstLineSql
} from './instantlyRefill.js';
import { instantlyRequest } from './instantlyState.js';
import { listLeadLists } from './leadLists.js';
import { addSendingDays, loadCampaignNewLeadCapacity, loadSendingRunway } from './sendingRunway.js';

/** A run counts as stuck (and no longer blocks a new one) after this long. */
const RUN_GUARD_MS = 6 * 60 * 60 * 1000;
/** Share of the plan's lead limit the planned feeds may take before a warning. */
export const WORKSPACE_WARN_SHARE = 0.9;
/** Instantly plan and draft-campaign settings change rarely; don't ask on every page load. */
const INSTANTLY_CACHE_MS = 5 * 60 * 1000;
/** Stored list counts older than this are recounted in the background when the tab loads. */
export const LIST_STATS_STALE_MS = 30 * 60 * 1000;

/** Every state a list member can be in for one campaign. */
export const FEED_MEMBER_STATES = [
    'ready',          // will be sent, in list order
    'in_instantly',   // added to this campaign and still in Instantly
    'finished',       // added to this campaign, since removed (cleanup)
    'same_company',   // someone at the company is (or was) in this campaign, or comes first on the list
    'busy',           // waiting or mid-sequence in another campaign; sent once that ends
    'blocked',        // bounced, unsubscribed, won or blocked domain
    'no_valid_email', // no email, or not verified valid
    'not_ready'       // no name or no usable first line
];

// ── Pure helpers (exported for tests) ──────────────────────────────────────

/**
 * New leads/day a campaign that isn't sending yet will start, from its own
 * settings: the new-lead cap and the daily send limit spread over the steps.
 * Null when neither is set. Inboxes aren't counted: a draft campaign's inboxes
 * may still be warming up.
 */
export function plannedCapacity(campaign) {
    const steps = Array.isArray(campaign?.sequences?.[0]?.steps) ? campaign.sequences[0].steps.length : 0;
    const maxLeads = Number(campaign?.daily_max_leads) || 0;
    const dailyLimit = Number(campaign?.daily_limit) || 0;
    const caps = [];
    if (maxLeads > 0) caps.push({ value: maxLeads, limitedBy: 'daily_max_leads' });
    if (dailyLimit > 0 && steps > 0) caps.push({ value: Math.floor(dailyLimit / steps), limitedBy: 'campaign_daily_limit' });
    if (!caps.length) return null;
    const best = caps.reduce((a, b) => (b.value < a.value ? b : a));
    return {
        newLeadsPerDay: best.value,
        sendsPerDay: dailyLimit || null,
        inboxes: null,
        steps,
        limitedBy: best.limitedBy,
        planned: true
    };
}

/**
 * Leads one campaign keeps in the Instantly workspace once it runs steadily:
 * each new lead waits in the backlog, runs through its steps (a sending day
 * apart), then stays until cleanup deletes it `cleanupDays` calendar days
 * after its last email. Null when cleanup is off (it only grows).
 */
export function estimateFootprint({ newLeadsPerDay, backlogDays, steps, cleanupEnabled, cleanupDays }) {
    if (!cleanupEnabled) return null;
    const perDay = Number(newLeadsPerDay) || 0;
    if (perDay <= 0) return 0;
    const sendingDays = (Number(backlogDays) || 0) + Math.max(1, Number(steps) || 1) + ((Number(cleanupDays) || 0) * 5) / 7;
    return Math.round(perDay * sendingDays);
}

/** Per-state counts → the numbers the Sending tab shows. */
export function summarizeListStates(rows) {
    const counts = Object.fromEntries(FEED_MEMBER_STATES.map((state) => [state, 0]));
    for (const row of rows || []) {
        if (row?.state in counts) counts[row.state] += Number(row.n) || 0;
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    return {
        total,
        ready: counts.ready,
        sent: counts.in_instantly + counts.finished,
        inInstantly: counts.in_instantly,
        finished: counts.finished,
        busy: counts.busy,
        skipped: counts.same_company + counts.blocked + counts.no_valid_email + counts.not_ready,
        skippedBreakdown: {
            sameCompany: counts.same_company,
            blocked: counts.blocked,
            noValidEmail: counts.no_valid_email,
            notReady: counts.not_ready
        }
    };
}

// ── List members, classified for one campaign ──────────────────────────────

/**
 * CTE ending in `classified` (one row per list member with its `state`).
 * Params: $1 list id, $2 agency, $3 client, $4 SQL campaign id (nullable),
 * $5 won emails, $6 blocked domains.
 */
function classifiedMembersSql() {
    const domainBlocked = (domainSql) => `EXISTS (
                SELECT 1 FROM unnest($6::text[]) AS bd(domain)
                WHERE ${domainSql} = bd.domain OR ${domainSql} LIKE '%.' || bd.domain
            )`;
    return `
        WITH member AS (
            SELECT c.id AS contact_id, c.company_id, c.email, c.email_status, c.full_name,
                   c.personalization_first_line, c.email_verify_completed_at,
                   llm.added_at AS listed_at, co.domain_normalized AS domain
            FROM lead_list_members llm
            JOIN contacts c ON c.id = llm.contact_id
            LEFT JOIN companies co ON co.id = c.company_id
            WHERE llm.list_id = $1 AND c.agency_id = $2 AND c.client_id = $3
        ),
        membership AS (
            SELECT cic.contact_id,
                   BOOL_OR(cic.campaign_id = $4::bigint) AS in_target,
                   BOOL_OR(cic.campaign_id = $4::bigint AND cic.active) AS in_target_now,
                   BOOL_OR(cic.campaign_id IS DISTINCT FROM $4::bigint AND cic.active
                           AND COALESCE(cic.lead_status, 1) IN (1, 2)) AS busy,
                   BOOL_OR(cic.lead_status IN (-1, -2)
                           OR cic.last_bounce_at IS NOT NULL
                           OR cic.last_unsubscribe_at IS NOT NULL) AS dead
            FROM contact_instantly_campaigns cic
            JOIN member m ON m.contact_id = cic.contact_id
            GROUP BY cic.contact_id
        ),
        dead_events AS (
            SELECT DISTINCT e.contact_id
            FROM contact_instantly_events e
            JOIN member m ON m.contact_id = e.contact_id
            WHERE e.event_type IN ('email_bounced', 'lead_unsubscribed')
        ),
        company_in_target AS (
            SELECT DISTINCT c2.company_id
            FROM contact_instantly_campaigns cic
            JOIN contacts c2 ON c2.id = cic.contact_id
            WHERE cic.campaign_id = $4::bigint AND c2.company_id IS NOT NULL
        ),
        staged AS (
            SELECT m.*,
                   CASE
                       WHEN COALESCE(ms.in_target, FALSE)
                           THEN CASE WHEN ms.in_target_now THEN 'in_instantly' ELSE 'finished' END
                       WHEN COALESCE(ms.dead, FALSE) OR de.contact_id IS NOT NULL
                           OR LOWER(COALESCE(m.email, '')) = ANY($5::text[])
                           OR ${domainBlocked(`split_part(LOWER(COALESCE(m.email, '')), '@', 2)`)}
                           OR ${domainBlocked(`LOWER(COALESCE(m.domain, ''))`)}
                           THEN 'blocked'
                       WHEN m.email IS NULL OR BTRIM(m.email) = '' OR m.email_status IS DISTINCT FROM 'valid'
                           THEN 'no_valid_email'
                       WHEN m.full_name IS NULL OR BTRIM(m.full_name) = ''
                           OR NOT ${usableFirstLineSql('m.personalization_first_line')}
                           THEN 'not_ready'
                       WHEN cit.company_id IS NOT NULL THEN 'same_company'
                       WHEN COALESCE(ms.busy, FALSE) THEN 'busy'
                       ELSE 'ready'
                   END AS state
            FROM member m
            LEFT JOIN membership ms ON ms.contact_id = m.contact_id
            LEFT JOIN dead_events de ON de.contact_id = m.contact_id
            LEFT JOIN company_in_target cit ON cit.company_id = m.company_id
        ),
        classified AS (
            -- One person per company: the first sendable one on the list goes;
            -- the rest count as same company (busy ones still hold their place).
            SELECT s.*,
                   CASE
                       WHEN s.state IN ('ready', 'busy')
                            AND ROW_NUMBER() OVER (
                                PARTITION BY (s.state IN ('ready', 'busy')), COALESCE(s.company_id, -s.contact_id)
                                ORDER BY s.listed_at, s.contact_id
                            ) > 1
                           THEN 'same_company'
                       ELSE s.state
                   END AS final_state
            FROM staged s
        )`;
}

async function memberParams(db, { listId, agencyId, clientSqlId, sqlCampaignId }) {
    const { wonEmails, blockedDomains } = await loadDoNotEmailList(db, clientSqlId);
    return [listId, agencyId, clientSqlId, sqlCampaignId ?? null, [...wonEmails], blockedDomains];
}

/** Members ready to send, in list order (the shape the refill engine expects). */
export async function selectFeedCandidates(db, { listId, agencyId, clientSqlId, sqlCampaignId, limit }) {
    const params = await memberParams(db, { listId, agencyId, clientSqlId, sqlCampaignId });
    params.push(limit);
    const { rows } = await db.query(
        `${classifiedMembersSql()}
         SELECT contact_id, email, full_name, personalization_first_line,
                email_verify_completed_at, domain, NULL::timestamptz AS touched_at
         FROM classified
         WHERE final_state = 'ready'
         ORDER BY listed_at, contact_id
         LIMIT $7`,
        params
    );
    return rows;
}

/** How the list stands against its campaign (see summarizeListStates). Slow on big lists. */
export async function loadFeedListStats(db, { listId, agencyId, clientSqlId, sqlCampaignId }) {
    const params = await memberParams(db, { listId, agencyId, clientSqlId, sqlCampaignId });
    const { rows } = await db.query(
        `${classifiedMembersSql()}
         SELECT final_state AS state, COUNT(*)::int AS n FROM classified GROUP BY final_state`,
        params
    );
    return summarizeListStates(rows);
}

/** Whether stored counts need a recount: missing, for another list, or stale. Pure; exported for tests. */
export function listStatsNeedRefresh({ listId, stats, statsAt }, now = Date.now()) {
    if (!listId) return false;
    if (!stats || !statsAt || Number(stats.listId) !== Number(listId)) return true;
    return now - new Date(statsAt).getTime() > LIST_STATS_STALE_MS;
}

const statsInFlight = new Map();

/**
 * Count the feed's list now and store it on the feed. Concurrent calls for the
 * same feed share one count; `fresh` (after a run added leads) waits for a
 * count already under way and then starts a new one. Returns the stored stats
 * (null without a list).
 */
export function refreshFeedListStats(feedId, { fresh = false } = {}) {
    const running = statsInFlight.get(feedId);
    if (running && !fresh) return running;
    const promise = (async () => {
        if (running) await running.catch(() => {});
        const { rows: [feed] } = await pool.query(
            `SELECT f.agency_id, f.client_id, f.lead_list_id, ic.id AS sql_campaign_id
             FROM instantly_campaign_feeds f
             LEFT JOIN instantly_campaigns ic
               ON ic.agency_id = f.agency_id AND ic.instantly_campaign_id = f.instantly_campaign_id
             WHERE f.id = $1`,
            [feedId]
        );
        if (!feed?.lead_list_id) return null;
        const stats = {
            listId: Number(feed.lead_list_id),
            ...(await loadFeedListStats(pool, {
                listId: feed.lead_list_id,
                agencyId: feed.agency_id,
                clientSqlId: feed.client_id,
                sqlCampaignId: feed.sql_campaign_id
            }))
        };
        // Only if the list wasn't switched while counting.
        await pool.query(
            `UPDATE instantly_campaign_feeds SET list_stats = $2::jsonb, list_stats_at = NOW()
             WHERE id = $1 AND lead_list_id = $3`,
            [feedId, JSON.stringify(stats), feed.lead_list_id]
        );
        return stats;
    })().finally(() => {
        if (statsInFlight.get(feedId) === promise) statsInFlight.delete(feedId);
    });
    statsInFlight.set(feedId, promise);
    return promise;
}

function refreshFeedListStatsInBackground(feedId) {
    refreshFeedListStats(feedId).catch((error) => {
        console.warn(`[campaign-feeds] list count failed for feed ${feedId}: ${error?.message || error}`);
    });
}

// ── Settings ───────────────────────────────────────────────────────────────

const FEED_COLUMNS = `f.id, f.instantly_campaign_id AS campaign_id, f.lead_list_id, f.enabled,
                      f.backlog_days, f.last_run_at, f.created_at, f.list_stats, f.list_stats_at,
                      ic.id AS sql_campaign_id, ic.name AS campaign_name, ic.status AS campaign_status,
                      ll.name AS lead_list_name`;
const FEED_JOINS = `LEFT JOIN instantly_campaigns ic
                      ON ic.agency_id = f.agency_id AND ic.instantly_campaign_id = f.instantly_campaign_id
                    LEFT JOIN lead_lists ll ON ll.id = f.lead_list_id`;

export async function listCampaignFeeds(agencyId, clientSqlId) {
    const { rows } = await pool.query(
        `SELECT ${FEED_COLUMNS} FROM instantly_campaign_feeds f ${FEED_JOINS}
         WHERE f.agency_id = $1 AND f.client_id = $2
         ORDER BY f.created_at, f.id`,
        [agencyId, clientSqlId]
    );
    return rows;
}

export async function getCampaignFeed(agencyId, clientSqlId, feedId) {
    const { rows: [row] } = await pool.query(
        `SELECT ${FEED_COLUMNS} FROM instantly_campaign_feeds f ${FEED_JOINS}
         WHERE f.agency_id = $1 AND f.client_id = $2 AND f.id = $3`,
        [agencyId, clientSqlId, feedId]
    );
    return row || null;
}

function httpError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

async function assertCampaignAndList(agencyId, clientSqlId, { campaignId, leadListId }) {
    if (campaignId !== undefined) {
        const campaigns = await listRefillCampaigns(agencyId, clientSqlId);
        if (!campaigns.some((c) => c.id === campaignId)) {
            throw httpError(400, 'Unknown campaign for this client. Sync Instantly first.');
        }
    }
    if (leadListId !== undefined && leadListId !== null) {
        const { rows: [list] } = await pool.query(
            `SELECT id FROM lead_lists WHERE agency_id = $1 AND client_id = $2 AND id = $3`,
            [agencyId, clientSqlId, leadListId]
        );
        if (!list) throw httpError(400, 'Unknown lead list for this client.');
    }
}

/** The client-level refill and a feed must not both fill the same campaign. */
async function assertNoRefillOnCampaign(clientSqlId, campaignId) {
    const refill = await getRefillSettings(clientSqlId);
    if (refill?.enabled && refill.campaign_id === campaignId) {
        throw httpError(409, 'The lead bank refill already fills this campaign. Turn it off first.');
    }
}

export async function createCampaignFeed(agencyId, clientSqlId, { campaignId, leadListId = null, backlogDays = 1 }) {
    await assertCampaignAndList(agencyId, clientSqlId, { campaignId, leadListId });
    try {
        const { rows: [row] } = await pool.query(
            `INSERT INTO instantly_campaign_feeds (agency_id, client_id, instantly_campaign_id, lead_list_id, backlog_days)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [agencyId, clientSqlId, campaignId, leadListId, backlogDays]
        );
        if (leadListId) refreshFeedListStatsInBackground(row.id);
        return getCampaignFeed(agencyId, clientSqlId, row.id);
    } catch (error) {
        if (error?.code === '23505') throw httpError(409, 'This campaign already has a feed.');
        throw error;
    }
}

export async function updateCampaignFeed(agencyId, clientSqlId, feedId, { enabled, leadListId, backlogDays }) {
    const feed = await getCampaignFeed(agencyId, clientSqlId, feedId);
    if (!feed) throw httpError(404, 'Feed not found.');
    await assertCampaignAndList(agencyId, clientSqlId, { leadListId });
    const listAfter = leadListId !== undefined ? leadListId : feed.lead_list_id;
    if (enabled === true) {
        if (!listAfter) throw httpError(400, 'Pick a lead list before turning the feed on.');
        await assertNoRefillOnCampaign(clientSqlId, feed.campaign_id);
    }
    await pool.query(
        `UPDATE instantly_campaign_feeds SET
            enabled = COALESCE($2, enabled),
            lead_list_id = CASE WHEN $3::boolean THEN $4 ELSE lead_list_id END,
            backlog_days = COALESCE($5, backlog_days),
            updated_at = NOW()
         WHERE id = $1`,
        [
            feedId,
            typeof enabled === 'boolean' ? enabled : null,
            leadListId !== undefined,
            leadListId ?? null,
            Number.isInteger(backlogDays) ? backlogDays : null
        ]
    );
    if (leadListId !== undefined && leadListId !== feed.lead_list_id && leadListId) {
        refreshFeedListStatsInBackground(feedId);
    }
    return getCampaignFeed(agencyId, clientSqlId, feedId);
}

export async function deleteCampaignFeed(agencyId, clientSqlId, feedId) {
    const { rowCount } = await pool.query(
        `DELETE FROM instantly_campaign_feeds WHERE agency_id = $1 AND client_id = $2 AND id = $3`,
        [agencyId, clientSqlId, feedId]
    );
    return rowCount > 0;
}

/** Whether an enabled feed fills this campaign (the lead bank refill checks before turning on). */
export async function campaignHasEnabledFeed(clientSqlId, campaignId) {
    if (!campaignId) return false;
    const { rows: [row] } = await pool.query(
        `SELECT 1 FROM instantly_campaign_feeds WHERE client_id = $1 AND instantly_campaign_id = $2 AND enabled = TRUE`,
        [clientSqlId, campaignId]
    );
    return Boolean(row);
}

export async function getLatestFeedRun(feedId) {
    const { rows: [row] } = await pool.query(
        `SELECT id, trigger_source, status, summary, error, started_at, completed_at
         FROM instantly_refill_runs WHERE feed_id = $1
         ORDER BY started_at DESC LIMIT 1`,
        [feedId]
    );
    return row || null;
}

export function isFeedRunActive(run, now = Date.now()) {
    return run?.status === 'running' && now - new Date(run.started_at).getTime() < RUN_GUARD_MS;
}

// ── Instantly reads ────────────────────────────────────────────────────────

const instantlyCache = new Map();

async function cachedInstantly(key, load) {
    const hit = instantlyCache.get(key);
    if (hit && Date.now() - hit.at < INSTANTLY_CACHE_MS) return hit.value;
    const value = await load();
    instantlyCache.set(key, { at: Date.now(), value });
    return value;
}

/**
 * The plan's lead limit and how many leads the workspace holds now, live from
 * Instantly (cached 5 minutes). Needs the workspace_billing:read scope; on
 * failure returns { error } and the tab falls back to our own counts.
 */
export async function loadInstantlyLeadAllowance(instantlyKey, { refresh = false } = {}) {
    const key = `allowance:${instantlyKey}`;
    if (refresh) instantlyCache.delete(key);
    try {
        return await cachedInstantly(key, async () => {
            const body = await instantlyRequest({ apiKey: instantlyKey, path: '/api/v2/workspace-billing/plan-details' });
            const outreach = body?.subscriptions?.outreach || {};
            const bundle = body?.subscriptions?.bundle || {};
            const plan = Number(outreach.total_lead_limit) > 0 ? outreach : bundle;
            return {
                planName: plan.plan_name || null,
                limit: Number(plan.total_lead_limit) || 0,
                used: Number(plan.current_lead_count) || 0,
                checkedAt: new Date().toISOString()
            };
        });
    } catch (error) {
        return { error: String(error?.message || error).slice(0, 300) };
    }
}

async function loadCampaignDetail(instantlyKey, instantlyCampaignId) {
    return cachedInstantly(`campaign:${instantlyKey}:${instantlyCampaignId}`, () => instantlyRequest({
        apiKey: instantlyKey,
        path: `/api/v2/campaigns/${encodeURIComponent(instantlyCampaignId)}`
    }));
}

/** Capacity for a run: live inboxes when active, the campaign's own limits when a draft. */
async function loadFeedCapacity({ instantlyKey, instantlyCampaignId }) {
    const campaign = await instantlyRequest({
        apiKey: instantlyKey,
        path: `/api/v2/campaigns/${encodeURIComponent(instantlyCampaignId)}`
    });
    const status = Number(campaign?.status);
    if (status === 1) {
        const capacity = await loadCampaignNewLeadCapacity({ instantlyKey, instantlyCampaignId });
        return capacity ? { capacity } : { skipped: 'campaign is not active' };
    }
    if (status === 0) {
        const capacity = plannedCapacity(campaign);
        return capacity ? { capacity } : { skipped: 'draft campaign has no daily limit or new-lead cap set' };
    }
    return { skipped: 'campaign is not active' };
}

// ── Runs ───────────────────────────────────────────────────────────────────

async function loadFeedForRun(feedId) {
    const { rows: [row] } = await pool.query(
        `SELECT f.id, f.agency_id, f.client_id, f.instantly_campaign_id, f.lead_list_id, f.enabled, f.backlog_days,
                c.slug, c.instantly_key
         FROM instantly_campaign_feeds f
         JOIN clients c ON c.id = f.client_id
         WHERE f.id = $1`,
        [feedId]
    );
    return row || null;
}

/**
 * Run one feed. Scheduled runs need the feed on; `force` (Run now) ignores the
 * toggle. `dryRun` syncs and plans only.
 */
export async function runCampaignFeed({ feedId, triggerSource = 'scheduled', force = false, dryRun = false, logger = () => {} }) {
    const feed = await loadFeedForRun(feedId);
    if (!feed) throw new Error(`Feed ${feedId} not found`);
    if (!feed.enabled && !force) return { skipped: 'disabled' };
    if (!feed.lead_list_id) return { skipped: 'no lead list' };
    const instantlyKey = String(feed.instantly_key || '').trim();
    if (!instantlyKey) return { skipped: 'no Instantly key' };

    const base = { listId: feed.lead_list_id, agencyId: feed.agency_id, clientSqlId: feed.client_id };
    return runRefillEngine({
        agencyId: feed.agency_id,
        clientSqlId: feed.client_id,
        clientSlug: feed.slug,
        instantlyKey,
        instantlyCampaignId: feed.instantly_campaign_id,
        backlogDays: feed.backlog_days,
        feedId: feed.id,
        triggerSource,
        dryRun,
        summaryBase: { leadListId: feed.lead_list_id },
        loadCapacity: () => loadFeedCapacity({ instantlyKey, instantlyCampaignId: feed.instantly_campaign_id }),
        selectCandidates: ({ sqlCampaignId, limit }) => selectFeedCandidates(pool, { ...base, sqlCampaignId, limit }),
        // Recounts the whole list and stores it, so the tab is current after every run.
        countPoolLeft: async () => (await refreshFeedListStats(feed.id, { fresh: true }))?.ready ?? 0,
        onRecorded: () => pool.query(`UPDATE instantly_campaign_feeds SET last_run_at = NOW() WHERE id = $1`, [feed.id]),
        report: ({ status, error, summary }) => reportRefillRun({ clientSqlId: feed.client_id, feedId: feed.id, status, error, summary, logger }),
        logger
    });
}

/** Feeds that are on, have a list, and are due (from the hourly refill sweep). */
export async function runDueCampaignFeeds() {
    const { rows } = await pool.query(
        `SELECT f.id, f.agency_id, c.slug
         FROM instantly_campaign_feeds f
         JOIN clients c ON c.id = f.client_id
         WHERE f.enabled = TRUE AND f.lead_list_id IS NOT NULL
           AND c.instantly_key IS NOT NULL AND BTRIM(c.instantly_key) <> ''
           AND (f.last_run_at IS NULL OR f.last_run_at < NOW() - make_interval(secs => $1::float8))
           AND NOT EXISTS (
               SELECT 1 FROM instantly_refill_runs r
               WHERE r.feed_id = f.id AND r.status = 'running'
                 AND r.started_at > NOW() - make_interval(secs => $2::float8)
           )
         ORDER BY f.last_run_at NULLS FIRST`,
        [REFILL_MIN_INTERVAL_MS / 1000, RUN_GUARD_MS / 1000]
    );
    for (const feed of rows) {
        const label = `${feed.agency_id}/${feed.slug} feed ${feed.id}`;
        try {
            await runCampaignFeed({
                feedId: feed.id,
                triggerSource: 'scheduled',
                logger: (m) => console.log(`[instantly-refill][${label}] ${m}`)
            });
        } catch (error) {
            // Logged in instantly_refill_runs; retried after the interval.
            console.error(`[instantly-refill][${label}] failed:`, error?.message || error);
        }
    }
}

// ── Sending tab ────────────────────────────────────────────────────────────

/** Leads in Instantly per campaign, from our last sync. */
async function loadWorkspaceBreakdown(agencyId, clientSqlId) {
    const { rows } = await pool.query(
        `SELECT ic.instantly_campaign_id AS id, ic.name, ic.status,
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE cic.timestamp_last_contact IS NULL AND COALESCE(cic.lead_status, 1) = 1)::int AS waiting,
                COUNT(*) FILTER (WHERE cic.timestamp_last_contact IS NOT NULL AND COALESCE(cic.lead_status, 1) IN (1, 2))::int AS in_sequence
         FROM contact_instantly_campaigns cic
         JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
         WHERE ic.agency_id = $1 AND ic.client_id = $2 AND cic.active = TRUE
         GROUP BY ic.id
         ORDER BY total DESC`,
        [agencyId, clientSqlId]
    );
    return rows.map((row) => ({ ...row, finished: row.total - row.waiting - row.in_sequence }));
}

/** New leads/day per campaign for planning: live runway when active, own limits when a draft. */
async function loadFeedRate({ feed, runway, instantlyKey }) {
    const live = runway?.campaigns?.find((c) => c.id === feed.campaign_id);
    if (live?.active) {
        return { newLeadsPerDay: live.newLeadsPerDay, steps: live.steps, active: true, planned: false, limitedBy: live.limitedBy };
    }
    const campaign = await loadCampaignDetail(instantlyKey, feed.campaign_id);
    const planned = Number(campaign?.status) === 0 ? plannedCapacity(campaign) : null;
    return planned
        ? { newLeadsPerDay: planned.newLeadsPerDay, steps: planned.steps, active: false, planned: true, limitedBy: planned.limitedBy }
        : { newLeadsPerDay: 0, steps: live?.steps ?? 0, active: false, planned: false, limitedBy: null };
}

/**
 * Everything the Sending tab shows: the plan's lead allowance, leads in
 * Instantly per campaign, and each feed with its list progress, pace, the day
 * its list runs out and the room it takes in the workspace.
 */
export async function loadSendingOverview({ agencyId, clientSqlId, instantlyKey, refresh = false }) {
    const [feeds, cleanup, refill, campaigns, leadLists, breakdown] = await Promise.all([
        listCampaignFeeds(agencyId, clientSqlId),
        getCleanupSettings(clientSqlId),
        getRefillSettings(clientSqlId),
        listRefillCampaigns(agencyId, clientSqlId),
        listLeadLists(agencyId, clientSqlId),
        loadWorkspaceBreakdown(agencyId, clientSqlId)
    ]);

    let allowance = null;
    let runway = null;
    const warnings = [];
    if (instantlyKey) {
        [allowance, runway] = await Promise.all([
            loadInstantlyLeadAllowance(instantlyKey, { refresh }),
            feeds.length
                ? loadSendingRunway({ pool, agencyId, sqlClientId: clientSqlId, instantlyKey }).catch((error) => {
                    warnings.push(`Couldn't read campaign capacity from Instantly: ${error?.message || error}`);
                    return null;
                })
                : null
        ]);
    }

    const cleanupEnabled = cleanup?.enabled === true;
    const cleanupDays = Number(cleanup?.days) || 0;
    const now = new Date();

    const feedRows = await Promise.all(feeds.map(async (feed) => {
        // Stored counts, recounted in the background when stale; the tab polls while pending.
        const statsFresh = feed.list_stats && Number(feed.list_stats.listId) === Number(feed.lead_list_id);
        const list = statsFresh ? feed.list_stats : null;
        const listCounting = statsInFlight.has(feed.id)
            || listStatsNeedRefresh({ listId: feed.lead_list_id, stats: feed.list_stats, statsAt: feed.list_stats_at });
        if (listCounting) refreshFeedListStatsInBackground(feed.id);
        const [lastRun, rate, backlog] = await Promise.all([
            getLatestFeedRun(feed.id),
            instantlyKey
                ? loadFeedRate({ feed, runway, instantlyKey }).catch((error) => {
                    warnings.push(`Couldn't read ${feed.campaign_name || feed.campaign_id} from Instantly: ${error?.message || error}`);
                    return null;
                })
                : null,
            countCampaignBacklog(feed.sql_campaign_id)
        ]);
        const perDay = Number(rate?.newLeadsPerDay) || 0;
        const leftToSend = (list?.ready || 0) + backlog;
        const daysLeft = perDay > 0 ? leftToSend / perDay : null;
        return {
            id: feed.id,
            campaignId: feed.campaign_id,
            campaignName: feed.campaign_name || feed.campaign_id,
            campaignStatus: feed.campaign_status,
            leadListId: feed.lead_list_id,
            leadListName: feed.lead_list_name,
            enabled: feed.enabled,
            backlogDays: feed.backlog_days,
            lastRunAt: feed.last_run_at,
            list,
            listCountedAt: statsFresh ? feed.list_stats_at : null,
            listCounting,
            backlog,
            rate,
            daysLeft: daysLeft === null ? null : Math.round(daysLeft * 10) / 10,
            runsOutOn: daysLeft === null ? null : addSendingDays(now, daysLeft, []),
            footprint: rate
                ? estimateFootprint({ newLeadsPerDay: perDay, backlogDays: feed.backlog_days, steps: rate.steps, cleanupEnabled, cleanupDays })
                : null,
            lastRun,
            refillConflict: Boolean(refill?.enabled && refill.campaign_id === feed.campaign_id)
        };
    }));

    const inDb = breakdown.reduce((sum, row) => sum + row.total, 0);
    const plannedFootprint = feedRows
        .filter((feed) => feed.enabled)
        .reduce((sum, feed) => sum + (feed.footprint || 0), 0);
    const limit = Number(allowance?.limit) || 0;
    if (!cleanupEnabled && feeds.some((feed) => feed.enabled)) {
        warnings.push('Lead cleanup is off, so finished leads stay in Instantly and the workspace keeps filling up.');
    }
    if (limit && plannedFootprint > limit * WORKSPACE_WARN_SHARE) {
        warnings.push(`The feeds that are on will hold about ${plannedFootprint.toLocaleString('en-US')} leads in Instantly, over ${Math.round(WORKSPACE_WARN_SHARE * 100)}% of the ${limit.toLocaleString('en-US')} limit. Shorten the cleanup delay or the backlog days, or lower a campaign's daily new leads.`);
    }

    return {
        hasInstantlyKey: Boolean(instantlyKey),
        allowance,
        workspace: { inDb, byCampaign: breakdown, plannedFootprint },
        cleanup: { enabled: cleanupEnabled, days: cleanupDays },
        refill: refill ? { enabled: refill.enabled, campaignId: refill.campaign_id } : null,
        campaigns,
        leadLists,
        feeds: feedRows,
        warnings,
        computedAt: now.toISOString()
    };
}

/** For routes: the feed's run guard. */
export async function assertFeedNotRunning(feedId) {
    if (isFeedRunActive(await getLatestFeedRun(feedId))) {
        throw httpError(409, 'This feed is already running.');
    }
}

