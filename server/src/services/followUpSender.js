/**
 * followUpSender.js
 *
 * Automated follow-up sender driven by Warm Follow Up events in
 * contact_instantly_events. Sequence continues through email_sent events
 * (including those produced by our own sends) and stops only when a blocking
 * event (reply, status-change, meeting booked, etc.) appears after the last
 * Warm Follow Up anchor. Blockers are matched by contact (not campaign), so
 * Calendly bookings with a null campaign_id still suppress follow-ups.
 *
 * Key entry points:
 *   runFollowUpsOnce({ dryRun, filterAgencyId, filterClientSlug, logger })
 *   runFollowUpsForClient({ agencyId, clientSlug, instantlyKey, dryRun, batchSize, logger })
 */

import { pool } from '../config/db.js';
import { buildInstantlyForwardPayload, sendInstantlyForward, sendInstantlyReply } from './instantlyState.js';
import { doNotEmailSql, isContactDoNotEmail } from './doNotEmail.js';
import { buildAssessmentUrl, unsignAssessmentLinks } from './assessmentLinks.js';
import { isEssenceRetentionClient } from './resendScope.js';
import crypto from 'crypto';

// ─── Constants ───────────────────────────────────────────────────────────────

export const WARM_FOLLOW_UP_EVENT = 'Warm Follow Up';

/**
 * Manual opt-out written from the lead modal. A blocker like any other: it
 * stops the sequence until a fresh Warm Follow Up anchor (re-applied label
 * or a new autoresponder send) lands after it.
 */
export const WARM_FOLLOW_UP_REMOVED_EVENT = 'warm_follow_up_removed';

/**
 * Events that stop the follow-up sequence for a contact, provided they appear
 * AFTER the latest Warm Follow Up anchor for that campaign. Matched by
 * contact_id only (not campaign_id) so Calendly / cross-campaign blockers
 * with a null or different campaign_id still suppress follow-ups. email_sent
 * is intentionally absent — it must never block sequence progression.
 */
export const BLOCKER_EVENT_TYPES = [
    'reply_received',
    'email_bounced',
    'lead_unsubscribed',
    'lead_not_interested',
    'lead_meeting_booked',
    'lead_meeting_completed',
    'lead_closed',
    'lead_wrong_person',
    'lead_no_show',
    WARM_FOLLOW_UP_REMOVED_EVENT,
];

const BATCH_SIZE_DEFAULT = parseInt(process.env.FOLLOWUP_BATCH_SIZE || '50', 10) || 50;

/** Sources whose reply_to_uuid is our outbound message id, not a lead-thread anchor. */
const SYNTHETIC_OUTBOUND_EVENT_SOURCES = ['server_follow_up', 'interested_autoresponder'];

/**
 * Choose the Instantly reply anchor from thread events (newest-first).
 * server_follow_up and interested_reply_sent rows store the sent message id in
 * reply_to_uuid; replying to those delivers back to the sending account.
 */
export function resolveThreadReplyAnchor(events = []) {
    const sorted = [...events].sort((a, b) => {
        const tsA = new Date(a.event_timestamp || a.ts || 0).getTime();
        const tsB = new Date(b.event_timestamp || b.ts || 0).getTime();
        return tsB - tsA;
    });

    for (const event of sorted) {
        if (event.event_type === 'reply_received' && event.reply_to_uuid) {
            return {
                reply_to_uuid: event.reply_to_uuid,
                eaccount: event.email_account || null
            };
        }
    }

    for (const event of sorted) {
        const parent = event.payload?.parent_reply_to_uuid;
        if (event.event_type === 'interested_reply_sent' && parent) {
            return {
                reply_to_uuid: parent,
                eaccount: event.email_account || null
            };
        }
    }

    for (const event of sorted) {
        if (SYNTHETIC_OUTBOUND_EVENT_SOURCES.includes(event.source)) continue;
        if (event.event_type === 'interested_reply_sent') continue;
        if (event.reply_to_uuid) {
            return {
                reply_to_uuid: event.reply_to_uuid,
                eaccount: event.email_account || null
            };
        }
    }

    return { reply_to_uuid: null, eaccount: null };
}

function threadReplyToUuidSql(contactIdSql, campaignIdSql) {
    return `COALESCE(
        (
            SELECT e.reply_to_uuid
            FROM contact_instantly_events e
            WHERE e.contact_id = ${contactIdSql}
              AND e.campaign_id = ${campaignIdSql}
              AND e.event_type = 'reply_received'
              AND e.reply_to_uuid IS NOT NULL
            ORDER BY e.event_timestamp DESC
            LIMIT 1
        ),
        (
            SELECT e.payload->>'parent_reply_to_uuid'
            FROM contact_instantly_events e
            WHERE e.contact_id = ${contactIdSql}
              AND e.campaign_id = ${campaignIdSql}
              AND e.event_type = 'interested_reply_sent'
              AND e.payload->>'parent_reply_to_uuid' IS NOT NULL
            ORDER BY e.event_timestamp DESC
            LIMIT 1
        ),
        (
            SELECT e.reply_to_uuid
            FROM contact_instantly_events e
            WHERE e.contact_id = ${contactIdSql}
              AND e.campaign_id = ${campaignIdSql}
              AND e.reply_to_uuid IS NOT NULL
              AND e.source NOT IN ('server_follow_up', 'interested_autoresponder')
              AND e.event_type NOT IN ('interested_reply_sent')
            ORDER BY e.event_timestamp DESC
            LIMIT 1
        )
    )`;
}

function threadEaccountSql(contactIdSql, campaignIdSql) {
    return `COALESCE(
        (
            SELECT e.email_account
            FROM contact_instantly_events e
            WHERE e.contact_id = ${contactIdSql}
              AND e.campaign_id = ${campaignIdSql}
              AND e.event_type = 'reply_received'
              AND e.email_account IS NOT NULL
            ORDER BY e.event_timestamp DESC
            LIMIT 1
        ),
        (
            SELECT e.email_account
            FROM contact_instantly_events e
            WHERE e.contact_id = ${contactIdSql}
              AND e.campaign_id = ${campaignIdSql}
              AND e.event_type = 'interested_reply_sent'
              AND e.email_account IS NOT NULL
            ORDER BY e.event_timestamp DESC
            LIMIT 1
        ),
        (
            SELECT e.email_account
            FROM contact_instantly_events e
            WHERE e.contact_id = ${contactIdSql}
              AND e.campaign_id = ${campaignIdSql}
              AND e.email_account IS NOT NULL
              AND e.source NOT IN ('server_follow_up', 'interested_autoresponder')
            ORDER BY e.event_timestamp DESC
            LIMIT 1
        )
    )`;
}

/** Fetch thread reply metadata for a contact+campaign pair. */
export async function fetchThreadReplyMetadata(db, contactId, campaignId) {
    const result = await db.query(
        `SELECT
            ${threadReplyToUuidSql('$1', '$2')} AS reply_to_uuid,
            ${threadEaccountSql('$1', '$2')} AS eaccount`,
        [contactId, campaignId]
    );
    return result.rows[0] || { reply_to_uuid: null, eaccount: null };
}

// ─── Who a follow-up goes to ─────────────────────────────────────────────────

/** Outbound events that say how our last email in a thread went out. */
const OUTBOUND_DELIVERY_SQL = `(
    e.event_type IN ('interested_reply_sent', 'manual_reply_sent')
    OR (e.event_type = 'email_sent' AND e.source = 'server_follow_up')
)`;

const HONORIFIC_RE = /^(dr|prof|professor|mr|mrs|ms|mx|miss|sir|dame)\.?$/i;

/** "Dr. Irvin Maldonado" → { first: 'Irvin', last: 'Maldonado', full: 'Irvin Maldonado' }. */
export function splitPersonName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    while (parts.length > 1 && HONORIFIC_RE.test(parts[0])) parts.shift();
    if (parts.length === 1 && HONORIFIC_RE.test(parts[0])) parts.shift();
    return { first: parts[0] || '', last: parts.slice(1).join(' '), full: parts.join(' ') };
}

/**
 * How the next follow-up goes out, from the latest email we sent this person's
 * thread. After the lead handed us to a colleague and we forwarded to them, the
 * thread still belongs to the lead (Instantly files the forward, and any answer
 * to it, under the lead), but our follow-ups keep going to the colleague as
 * forwards. Once the colleague writes back and we reply to them, follow-ups are
 * replies addressed to them. Returns:
 *   { mode: 'reply' }                                  to the lead
 *   { mode: 'reply', to, recipients: [{ email, name }] }   to a colleague
 *   { mode: 'forward', to, recipients: [{ email, name }], forwardUuid, originUuid }
 * forwardUuid is our last forwarded email (forwarding it carries our earlier
 * note); originUuid is the lead's email the first forward came from.
 */
export function deliveryFromOutboundEvent(event) {
    const payload = event?.payload || {};
    if (payload.send_mode !== 'forward') {
        const replyTo = String(payload.reply_to || '').trim().toLowerCase();
        return replyTo
            ? { mode: 'reply', to: [replyTo], recipients: [{ email: replyTo, name: payload.reply_to_name || null }] }
            : { mode: 'reply' };
    }
    const to = (Array.isArray(payload.forward_to) ? payload.forward_to : [])
        .map((email) => String(email || '').trim().toLowerCase())
        .filter(Boolean);
    if (!to.length) return { mode: 'reply' };
    const names = new Map(
        (Array.isArray(payload.forward_recipients) ? payload.forward_recipients : [])
            .filter((r) => r?.email)
            .map((r) => [String(r.email).toLowerCase(), r.name || null])
    );
    return {
        mode: 'forward',
        to,
        recipients: to.map((email) => ({ email, name: names.get(email) || null })),
        forwardUuid: payload.email_id || null,
        originUuid: payload.forward_origin_uuid || payload.parent_reply_to_uuid || null
    };
}

export async function resolveFollowUpDelivery(db, contactId) {
    const result = await db.query(
        `SELECT e.event_type, e.source, e.payload
         FROM contact_instantly_events e
         WHERE e.contact_id = $1
           AND ${OUTBOUND_DELIVERY_SQL}
         ORDER BY e.event_timestamp DESC, e.id DESC
         LIMIT 1`,
        [contactId]
    );
    return deliveryFromOutboundEvent(result.rows[0]);
}

/**
 * Template vars for the person the follow-up is written to: on a forward, the
 * name, email and booking prefill are the colleague's, not the lead's.
 */
export function varsForDelivery(vars, delivery) {
    if (!delivery?.recipients?.length) return vars;
    const recipient = delivery.recipients[0];
    const name = splitPersonName(recipient.name);
    const next = {
        ...vars,
        first_name: name.first,
        last_name: name.last,
        full_name: name.full,
        email: recipient.email
    };
    return {
        ...next,
        booking_url: buildEssenceBookingUrl(next),
        offer_url: buildEssenceOfferUrl(next, { utmCampaign: 'acq_build_offer' }),
        // The code would book the call as the lead, so a colleague gets the plain page.
        assessment_url: unsignAssessmentLinks(vars.assessment_url)
    };
}

/** One line for the writer of a forwarded follow-up: who it goes to and why. */
export function deliveryRecipientNote(delivery, leadEmail) {
    if (!delivery?.recipients?.length) return '';
    const people = delivery.recipients
        .map((r) => (r.name ? `${r.name} <${r.email}>` : r.email))
        .join(', ');
    if (delivery.mode !== 'forward') {
        return [
            `This follow-up goes to ${people}, not to the lead.`,
            `${leadEmail || 'The lead'} referred us to them; they wrote to us in this thread and our last email answered them.`,
            'Write to them: greet them by name and follow up on that email.'
        ].join(' ');
    }
    return [
        `This follow-up goes to ${people}, not to the lead.`,
        `${leadEmail || 'The lead'} referred us to them, and our last email went to them as a forward.`,
        'Write to them: greet them by name and follow up on that email.'
    ].join(' ');
}

// ─── Template rendering ───────────────────────────────────────────────────────

/**
 * Render a template string, replacing {{variable}} placeholders with values
 * from the vars object. Missing variables are replaced with an empty string.
 */
export function renderTemplate(template, vars = {}) {
    if (!template || typeof template !== 'string') return '';
    return template.replace(/\{\{(\s*[\w.]+\s*)\}\}/g, (_, key) => {
        const trimmedKey = key.trim();
        const value = vars[trimmedKey];
        if (value === null || value === undefined) return '';
        return String(value);
    });
}

/**
 * Sanitize an HTML string, allowing only a safe subset of tags and attributes.
 * Strips everything else to prevent injection via templates.
 *
 * Allowed tags: p, br, a, img, b, i, em, strong, ul, ol, li, span, div, h1–h4, blockquote
 * Allowed attributes on <a>: href (http/https only), target, rel
 * Allowed attributes on <img>: src (http/https only), alt, width, height
 * All other attributes are stripped.
 */
export function sanitizeHtml(html) {
    if (!html || typeof html !== 'string') return '';

    const ALLOWED_TAGS = new Set([
        'p', 'br', 'a', 'img', 'b', 'i', 'em', 'strong',
        'ul', 'ol', 'li', 'span', 'div',
        'h1', 'h2', 'h3', 'h4', 'blockquote'
    ]);

    // Remove script/style blocks entirely (including their content)
    let safe = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '');

    // Process tags: keep allowed tags, strip disallowed ones but keep their inner text
    safe = safe.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (match, tag, attrs) => {
        const tagLower = tag.toLowerCase();
        if (!ALLOWED_TAGS.has(tagLower)) {
            return ''; // strip disallowed tag entirely
        }
        if (match.startsWith('</')) {
            return `</${tagLower}>`; // closing tag, no attrs
        }
        if (tagLower === 'br') {
            return '<br>';
        }
        if (tagLower === 'a') {
            const hrefMatch = attrs.match(/href\s*=\s*["']([^"']*)["']/i);
            const href = hrefMatch ? hrefMatch[1].trim() : '';
            if (!href || !/^https?:\/\//i.test(href)) {
                return ''; // strip anchor with no safe href
            }
            const escapedHref = href.replace(/"/g, '&quot;');
            return `<a href="${escapedHref}" target="_blank" rel="noopener noreferrer">`;
        }
        if (tagLower === 'img') {
            const srcMatch = attrs.match(/src\s*=\s*["']([^"']*)["']/i);
            const altMatch = attrs.match(/alt\s*=\s*["']([^"']*)["']/i);
            const widthMatch = attrs.match(/width\s*=\s*["']?(\d{1,4})["']?/i);
            const heightMatch = attrs.match(/height\s*=\s*["']?(\d{1,4})["']?/i);

            const src = srcMatch ? srcMatch[1].trim() : '';
            if (!src || !/^https?:\/\//i.test(src)) {
                return '';
            }

            const parts = [`src="${src.replace(/"/g, '&quot;')}"`];
            if (altMatch) {
                parts.push(`alt="${altMatch[1].replace(/"/g, '&quot;')}"`);
            }
            if (widthMatch) {
                parts.push(`width="${widthMatch[1]}"`);
            }
            if (heightMatch) {
                parts.push(`height="${heightMatch[1]}"`);
            }
            return `<img ${parts.join(' ')}>`;
        }
        // For all other allowed tags, strip all attributes
        return `<${tagLower}>`;
    });

    return safe;
}

/**
 * Convert an HTML string to plain text for email plain-text parts.
 * Handles common block tags and strips the rest.
 */
export function htmlToPlainText(html) {
    if (!html || typeof html !== 'string') return '';
    return html
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<\/div>/gi, '\n')
        .replace(/<\/li>/gi, '\n')
        .replace(/<\/h[1-6]>/gi, '\n\n')
        .replace(/<\/blockquote>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// ─── Essence Retention booking URL ────────────────────────────────────────────

export const ESSENCE_BOOKING_URL = 'https://essenceretention.com/booking';
export const ESSENCE_BUILD_OFFER_URL = 'https://essenceretention.com/acq-build-offer';

/**
 * Query-param names the /booking page accepts, in preference order.
 * Only the first alias is written onto the URL; the rest are fallbacks
 * when reading lead data.
 */
const BOOKING_QUERY_FIELDS = [
    { param: 'firstname', keys: ['first_name', 'firstName', 'firstname', 'fname', 'first'] },
    { param: 'lastname', keys: ['last_name', 'lastName', 'lastname', 'lname', 'last'] },
    { param: 'email', keys: ['email', 'mail'] },
    { param: 'website', keys: ['company_domain', 'website', 'url', 'site', 'domain'] }
];

function firstNonEmptyVar(vars, keys) {
    for (const key of keys) {
        const value = vars?.[key];
        if (value == null) continue;
        const trimmed = String(value).trim();
        if (trimmed) return trimmed;
    }
    return '';
}

/**
 * Build https://essenceretention.com/booking with lead prefill params.
 * Omits any field we do not have. Values are URL-encoded.
 */
export function buildEssenceBookingUrl(vars = {}) {
    const parts = [];
    for (const { param, keys } of BOOKING_QUERY_FIELDS) {
        const value = firstNonEmptyVar(vars, keys);
        if (!value) continue;
        parts.push(`${encodeURIComponent(param)}=${encodeURIComponent(value)}`);
    }
    return parts.length ? `${ESSENCE_BOOKING_URL}?${parts.join('&')}` : ESSENCE_BOOKING_URL;
}

/**
 * Build the free popup/welcome-flow VSL URL with optional UTM + website context.
 * Prefill is lighter than /booking — the page qualifies; we only attribute traffic.
 *
 * @param {Record<string, unknown>} [vars]
 * @param {{ utmSource?: string, utmMedium?: string, utmCampaign?: string }} [opts]
 */
export function buildEssenceOfferUrl(vars = {}, opts = {}) {
    const parts = [];
    const website = firstNonEmptyVar(vars, ['company_domain', 'website', 'url', 'site', 'domain']);
    if (website) {
        parts.push(`website=${encodeURIComponent(website)}`);
    }
    const utmSource = String(opts.utmSource || 'outbound').trim();
    const utmMedium = String(opts.utmMedium || 'email').trim();
    const utmCampaign = String(opts.utmCampaign || 'acq_build_offer').trim();
    if (utmSource) parts.push(`utm_source=${encodeURIComponent(utmSource)}`);
    if (utmMedium) parts.push(`utm_medium=${encodeURIComponent(utmMedium)}`);
    if (utmCampaign) parts.push(`utm_campaign=${encodeURIComponent(utmCampaign)}`);
    return parts.length ? `${ESSENCE_BUILD_OFFER_URL}?${parts.join('&')}` : ESSENCE_BUILD_OFFER_URL;
}

// ─── Template variable resolution ────────────────────────────────────────────

/**
 * Resolve template variables for a given contact and campaign from SQL.
 * Returns a flat object of variable name → value.
 */
export async function resolveTemplateVars(db, contactId, campaignId, options = {}) {
    const { clientId = null, emailAccount = null } = options;
    const [contactRow, insightsRow, campaignRow, emailAccountRow] = await Promise.all([
        db.query(
            `SELECT c.full_name, c.email, c.role_type, c.agency_id,
                    co.domain_normalized AS company_domain,
                    cl.slug AS client_slug
             FROM contacts c
             LEFT JOIN companies co ON co.id = c.company_id
             LEFT JOIN clients cl ON cl.id = c.client_id
             WHERE c.id = $1`,
            [contactId]
        ),
        db.query(
            `SELECT attributes FROM contact_insights WHERE contact_id = $1`,
            [contactId]
        ),
        db.query(
            `SELECT name FROM instantly_campaigns WHERE id = $1`,
            [campaignId]
        ),
        clientId && emailAccount
            ? db.query(
                `SELECT email, signature, first_name, last_name
                 FROM email_accounts
                 WHERE client_id = $1
                   AND LOWER(email) = LOWER($2)
                 LIMIT 1`,
                [clientId, emailAccount]
            )
            : Promise.resolve({ rows: [] }),
    ]);

    const contact = contactRow.rows[0] || {};
    const attributes = insightsRow.rows[0]?.attributes || {};
    const campaign = campaignRow.rows[0] || {};
    const account = emailAccountRow.rows[0] || {};

    const fullName = contact.full_name || '';
    const nameParts = fullName.trim().split(/\s+/);
    const firstName = attributes.firstName || attributes.first_name || nameParts[0] || '';
    const lastName = attributes.lastName || attributes.last_name || (nameParts.length > 1 ? nameParts.slice(1).join(' ') : '');

    const vars = {
        first_name: firstName,
        last_name: lastName,
        full_name: fullName,
        email: contact.email || '',
        role_type: contact.role_type || '',
        company_domain: contact.company_domain || '',
        campaign_name: campaign.name || '',
        email_account: account.email || emailAccount || '',
        instantly_signature: account.signature || '',
        email_account_first_name: account.first_name || '',
        email_account_last_name: account.last_name || '',
        // Also expose any contact_insights attributes directly as top-level vars
        ...Object.fromEntries(
            Object.entries(attributes)
                .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
                .map(([k, v]) => [k, String(v)])
        ),
    };

    return {
        ...vars,
        booking_url: buildEssenceBookingUrl(vars),
        offer_url: buildEssenceOfferUrl(vars, { utmCampaign: 'acq_build_offer' }),
        // Signed with the contact id, so only for the client the page belongs to.
        assessment_url: isEssenceRetentionClient({ agencyId: contact.agency_id, clientSlug: contact.client_slug })
            ? buildAssessmentUrl(contactId)
            : ''
    };
}

// ─── DB helpers ───────────────────────────────────────────────────────────────

/**
 * Fetch the next active follow_up_script for a specific contact+campaign.
 *
 * Counts how many successful sends have already been recorded for this
 * contact+campaign, then returns the script at that offset in the ordered
 * sequence (script_order ASC). Returns null when the sequence is exhausted.
 */
async function getNextScriptForProspect(db, clientId, contactId, campaignId) {
    const countResult = await db.query(
        `SELECT COUNT(*) AS sent_count
         FROM follow_up_sends
         WHERE client_id = $1
           AND contact_id = $2
           AND campaign_id = $3
           AND status = 'sent'`,
        [clientId, contactId, campaignId]
    );
    const sentCount = parseInt(countResult.rows[0]?.sent_count || '0', 10);

    const result = await db.query(
        `SELECT id, name, html_template, text_template, step_instruction, script_order
         FROM follow_up_scripts
         WHERE client_id = $1 AND active = TRUE
         ORDER BY script_order ASC
         LIMIT 1 OFFSET $2`,
        [clientId, sentCount]
    );
    return result.rows[0] || null;
}

/**
 * SQL form of draftAllowsFollowUpAgent: no autoresponder draft for the contact,
 * or the latest one was sent.
 */
function latestDraftAllowsAgentSql(contactIdSql) {
    return `COALESCE((
        SELECT d.status
        FROM interested_autoresponder_drafts d
        WHERE d.contact_id = ${contactIdSql}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT 1
    ), 'sent') = 'sent'`;
}

/** Latest autoresponder draft status for a contact, or null when there is none. */
export async function fetchLatestDraftStatus(db, contactId) {
    const result = await db.query(
        `SELECT status
         FROM interested_autoresponder_drafts
         WHERE contact_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [contactId]
    );
    return result.rows[0]?.status || null;
}

/** A lead's agent runs that keep failing stop being retried after this many in a week. */
const AGENT_MAX_FAILED_RUNS_PER_WEEK = 3;

/**
 * Eligibility clauses for agent mode, replacing "sends < active scripts".
 * $1 client, $2 Warm Follow Up event, $4 send date, $5 max touches, $6 min gap in days.
 *
 * Everything is judged per person across all their campaigns, because Instantly
 * can stamp the same reply onto an older campaign. That leaves a duplicate row
 * with no sends and a dead inbox for someone who already finished the sequence.
 *
 * - Only the campaign we last emailed them from counts as their live thread.
 * - Touches are sends + agent skips, so a skip can't loop forever.
 * - Spacing runs from the last send, skip, reply or enrollment, by UTC calendar day.
 * - A lead who already got every static script and no agent send is finished:
 *   raising the touch limit must not restart those leads out of the blue. With
 *   finishedOnly the rule flips, for a deliberate re-engagement send.
 */
export function agentSequenceClauses(contactIdSql = 'cic.contact_id', campaignIdSql = 'cic.campaign_id', { finishedOnly = false } = {}) {
    const sent = `(
               SELECT COUNT(*)::int
               FROM follow_up_sends fus_seq
               WHERE fus_seq.client_id = $1
                 AND fus_seq.contact_id = ${contactIdSql}
                 AND fus_seq.status = 'sent'
           )`;
    const skipped = `(
               SELECT COUNT(*)::int
               FROM follow_up_generation_runs gen_skip
               WHERE gen_skip.contact_id = ${contactIdSql}
                 AND gen_skip.mode = 'send'
                 AND gen_skip.agent_outcome = 'skip'
           )`;
    const stillInSequence = `(
               ${sent} = 0
               OR ${sent} < (
                   SELECT COUNT(*)::int
                   FROM follow_up_scripts fsc
                   WHERE fsc.client_id = $1
                     AND fsc.active = TRUE
               )
               OR EXISTS (
                   SELECT 1
                   FROM follow_up_generation_runs gen_sent
                   WHERE gen_sent.contact_id = ${contactIdSql}
                     AND gen_sent.mode = 'send'
                     AND gen_sent.status = 'completed'
                     AND gen_sent.agent_outcome = 'send'
                     AND gen_sent.follow_up_send_id IS NOT NULL
               )
           )`;
    return `-- Their live thread: the campaign we last emailed them from
           AND ${campaignIdSql} = COALESCE((
               SELECT e_last.campaign_id
               FROM contact_instantly_events e_last
               WHERE e_last.contact_id = ${contactIdSql}
                 AND e_last.campaign_id IS NOT NULL
                 AND e_last.event_type IN ('email_sent', 'interested_reply_sent', 'manual_reply_sent')
               ORDER BY e_last.event_timestamp DESC
               LIMIT 1
           ), ${campaignIdSql})
           -- Touch limit
           AND ${sent} + ${skipped} < $5::int
           -- Finished the static sequence before the agent took over
           AND ${finishedOnly ? `NOT ${stillInSequence}` : stillInSequence}
           -- Spacing: enough send days since the last touch of any kind
           AND NOT EXISTS (
               SELECT 1
               FROM (
                   SELECT fus_gap.created_at AS touched_at
                   FROM follow_up_sends fus_gap
                   WHERE fus_gap.contact_id = ${contactIdSql}
                     AND fus_gap.status = 'sent'
                   UNION ALL
                   SELECT gen_gap.created_at
                   FROM follow_up_generation_runs gen_gap
                   WHERE gen_gap.contact_id = ${contactIdSql}
                     AND gen_gap.mode = 'send'
                     AND gen_gap.agent_outcome = 'skip'
                   UNION ALL
                   SELECT anchor_gap.event_timestamp
                   FROM contact_instantly_events anchor_gap
                   WHERE anchor_gap.contact_id = ${contactIdSql}
                     AND anchor_gap.event_type IN ($2, 'interested_reply_sent', 'manual_reply_sent')
               ) touches
               WHERE (touches.touched_at AT TIME ZONE 'UTC')::date > $4::date - $6::int
           )
           -- Archived, unsent or still-in-review autoresponder draft: no agent
           AND ${latestDraftAllowsAgentSql(contactIdSql)}
           -- Stop retrying a lead whose agent runs keep failing
           AND (
               SELECT COUNT(*)::int
               FROM follow_up_generation_runs gen_failed
               WHERE gen_failed.contact_id = ${contactIdSql}
                 AND gen_failed.mode = 'send'
                 AND gen_failed.status = 'failed'
                 AND gen_failed.created_at > NOW() - INTERVAL '7 days'
           ) < ${AGENT_MAX_FAILED_RUNS_PER_WEEK}`;
}

/**
 * Fetch eligible contact+campaign rows for a client+date.
 *
 * Eligibility requires:
 *   1. Active campaign/contact row with a non-null email.
 *   2. At least one Warm Follow Up event exists.
 *   3. No blocking event appears AFTER the latest Warm Follow Up anchor
 *      for this contact (any campaign_id, including null — e.g. Calendly).
 *      (email_sent is explicitly excluded from blockers.)
 *   4. No successful follow_up_send exists for today.
 *   5. At least one active follow_up_script remains in the sequence
 *      (sent count < active script count).
 */
export async function getEligibleProspects(db, clientId, sentForDate, agentConfig = null) {
    const sequenceClauses = agentConfig
        ? agentSequenceClauses('cic.contact_id', 'cic.campaign_id', { finishedOnly: agentConfig.finishedOnly === true })
        : `-- Sequence not exhausted: fewer successful sends than active scripts
           AND (
               SELECT COUNT(*)::int
               FROM follow_up_sends fus_seq
               WHERE fus_seq.client_id = $1
                 AND fus_seq.contact_id = cic.contact_id
                 AND fus_seq.campaign_id = cic.campaign_id
                 AND fus_seq.status = 'sent'
           ) < (
               SELECT COUNT(*)::int
               FROM follow_up_scripts fsc
               WHERE fsc.client_id = $1
                 AND fsc.active = TRUE
           )`;
    const result = await db.query(
        `SELECT
            cic.contact_id,
            cic.campaign_id,
            cic.instantly_lead_id,
            ic.instantly_campaign_id,
            c.email,
            c.company_id,
            (
                SELECT COALESCE(
                    NULLIF(BTRIM(e.payload->>'subject'), ''),
                    NULLIF(BTRIM(e.payload->>'email_subject'), ''),
                    NULLIF(BTRIM(e.payload->>'thread_subject'), ''),
                    NULLIF(BTRIM(e.payload->>'reply_subject'), '')
                )
                FROM contact_instantly_events e
                WHERE e.contact_id = cic.contact_id
                  AND e.campaign_id = cic.campaign_id
                  AND COALESCE(
                      NULLIF(BTRIM(e.payload->>'subject'), ''),
                      NULLIF(BTRIM(e.payload->>'email_subject'), ''),
                      NULLIF(BTRIM(e.payload->>'thread_subject'), ''),
                      NULLIF(BTRIM(e.payload->>'reply_subject'), '')
                  ) IS NOT NULL
                ORDER BY e.event_timestamp DESC
                LIMIT 1
            ) AS thread_subject,
            -- Inbound thread anchor (exclude our own outbound follow-up/autoresponder ids)
            ${threadReplyToUuidSql('cic.contact_id', 'cic.campaign_id')} AS reply_to_uuid,
            ${threadEaccountSql('cic.contact_id', 'cic.campaign_id')} AS eaccount
         FROM contact_instantly_campaigns cic
         JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
         JOIN contacts c ON c.id = cic.contact_id
         WHERE ic.client_id = $1
           AND cic.active = TRUE
           AND c.email IS NOT NULL
           -- Never email anyone who was ever won or is on the domain blocklist
           AND NOT ${doNotEmailSql('cic.contact_id')}
           -- Must have at least one Warm Follow Up event
           AND EXISTS (
               SELECT 1
               FROM contact_instantly_events wfu
               WHERE wfu.contact_id = cic.contact_id
                 AND wfu.campaign_id = cic.campaign_id
                 AND wfu.event_type = $2
           )
           -- No blocker event after the latest Warm Follow Up anchor
           -- (contact-scoped: ignore blocker.campaign_id so Calendly bookings count)
           AND NOT EXISTS (
               SELECT 1
               FROM contact_instantly_events blocker
               WHERE blocker.contact_id = cic.contact_id
                 AND blocker.event_type = ANY($3::text[])
                 AND blocker.event_timestamp > (
                     SELECT MAX(anchor.event_timestamp)
                     FROM contact_instantly_events anchor
                     WHERE anchor.contact_id = cic.contact_id
                       AND anchor.campaign_id = cic.campaign_id
                       AND anchor.event_type = $2
                 )
           )
           -- No successful send today
           AND NOT EXISTS (
               SELECT 1
               FROM follow_up_sends fus
               WHERE fus.contact_id = cic.contact_id
                 AND fus.campaign_id = cic.campaign_id
                 AND fus.status = 'sent'
                 AND fus.sent_for_date = $4::date
           )
           -- No in-flight AI generation for today
           AND NOT EXISTS (
               SELECT 1
               FROM follow_up_generation_runs gen
               WHERE gen.contact_id = cic.contact_id
                 AND gen.campaign_id = cic.campaign_id
                 AND gen.mode = 'send'
                 AND gen.status = 'running'
                 AND gen.sent_for_date = $4::date
           )
           ${sequenceClauses}
           ${agentConfig?.finishedOnly === true
               ? `-- Warmest first: most recent reply from them
           ORDER BY (
               SELECT MAX(r.event_timestamp)
               FROM contact_instantly_events r
               WHERE r.contact_id = cic.contact_id AND r.event_type = 'reply_received'
           ) DESC NULLS LAST`
               : ''}`,
        agentConfig
            ? [clientId, WARM_FOLLOW_UP_EVENT, BLOCKER_EVENT_TYPES, sentForDate, agentConfig.maxTouches, agentConfig.minGapDays]
            : [clientId, WARM_FOLLOW_UP_EVENT, BLOCKER_EVENT_TYPES, sentForDate]
    );
    return result.rows;
}

/**
 * Race-safe pre-send recheck executed inside a short transaction.
 * Returns { blocked: true, reason } or { blocked: false }.
 *
 * This prevents stale queued work from sending after a reply or status change
 * arrives between eligibility scan and the actual API call.
 */
export async function recheckProspect(db, contactId, campaignId, sentForDate) {
    if (await isContactDoNotEmail(db, contactId)) {
        return { blocked: true, reason: 'do_not_email' };
    }

    // Contact-scoped blocker check after latest Warm Follow Up for this campaign
    // (no blocker.campaign_id filter — Calendly / null-campaign events still block)
    const blockerResult = await db.query(
        `SELECT 1
         FROM contact_instantly_events blocker
         WHERE blocker.contact_id = $1
           AND blocker.event_type = ANY($2::text[])
           AND blocker.event_timestamp > (
               SELECT MAX(anchor.event_timestamp)
               FROM contact_instantly_events anchor
               WHERE anchor.contact_id = $1
                 AND anchor.campaign_id = $3
                 AND anchor.event_type = $4
           )
         LIMIT 1`,
        [contactId, BLOCKER_EVENT_TYPES, campaignId, WARM_FOLLOW_UP_EVENT]
    );
    if (blockerResult.rows.length > 0) {
        return { blocked: true, reason: 'blocker_event_appeared' };
    }

    // Check for duplicate successful send today
    const dupResult = await db.query(
        `SELECT 1
         FROM follow_up_sends
         WHERE contact_id = $1
           AND campaign_id = $2
           AND status = 'sent'
           AND sent_for_date = $3::date
         LIMIT 1`,
        [contactId, campaignId, sentForDate]
    );
    if (dupResult.rows.length > 0) {
        return { blocked: true, reason: 'already_sent_today' };
    }

    return { blocked: false };
}

/**
 * Insert a follow_up_sends row. Returns the inserted id.
 */
async function persistSend(db, {
    clientId, contactId, companyId, campaignId, scriptId,
    instantlyLeadId, replyToUuid, eaccount,
    renderedSubject, renderedHtml, renderedText,
    status, errorCode, errorMessage, retryable, sentForDate
}) {
    const result = await db.query(
        `INSERT INTO follow_up_sends (
            client_id, contact_id, company_id, campaign_id, follow_up_script_id,
            instantly_lead_id, reply_to_uuid, eaccount,
            rendered_subject, rendered_html, rendered_text,
            status, error_code, error_message, retryable, sent_for_date
        ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8,
            $9, $10, $11,
            $12, $13, $14, $15, $16::date
        )
        ON CONFLICT DO NOTHING
        RETURNING id`,
        [
            clientId, contactId, companyId, campaignId, scriptId,
            instantlyLeadId, replyToUuid, eaccount,
            renderedSubject, renderedHtml, renderedText,
            status, errorCode, errorMessage, retryable, sentForDate
        ]
    );
    return result.rows[0]?.id || null;
}

/**
 * Update a follow_up_sends row outcome after the API call resolves.
 */
async function updateSendOutcome(db, sendId, { status, errorCode, errorMessage, retryable }) {
    await db.query(
        `UPDATE follow_up_sends
         SET status = $2, error_code = $3, error_message = $4,
             retryable = $5, updated_at = NOW()
         WHERE id = $1`,
        [sendId, status, errorCode || null, errorMessage || null, retryable]
    );
}

/**
 * Insert a synthetic Instantly-style activity row for a successful server-side
 * follow-up send so it appears in lead activity even when Instantly does not
 * emit a webhook for the outbound reply.
 */
async function persistSentFollowUpActivity(db, {
    agencyId,
    clientId,
    contactId,
    campaignId,
    instantlyCampaignId,
    instantlyLeadId,
    email,
    eaccount,
    parentReplyToUuid,
    sentReplyId,
    renderedSubject,
    renderedHtml,
    renderedText,
    sendId,
    delivery = null
}) {
    const eventTimestamp = new Date().toISOString();
    const fingerprint = crypto
        .createHash('sha256')
        .update(`follow-up-email-sent|${sendId}`)
        .digest('hex');
    const payload = {
        event_type: 'email_sent',
        source: 'server_follow_up',
        subject: renderedSubject || null,
        email_subject: renderedSubject || null,
        email_text: renderedText || null,
        email_html: renderedHtml || null,
        email_id: sentReplyId || null,
        parent_reply_to_uuid: parentReplyToUuid || null,
        follow_up_send_id: sendId,
        ...(delivery?.mode === 'forward'
            ? {
                send_mode: 'forward',
                forward_to: delivery.to,
                forward_recipients: delivery.recipients,
                forward_origin_uuid: delivery.originUuid || null
            }
            : {}),
        ...(delivery?.mode === 'reply' && delivery.recipients?.length
            ? { reply_to: delivery.recipients[0].email, reply_to_name: delivery.recipients[0].name || null }
            : {})
    };

    await db.query(
        `INSERT INTO contact_instantly_events (
            agency_id, client_id, contact_id, campaign_id, instantly_campaign_id, instantly_lead_id,
            event_type, reply_category, lead_email, email_account, message_text,
            reply_text_snippet, reply_to_uuid, event_timestamp, fingerprint, source, payload
        )
        VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11,
            $12, $13, $14, $15, $16, $17::jsonb
        )
        ON CONFLICT (source, fingerprint) DO NOTHING`,
        [
            agencyId,
            clientId,
            contactId,
            campaignId,
            instantlyCampaignId || null,
            instantlyLeadId || null,
            'email_sent',
            null,
            email || null,
            eaccount || null,
            renderedText || null,
            renderedText ? renderedText.split('\n').find((line) => line.trim()) || null : null,
            sentReplyId || parentReplyToUuid || null,
            eventTimestamp,
            fingerprint,
            'server_follow_up',
            JSON.stringify(payload)
        ]
    );
}

/**
 * Warm follow-up state for one contact, per enrolled campaign: the latest
 * anchor, the first blocker after it (same contact-scoped rule as
 * getEligibleProspects), and how many sends have gone out. `enrolled` is
 * true when any campaign has an anchor with no blocker after it.
 */
export async function getWarmFollowUpState(db, contactId) {
    const result = await db.query(
        `WITH anchors AS (
            SELECT e.campaign_id, MAX(e.event_timestamp) AS anchor_at
            FROM contact_instantly_events e
            WHERE e.contact_id = $1
              AND e.event_type = $2
              AND e.campaign_id IS NOT NULL
            GROUP BY e.campaign_id
        )
        SELECT
            a.campaign_id,
            ic.instantly_campaign_id,
            ic.name AS campaign_name,
            a.anchor_at,
            blocker.event_type AS blocked_by,
            blocker.event_timestamp AS blocked_at,
            blocker.source AS blocked_source,
            (
                SELECT COUNT(*)::int
                FROM follow_up_sends fus
                WHERE fus.contact_id = $1
                  AND fus.campaign_id = a.campaign_id
                  AND fus.status = 'sent'
            ) AS sent_count
        FROM anchors a
        JOIN instantly_campaigns ic ON ic.id = a.campaign_id
        LEFT JOIN LATERAL (
            SELECT e.event_type, e.event_timestamp, e.source
            FROM contact_instantly_events e
            WHERE e.contact_id = $1
              AND e.event_type = ANY($3::text[])
              AND e.event_timestamp > a.anchor_at
            ORDER BY e.event_timestamp ASC
            LIMIT 1
        ) blocker ON TRUE
        ORDER BY a.anchor_at DESC`,
        [contactId, WARM_FOLLOW_UP_EVENT, BLOCKER_EVENT_TYPES]
    );

    const campaigns = result.rows.map((row) => ({
        campaign_id: row.campaign_id,
        instantly_campaign_id: row.instantly_campaign_id,
        campaign_name: row.campaign_name,
        anchor_at: row.anchor_at,
        sent_count: row.sent_count,
        active: !row.blocked_by,
        blocked_by: row.blocked_by || null,
        blocked_at: row.blocked_at || null,
        blocked_source: row.blocked_source || null
    }));

    return {
        enrolled: campaigns.some((campaign) => campaign.active),
        campaigns
    };
}

/**
 * Take a contact out of warm follow-ups by writing a manual blocker event.
 * Returns null when nothing is active (nothing to stop). The event hangs off
 * the most recently anchored active campaign, but blocks every campaign of
 * the contact — same scope as the other blockers.
 */
export async function removeContactFromWarmFollowUps(db, {
    agencyId,
    clientId,
    contactId,
    leadEmail = null,
    removedBy = null,
    reason = null
}) {
    const state = await getWarmFollowUpState(db, contactId);
    const target = state.campaigns.find((campaign) => campaign.active);
    if (!target) return null;

    const membership = await db.query(
        `SELECT instantly_lead_id
         FROM contact_instantly_campaigns
         WHERE contact_id = $1 AND campaign_id = $2
         LIMIT 1`,
        [contactId, target.campaign_id]
    );

    const eventTimestamp = new Date().toISOString();
    const fingerprint = crypto
        .createHash('sha256')
        .update([WARM_FOLLOW_UP_REMOVED_EVENT, String(contactId), String(target.campaign_id), eventTimestamp].join('|'))
        .digest('hex');
    const payload = {
        event_type: WARM_FOLLOW_UP_REMOVED_EVENT,
        source: 'manual',
        removed_by: removedBy,
        ...(reason ? { reason } : {}),
        previous_anchor_at: target.anchor_at,
        sent_count_at_removal: target.sent_count
    };

    const result = await db.query(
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
            clientId,
            contactId,
            target.campaign_id,
            target.instantly_campaign_id || null,
            membership.rows[0]?.instantly_lead_id || null,
            WARM_FOLLOW_UP_REMOVED_EVENT,
            leadEmail || null,
            'Removed from warm follow-ups',
            eventTimestamp,
            fingerprint,
            JSON.stringify(payload)
        ]
    );

    return { event: result.rows[0] || null, campaign: target };
}

/**
 * Enroll a contact in the warm follow-up sequence after an interested autoresponder send.
 * Inserts a Warm Follow Up anchor event (idempotent per draft).
 */
export async function persistWarmFollowUpAnchorFromAutoresponder(db, {
    draftId,
    agencyId,
    clientId,
    contactId,
    campaignId,
    instantlyCampaignId,
    instantlyLeadId,
    leadEmail,
    eaccount,
    autoresponderSentEventId = null,
    eventTimestamp = null
}) {
    const ts = eventTimestamp || new Date().toISOString();
    const fingerprint = crypto
        .createHash('sha256')
        .update(`warm-follow-up-from-autoresponder|${draftId}`)
        .digest('hex');
    const payload = {
        event_type: WARM_FOLLOW_UP_EVENT,
        source: 'interested_autoresponder',
        interested_autoresponder_draft_id: draftId,
        autoresponder_sent_event_id: autoresponderSentEventId,
        auto_enrolled: true
    };

    const result = await db.query(
        `INSERT INTO contact_instantly_events (
            agency_id, client_id, contact_id, campaign_id, instantly_campaign_id, instantly_lead_id,
            event_type, reply_category, lead_email, email_account, message_text,
            reply_text_snippet, reply_to_uuid, event_timestamp, fingerprint, source, payload
        )
        VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11,
            $12, $13, $14, $15, $16, $17::jsonb
        )
        ON CONFLICT (source, fingerprint) DO NOTHING
        RETURNING id`,
        [
            agencyId,
            clientId,
            contactId,
            campaignId,
            instantlyCampaignId || null,
            instantlyLeadId || null,
            WARM_FOLLOW_UP_EVENT,
            null,
            leadEmail || null,
            eaccount || null,
            null,
            null,
            null,
            ts,
            fingerprint,
            'interested_autoresponder',
            JSON.stringify(payload)
        ]
    );
    return result.rows[0]?.id || null;
}

// ─── Sending ─────────────────────────────────────────────────────────────────

/**
 * Forward a follow-up to the people the lead referred us to. Forwards our last
 * forwarded email; if Instantly refuses that one (a 4xx, so nothing went out),
 * forwards the lead's original email instead. Never retried after a timeout or
 * 5xx: it may already have gone.
 */
async function forwardFollowUp(apiKey, { delivery, eaccount, subject, html, text, logger = () => {} }) {
    const recipients = { to: delivery.to, cc: [], bcc: [] };
    const send = (uuid) => sendInstantlyForward(apiKey, buildInstantlyForwardPayload({
        replyToUuid: uuid, eaccount, subject, html, text, recipients
    }));
    const primary = delivery.forwardUuid || delivery.originUuid;
    try {
        return await send(primary);
    } catch (error) {
        const status = Number(error?.instantlyStatus);
        const refused = status >= 400 && status < 500 && status !== 429;
        if (!refused || !delivery.originUuid || delivery.originUuid === primary) throw error;
        logger(`[follow-up] Forward of ${primary} refused (${status}); forwarding the lead's email ${delivery.originUuid} instead`);
        return send(delivery.originUuid);
    }
}

/**
 * Send a single follow-up reply via Instantly and record the outcome.
 */
async function sendFollowUpForProspect({
    prospect, script, vars, apiKey, agencyId, clientId, sentForDate, logger, dryRun, delivery = null
}) {
    const renderedSubject = prospect.thread_subject || null;
    const rawHtml = renderTemplate(script.html_template, vars);
    const renderedHtml = sanitizeHtml(rawHtml);
    const renderedText = script.text_template
        ? renderTemplate(script.text_template, vars)
        : htmlToPlainText(renderedHtml);

    return sendRenderedFollowUp({
        prospect,
        script,
        renderedHtml,
        renderedText,
        renderedSubject,
        apiKey,
        agencyId,
        clientId,
        sentForDate,
        logger,
        dryRun,
        delivery
    });
}

/**
 * Persist + send an already-rendered follow-up body via Instantly.
 * Used by the template path and by the AI generation workflow.
 */
export async function sendRenderedFollowUp({
    prospect,
    script,
    renderedHtml,
    renderedText,
    renderedSubject,
    apiKey,
    agencyId,
    clientId,
    sentForDate,
    logger,
    dryRun = false,
    delivery = null
}) {
    const { contact_id: contactId, campaign_id: campaignId, company_id: companyId,
            instantly_lead_id: instantlyLeadId, instantly_campaign_id: instantlyCampaignId } = prospect;
    const sendDelivery = delivery || await resolveFollowUpDelivery(pool, contactId);
    const forwarding = sendDelivery.mode === 'forward';
    // Who actually receives it, for logs.
    const email = sendDelivery.to?.length ? sendDelivery.to.join(', ') : prospect.email;

    // Last line of defence for every follow-up send, static or AI.
    if (await isContactDoNotEmail(pool, contactId)) {
        logger(`[follow-up] Not sending to ${email} (contact=${contactId}): lead is on the do-not-email list (won or blocked domain)`);
        return { skipped: true, reason: 'do_not_email' };
    }

    let replyToUuid = prospect.reply_to_uuid || null;
    let eaccount = prospect.eaccount || null;
    if (!replyToUuid || !eaccount) {
        const meta = await fetchThreadReplyMetadata(pool, contactId, campaignId);
        replyToUuid = replyToUuid || meta.reply_to_uuid;
        eaccount = eaccount || meta.eaccount;
    }
    if (forwarding) {
        // Forward our last forward, so their copy carries our earlier note.
        replyToUuid = sendDelivery.forwardUuid || sendDelivery.originUuid || null;
    }

    const sendId = await persistSend(pool, {
        clientId, contactId, companyId, campaignId, scriptId: script?.id || null,
        instantlyLeadId, replyToUuid, eaccount,
        renderedSubject, renderedHtml, renderedText,
        status: 'pending', errorCode: null, errorMessage: null,
        retryable: false, sentForDate
    });

    if (!sendId) {
        // ON CONFLICT DO NOTHING means a row already exists (race between workers)
        logger(`[follow-up] Skipped duplicate pending row for contact=${contactId} campaign=${campaignId}`);
        return { skipped: true, reason: 'duplicate_pending' };
    }

    if (dryRun) {
        logger(`[follow-up] [DRY RUN] Would send to ${email} (contact=${contactId}) subject="${renderedSubject || '(thread subject)'}"`);
        await updateSendOutcome(pool, sendId, { status: 'dry_run', retryable: false });
        return { dryRun: true, sendId, subject: renderedSubject };
    }

    if (!replyToUuid || !eaccount) {
        logger(`[follow-up] Blocked: missing thread metadata for contact=${contactId} (reply_to_uuid=${replyToUuid}, eaccount=${eaccount})`);
        await updateSendOutcome(pool, sendId, {
            status: 'blocked_missing_thread',
            errorCode: 'missing_thread_metadata',
            errorMessage: `reply_to_uuid=${replyToUuid ?? 'null'}, eaccount=${eaccount ?? 'null'}`,
            retryable: false
        });
        return { blocked: true, reason: 'missing_thread_metadata', sendId };
    }

    try {
        // Instantly requires `subject` on /emails/reply even when continuing a thread.
        const subject = String(renderedSubject || '').trim() || 'Re:';
        const replyResult = forwarding
            ? await forwardFollowUp(apiKey, {
                delivery: sendDelivery,
                eaccount,
                subject,
                html: renderedHtml,
                text: renderedText,
                logger
            })
            : await sendInstantlyReply(apiKey, {
                reply_to_uuid: replyToUuid,
                eaccount,
                subject,
                body: { html: renderedHtml, text: renderedText },
            });

        await updateSendOutcome(pool, sendId, { status: 'sent', retryable: false });
        await persistSentFollowUpActivity(pool, {
            agencyId,
            clientId,
            contactId,
            campaignId,
            instantlyCampaignId,
            instantlyLeadId,
            // The thread stays the lead's, even when the email went to someone they referred us to.
            email: prospect.email,
            eaccount,
            parentReplyToUuid: replyToUuid,
            sentReplyId: replyResult?.id || replyResult?.email_id || null,
            renderedSubject,
            renderedHtml,
            renderedText,
            sendId,
            delivery: sendDelivery
        });
        logger(`[follow-up] ${forwarding ? 'Forwarded' : 'Sent'} to ${email} (contact=${contactId}) subject="${renderedSubject || '(thread subject)'}"`);
        return { sent: true, sendId };
    } catch (err) {
        const retryable = err?.retryable === true;
        const status = retryable ? 'failed_retryable' : 'failed_permanent';
        const errorCode = String(err?.statusCode || err?.code || 'unknown');
        const errorMessage = err?.message || String(err);

        await updateSendOutcome(pool, sendId, { status, errorCode, errorMessage, retryable });
        logger(`[follow-up] Failed send to ${email} (contact=${contactId}): [${errorCode}] ${errorMessage}`);
        return { failed: true, retryable, sendId, errorCode, errorMessage };
    }
}

// ─── Client-level orchestration ──────────────────────────────────────────────

/**
 * Run follow-up sends for a single client.
 * Returns a summary of outcomes.
 */
export async function runFollowUpsForClient({
    agencyId,
    clientSlug,
    instantlyKey,
    clientId,
    dryRun = false,
    batchSize = BATCH_SIZE_DEFAULT,
    logger = () => {}
}) {
    const summary = { eligible: 0, sent: 0, blocked: 0, skipped: 0, failed: 0, dryRun: 0, queued: 0 };

    // Use today in UTC; worker can override sentForDate to apply timezone offset externally
    const sentForDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

    // Enforce client-configured send-day schedule (DOW: 0=Sun … 6=Sat, matching Date.getUTCDay())
    const clientRow = await pool.query(
        `SELECT follow_up_send_days, follow_up_system_prompt, follow_up_ai_enabled,
                follow_up_agent_enabled, follow_up_agent_max_touches, follow_up_agent_min_gap_days
         FROM clients WHERE id = $1`,
        [clientId]
    );
    const systemPrompt = clientRow.rows[0]?.follow_up_system_prompt || '';
    const aiEnabled = clientRow.rows[0]?.follow_up_ai_enabled === true;
    // Live only when AI is live AND the agent is on AND it has a prompt to work from.
    const agentConfig = aiEnabled
        && clientRow.rows[0]?.follow_up_agent_enabled === true
        && systemPrompt.trim()
        ? {
            maxTouches: clientRow.rows[0].follow_up_agent_max_touches,
            minGapDays: clientRow.rows[0].follow_up_agent_min_gap_days
        }
        : null;
    const sendDays = clientRow.rows[0]?.follow_up_send_days ?? [1, 2, 3, 4, 5];
    const todayDow = new Date().getUTCDay();
    if (!sendDays.includes(todayDow)) {
        logger(`[follow-up] Skipping client=${clientId}: today (DOW=${todayDow}) not in send schedule [${sendDays.join(',')}]`);
        return summary;
    }

    const prospects = await getEligibleProspects(pool, clientId, sentForDate, agentConfig);
    summary.eligible = prospects.length;
    logger(`[follow-up] ${prospects.length} eligible prospect(s) for client=${clientId} date=${sentForDate}`);

    const batch = prospects.slice(0, batchSize);

    const queueAiRun = async (prospect, scriptId) => {
        let queuedRunId = null;
        try {
            const { startFollowUpGeneration } = await import('./warmFollowUpGeneration/index.js');
            const { isWarmFollowUpWorkflowConfigured, triggerWarmFollowUpWorkflow } = await import('./warmFollowUpGeneration/trigger.js');
            if (!isWarmFollowUpWorkflowConfigured()) {
                throw new Error('Warm-follow-up workflow is not configured (WORKFLOW_TRIGGER_SECRET).');
            }
            const runMode = dryRun ? 'preview' : 'send';
            const run = await startFollowUpGeneration({
                agencyId,
                clientId,
                contactId: prospect.contact_id,
                campaignId: prospect.campaign_id,
                scriptId,
                mode: runMode,
                sentForDate
            });
            queuedRunId = run.id;
            await triggerWarmFollowUpWorkflow({ runId: run.id, agencyId });
            logger(`[follow-up] queued AI ${runMode} run=${run.id} contact=${prospect.contact_id}`);
            if (dryRun) summary.dryRun += 1;
            else summary.queued += 1;
        } catch (err) {
            logger(`[follow-up] Failed to queue AI follow-up for contact=${prospect.contact_id}: ${err.message}`);
            if (queuedRunId) {
                try {
                    const { failGenerationRun } = await import('./warmFollowUpGeneration/index.js');
                    await failGenerationRun({
                        runId: queuedRunId,
                        agencyId,
                        errorInfo: { message: err.message }
                    });
                } catch {
                    // Keep the original queue failure as the worker outcome.
                }
            }
            summary.failed += 1;
        }
    };

    for (const prospect of batch) {
        // Race-safe recheck immediately before sending
        const recheck = await recheckProspect(pool, prospect.contact_id, prospect.campaign_id, sentForDate);
        if (recheck.blocked) {
            logger(`[follow-up] Recheck blocked contact=${prospect.contact_id}: ${recheck.reason}`);
            summary.skipped += 1;
            continue;
        }

        if (agentConfig) {
            // No script row: the agent decides the angle. Don't spend a run on a
            // lead we could never reply to.
            if (!prospect.reply_to_uuid || !prospect.eaccount) {
                logger(`[follow-up] Agent skipped contact=${prospect.contact_id}: missing thread metadata`);
                summary.blocked += 1;
                continue;
            }
            await queueAiRun(prospect, null);
            continue;
        }

        // Determine the next script in the sequence for this specific prospect
        const script = await getNextScriptForProspect(pool, clientId, prospect.contact_id, prospect.campaign_id);
        if (!script) {
            logger(`[follow-up] Sequence exhausted for contact=${prospect.contact_id} campaign=${prospect.campaign_id}, skipping`);
            summary.skipped += 1;
            continue;
        }
        logger(`[follow-up] contact=${prospect.contact_id} → script_order=${script.script_order} (id=${script.id})`);

        const { shouldUseAiFollowUpCopy } = await import('./warmFollowUpGeneration/prompt.js');
        if (shouldUseAiFollowUpCopy({
            enabled: aiEnabled,
            systemPrompt,
            stepInstruction: script.step_instruction
        })) {
            await queueAiRun(prospect, script.id);
            continue;
        }

        let vars;
        let delivery;
        try {
            delivery = await resolveFollowUpDelivery(pool, prospect.contact_id);
            vars = varsForDelivery(await resolveTemplateVars(pool, prospect.contact_id, prospect.campaign_id, {
                clientId,
                emailAccount: prospect.eaccount || null
            }), delivery);
        } catch (err) {
            logger(`[follow-up] Failed to resolve vars for contact=${prospect.contact_id}: ${err.message}`);
            summary.skipped += 1;
            continue;
        }

        const result = await sendFollowUpForProspect({
            prospect, script, vars, apiKey: instantlyKey,
            agencyId, clientId, sentForDate, dryRun, logger, delivery
        });

        if (result.sent) summary.sent += 1;
        else if (result.dryRun) summary.dryRun += 1;
        else if (result.blocked) summary.blocked += 1;
        else if (result.skipped) summary.skipped += 1;
        else if (result.failed) summary.failed += 1;
    }

    return summary;
}

// ─── Top-level entry point ────────────────────────────────────────────────────

/**
 * List all clients with an Instantly key from Firestore, resolve their SQL
 * client_id, then run follow-ups for each. Exported for use by worker and
 * one-off scripts.
 */
export async function runFollowUpsOnce({
    dryRun = false,
    filterAgencyId = '',
    filterClientSlug = '',
    batchSize = BATCH_SIZE_DEFAULT,
    logger = console.log
} = {}) {
    const { listClientsWithInstantlyKey } = await import('./db/queries.js');
    const allClients = await listClientsWithInstantlyKey({
        agencyId: filterAgencyId || null,
        clientSlug: filterClientSlug || null
    });

    const selected = allClients.filter((c) => {
        if (filterAgencyId && c.agencyId !== filterAgencyId) return false;
        if (filterClientSlug && c.clientSlug !== filterClientSlug) return false;
        return true;
    });

    if (!selected.length) {
        logger('[follow-up] No clients matched the filters.');
        return;
    }

    const overallSummary = { sent: 0, blocked: 0, skipped: 0, failed: 0, dryRun: 0, eligible: 0, queued: 0 };

    for (const client of selected) {
        const clientId = Number(client.clientId) || null;
        if (!clientId) {
            logger(`[follow-up] Missing client_id for ${client.agencyId}/${client.clientSlug}, skipping`);
            continue;
        }

        try {
            const summary = await runFollowUpsForClient({
                agencyId: client.agencyId,
                clientSlug: client.clientSlug,
                instantlyKey: client.instantlyKey,
                clientId,
                dryRun,
                batchSize,
                logger
            });
            logger(`[follow-up] Summary for ${client.agencyId}/${client.clientSlug}:`, summary);
            for (const key of Object.keys(overallSummary)) {
                overallSummary[key] += summary[key] || 0;
            }
        } catch (err) {
            logger(`[follow-up] Client run failed for ${client.agencyId}/${client.clientSlug}: ${err.message}`);
        }
    }

    logger('[follow-up] Overall summary:', overallSummary);
    return overallSummary;
}
