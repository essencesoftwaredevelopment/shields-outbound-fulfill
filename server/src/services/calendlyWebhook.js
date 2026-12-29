import crypto from 'crypto';
import axios from 'axios';
import { pool } from '../lib/db.js';
import { getOrCreateClient } from '../services/db/queries.js';
import { notifyEssenceAiDemoBooked } from './discoveryCallResend.js';
import { applyCalendlyNoShow } from './db/funnelInputs.js';
import { resolveCaseStudyIndustry } from './discoveryCallCaseStudy.js';
import { getAgencySettings, calendlyDomainMatchMode } from './db/agencySettings.js';
import { companyEmailDomain } from '../utils/domain.js';
import { syncCloseBooking } from './closeBookingSync.js';
import {
    ESSENCE_RETENTION_AGENCY_ID,
    ESSENCE_RETENTION_CLIENT_SLUG
} from './resendScope.js';

const CALENDLY_API_BASE = 'https://api.calendly.com';
// Safety cap: a booking never marks more leads than this as booked by domain.
const DOMAIN_MATCH_MAX_CONTACTS = 50;

function normalizeEmail(email) {
    if (!email || typeof email !== 'string') return null;
    const normalized = email.trim().toLowerCase();
    return normalized || null;
}

function extractUuidFromUri(uri) {
    if (!uri || typeof uri !== 'string') return null;
    const parts = uri.replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || null;
}

function parseScheduledEventStartTime(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function parseSignatureHeader(header) {
    if (!header || typeof header !== 'string') {
        return { timestamp: null, signature: null };
    }

    let timestamp = null;
    let signature = null;
    for (const part of header.split(',')) {
        const [key, value] = part.trim().split('=');
        if (key === 't') timestamp = value || null;
        if (key === 'v1') signature = value || null;
    }
    return { timestamp, signature };
}

/**
 * Verify Calendly-Webhook-Signature header (HMAC-SHA256 of `${timestamp}.${rawBody}`).
 */
export function verifyCalendlySignature(rawBody, signatureHeader, secret) {
    if (!secret) {
        return { valid: true, skipped: true };
    }

    const { timestamp, signature } = parseSignatureHeader(signatureHeader);
    if (!timestamp || !signature) {
        return { valid: false, reason: 'missing_signature_parts' };
    }

    const payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''));
    const expected = crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}.`)
        .update(payload)
        .digest('hex');

    const expectedBuf = Buffer.from(expected, 'hex');
    const actualBuf = Buffer.from(signature, 'hex');
    if (expectedBuf.length !== actualBuf.length) {
        return { valid: false, reason: 'length_mismatch' };
    }

    const valid = crypto.timingSafeEqual(expectedBuf, actualBuf);
    return { valid, reason: valid ? null : 'signature_mismatch' };
}

function parseWebhookPayload(body) {
    const eventType = typeof body?.event === 'string' ? body.event : '';
    const payload = (typeof body?.payload === 'object' && body.payload) ? body.payload : body || {};

    const invitee = (typeof payload.invitee === 'object' && payload.invitee) ? payload.invitee : payload;
    const scheduledEventUri = [
        payload.scheduled_event?.uri,
        payload.event,
        invitee.event,
        payload.scheduled_event
    ].find(v => typeof v === 'string' && v.includes('/scheduled_events/')) || null;

    const inviteeUri = [
        invitee.uri,
        payload.uri
    ].find(v => typeof v === 'string' && v.includes('/invitees/')) || null;

    const email = normalizeEmail([
        invitee.email,
        payload.email,
        body?.email
    ].find(v => typeof v === 'string' && v.includes('@')));

    const inviteeName = invitee.name
        || `${invitee.first_name || ''} ${invitee.last_name || ''}`.trim()
        || payload.name
        || null;

    const scheduledEventStartTime = parseScheduledEventStartTime(
        payload.scheduled_event?.start_time
    );

    return {
        eventType,
        payload,
        invitee,
        scheduledEventUri,
        inviteeUri,
        email,
        inviteeName,
        scheduledEventStartTime,
        calendlyEventUuid: extractUuidFromUri(inviteeUri || scheduledEventUri)
    };
}

async function calendlyApiGet(path, pat) {
    if (!pat) return null;
    const url = path.startsWith('http') ? path : `${CALENDLY_API_BASE}${path}`;
    const response = await axios.get(url, {
        headers: {
            Authorization: `Bearer ${pat}`,
            'Content-Type': 'application/json'
        },
        timeout: 15000
    });
    return response.data?.resource || response.data || null;
}

async function fetchCalendlyEventDetails(scheduledEventUri, pat) {
    if (!scheduledEventUri || !pat) {
        return { scheduledEvent: null, invitees: [] };
    }

    const eventUuid = extractUuidFromUri(scheduledEventUri);
    if (!eventUuid) {
        return { scheduledEvent: null, invitees: [] };
    }

    const [scheduledEvent, inviteesResponse] = await Promise.all([
        calendlyApiGet(`/scheduled_events/${eventUuid}`, pat),
        calendlyApiGet(`/scheduled_events/${eventUuid}/invitees`, pat)
    ]);

    const invitees = Array.isArray(inviteesResponse?.collection)
        ? inviteesResponse.collection
        : (Array.isArray(inviteesResponse) ? inviteesResponse : []);

    return { scheduledEvent, invitees };
}

async function findContactByEmail(email, { agencyId = null, clientId = null } = {}) {
    if (!email) return null;

    const params = [email];
    let whereClause = 'LOWER(c.email) = $1';

    if (agencyId) {
        params.push(agencyId);
        whereClause += ` AND c.agency_id = $${params.length}`;
    }
    if (clientId) {
        params.push(clientId);
        whereClause += ` AND c.client_id = $${params.length}`;
    }

    const result = await pool.query(
        `SELECT c.id, c.agency_id, c.client_id, c.full_name, c.email,
                co.domain_normalized AS domain,
                ci.uses_klaviyo
         FROM contacts c
         LEFT JOIN companies co ON co.id = c.company_id
         LEFT JOIN contact_insights ci ON ci.contact_id = c.id
         WHERE ${whereClause}
         ORDER BY c.last_contacted_at DESC NULLS LAST, c.updated_at DESC
         LIMIT 1`,
        params
    );

    return result.rows[0] || null;
}

/**
 * Leads of one client whose email is at the booker's company domain, most
 * recently contacted first. Free-mail domains never match. With
 * `interestedOnly`, only leads who replied with interest. The LIKE is there for
 * the trigram index; without it this scans every contact of the client.
 */
async function findContactsByEmailDomain(email, { clientId, interestedOnly = false }) {
    const domain = companyEmailDomain(email);
    if (!domain || !clientId) return [];
    const result = await pool.query(
        `SELECT c.id, c.agency_id, c.client_id, c.full_name, c.email,
                co.domain_normalized AS domain,
                ci.uses_klaviyo
         FROM contacts c
         LEFT JOIN companies co ON co.id = c.company_id
         LEFT JOIN contact_insights ci ON ci.contact_id = c.id
         WHERE c.client_id = $1
           AND LOWER(c.email) LIKE '%@' || $2
           AND LOWER(SPLIT_PART(c.email, '@', 2)) = $2
           ${interestedOnly ? `AND EXISTS (
               SELECT 1 FROM contact_instantly_events e
               WHERE e.contact_id = c.id AND e.event_type = 'lead_interested'
           )` : ''}
         ORDER BY c.last_contacted_at DESC NULLS LAST, c.updated_at DESC
         LIMIT $3`,
        [clientId, domain, DOMAIN_MATCH_MAX_CONTACTS]
    );
    return result.rows;
}

/**
 * Leads whose thread we forwarded to this person after the lead referred us to
 * them. The thread, and its warm follow-ups, stay on the lead's contact, so the
 * colleague's booking has to land there to stop them.
 */
async function findContactsForwardedTo(email, { agencyId, clientId = null }) {
    const params = [agencyId, email];
    let clientClause = '';
    if (clientId) {
        params.push(clientId);
        clientClause = `AND e.client_id = $${params.length}`;
    }
    params.push(DOMAIN_MATCH_MAX_CONTACTS);
    const result = await pool.query(
        `SELECT c.id, c.agency_id, c.client_id, c.full_name, c.email,
                co.domain_normalized AS domain,
                ci.uses_klaviyo
         FROM (
             SELECT e.contact_id, MAX(e.event_timestamp) AS forwarded_at
             FROM contact_instantly_events e
             WHERE e.agency_id = $1
               ${clientClause}
               AND e.event_type = 'interested_reply_sent'
               AND e.contact_id IS NOT NULL
               AND e.payload->>'send_mode' = 'forward'
               AND e.payload->'forward_to' ? $2
             GROUP BY e.contact_id
         ) fwd
         JOIN contacts c ON c.id = fwd.contact_id
         LEFT JOIN companies co ON co.id = c.company_id
         LEFT JOIN contact_insights ci ON ci.contact_id = c.id
         ORDER BY fwd.forwarded_at DESC
         LIMIT $${params.length}`,
        params
    );
    return result.rows;
}

/**
 * Contacts a booking belongs to: the lead with the booker's email, else any
 * lead who referred us to the booker (we forwarded their thread to them), else
 * (for clients in features.calendlyDomainMatch.ids) every lead at the booker's
 * company domain.
 *
 * Clients in calendlyDomainMatch.interestedIds instead get the interested leads
 * at that domain, on top of an exact or forward match, so a colleague's booking
 * always stops follow-ups to the person who replied. `contacts[0]` is the lead
 * the booking itself is stored on.
 */
async function resolveBookingContacts(email, scope = {}) {
    const contact = await findContactByEmail(email, scope);
    let contacts = contact ? [contact] : [];
    let matchedBy = contact ? 'email' : null;
    if (!contact && email && scope.agencyId) {
        contacts = await findContactsForwardedTo(email, scope);
        if (contacts.length) matchedBy = 'forward';
    }
    if (!email || !scope.agencyId || !scope.clientId || !companyEmailDomain(email)) {
        return { contacts, matchedBy };
    }

    const mode = calendlyDomainMatchMode(await getAgencySettings(scope.agencyId), scope.clientId);
    if (!mode || (mode === 'all' && matchedBy)) return { contacts, matchedBy };
    const matchedIds = new Set(contacts.map((c) => c.id));
    const colleagues = (await findContactsByEmailDomain(email, {
        clientId: scope.clientId,
        interestedOnly: mode === 'interested'
    })).filter((c) => !matchedIds.has(c.id));
    if (!matchedBy) return { contacts: colleagues, matchedBy: colleagues.length ? 'domain' : null };
    return {
        contacts: [...contacts, ...colleagues.map((c) => ({ ...c, matchedBy: 'domain' }))],
        matchedBy
    };
}

async function findEssenceRetentionContactByEmail(email) {
    if (!email) return null;
    const result = await pool.query(
        `SELECT c.id, c.agency_id, c.client_id, c.full_name, c.email,
                co.domain_normalized AS domain,
                ci.uses_klaviyo,
                cl.slug AS client_slug
         FROM contacts c
         JOIN clients cl ON cl.id = c.client_id AND cl.agency_id = c.agency_id
         LEFT JOIN companies co ON co.id = c.company_id
         LEFT JOIN contact_insights ci ON ci.contact_id = c.id
         WHERE LOWER(c.email) = $1
           AND c.agency_id = $2
           AND cl.slug = $3
         ORDER BY c.last_contacted_at DESC NULLS LAST, c.updated_at DESC
         LIMIT 1`,
        [email, ESSENCE_RETENTION_AGENCY_ID, ESSENCE_RETENTION_CLIENT_SLUG]
    );
    return result.rows[0] || null;
}

async function findResearchIndustryForContact(contactId) {
    if (!contactId) return null;
    const result = await pool.query(
        `SELECT research_brief->>'industry' AS industry
         FROM interested_autoresponder_drafts
         WHERE contact_id = $1
           AND research_brief IS NOT NULL
         ORDER BY COALESCE(research_completed_at, updated_at, created_at) DESC
         LIMIT 1`,
        [contactId]
    );
    return resolveCaseStudyIndustry(result.rows[0]?.industry);
}

/**
 * Same-domain matches put one booking on several leads, so their fingerprint
 * also carries the lead (`contactId`); exact-email matches keep the original
 * fingerprint so they still dedupe with recordLinkedBookingTimeline.
 */
function buildTimelineFingerprint({ inviteeUri, email, startTime, timelineEventType, contactId = null }) {
    const inviteeUuid = extractUuidFromUri(inviteeUri);
    let fingerprintBase = `calendly|${inviteeUuid || email}|${startTime || ''}|${timelineEventType}`;
    if (contactId != null) fingerprintBase += `|contact:${contactId}`;
    return crypto.createHash('sha256').update(fingerprintBase).digest('hex');
}

function buildTimelineMessage({ inviteeName, eventName, timelineEventType, sameDomainEmail = null, relation = 'same organization' }) {
    if (sameDomainEmail) {
        const who = inviteeName ? `${inviteeName} (${sameDomainEmail})` : sameDomainEmail;
        return timelineEventType === 'meeting_canceled'
            ? `${who}, ${relation}, canceled: ${eventName || 'meeting'}`
            : `${who}, ${relation}, booked: ${eventName || 'meeting'}`;
    }
    if (timelineEventType === 'meeting_canceled') {
        return inviteeName
            ? `${inviteeName} canceled: ${eventName || 'meeting'}`
            : (eventName ? `Meeting canceled: ${eventName}` : 'Meeting canceled');
    }
    return inviteeName
        ? `${inviteeName} booked: ${eventName || 'meeting'}`
        : (eventName || 'Meeting booked');
}

/**
 * Attribute a Calendly booking to the Instantly campaign that produced it.
 * Prefer the contact's most recent non-Calendly event at or before `at`,
 * then fall back to the most recently active campaign membership.
 */
export const LATEST_CAMPAIGN_FOR_CONTACT_SQL = `
    (
        SELECT cie.campaign_id, cie.instantly_campaign_id, 1 AS rank
        FROM contact_instantly_events cie
        WHERE cie.contact_id = $1
          AND cie.campaign_id IS NOT NULL
          AND cie.source <> 'calendly'
          AND ($2::timestamptz IS NULL OR cie.event_timestamp <= $2)
        ORDER BY cie.event_timestamp DESC, cie.id DESC
        LIMIT 1
    )
    UNION ALL
    (
        SELECT cic.campaign_id, ic.instantly_campaign_id, 2 AS rank
        FROM contact_instantly_campaigns cic
        JOIN instantly_campaigns ic ON ic.id = cic.campaign_id
        WHERE cic.contact_id = $1
        ORDER BY cic.active DESC,
            COALESCE(
                cic.timestamp_last_reply,
                cic.timestamp_last_interest_change,
                cic.timestamp_last_contact,
                cic.added_at
            ) DESC NULLS LAST,
            cic.added_at DESC NULLS LAST
        LIMIT 1
    )
    ORDER BY rank
    LIMIT 1
`;

export async function resolveLatestCampaignForContact(contactId, { at = null, db = pool } = {}) {
    if (!contactId) return null;
    const result = await db.query(LATEST_CAMPAIGN_FOR_CONTACT_SQL, [contactId, at]);
    const row = result.rows[0];
    if (!row?.campaign_id) return null;
    return {
        campaign_id: row.campaign_id,
        instantly_campaign_id: row.instantly_campaign_id || null
    };
}

async function insertTimelineEvent({
    agencyId,
    clientId,
    contactId,
    campaignId,
    instantlyCampaignId,
    timelineEventType,
    email,
    messageText,
    eventTimestamp,
    fingerprint,
    storedPayload
}) {
    await pool.query(
        `INSERT INTO contact_instantly_events (
            agency_id, client_id, contact_id, campaign_id, instantly_campaign_id,
            event_type, lead_email,
            message_text, event_timestamp, fingerprint, source, payload
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'calendly', $11::jsonb)
        ON CONFLICT (source, fingerprint) DO NOTHING`,
        [
            agencyId,
            clientId,
            contactId,
            campaignId,
            instantlyCampaignId,
            timelineEventType,
            email,
            messageText,
            eventTimestamp,
            fingerprint,
            JSON.stringify(storedPayload)
        ]
    );
}

async function persistCalendlyEvent({
    eventType,
    calendlyEventUuid,
    webhookDeliveryId,
    scheduledEventUri,
    inviteeUri,
    email,
    inviteeName,
    startTime,
    payload
}) {
    const result = await pool.query(
        `INSERT INTO calendly_events (
            event_type, calendly_event_uuid, webhook_delivery_id,
            calendly_event_uri, invitee_uri, invitee_email, invitee_name,
            start_time, payload
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::jsonb)
        ON CONFLICT DO NOTHING
        RETURNING id`,
        [
            eventType,
            calendlyEventUuid,
            webhookDeliveryId,
            scheduledEventUri,
            inviteeUri,
            email,
            inviteeName,
            startTime,
            JSON.stringify(payload)
        ]
    );

    if (result.rows.length > 0) {
        return { inserted: true, id: result.rows[0].id };
    }

    // Duplicate — look up existing row for idempotency reporting
    const existing = await pool.query(
        `SELECT id FROM calendly_events
         WHERE ($1::text IS NOT NULL AND webhook_delivery_id = $1)
            OR ($2::text IS NOT NULL AND event_type = $2 AND invitee_uri = $3)
         LIMIT 1`,
        [webhookDeliveryId, eventType, inviteeUri]
    );

    return { inserted: false, id: existing.rows[0]?.id || null, duplicate: true };
}

async function upsertCalendlyBooking({
    scheduledEventUri,
    inviteeUri,
    eventName,
    startTime,
    endTime,
    inviteeName,
    email,
    timezone,
    status,
    location,
    questionsAndAnswers,
    rawScheduledEvent,
    rawInvitee,
    contact
}) {
    const result = await pool.query(
        `INSERT INTO calendly_bookings (
            scheduled_event_uri, invitee_uri, event_name,
            start_time, end_time, invitee_name, invitee_email,
            timezone, status, location, questions_and_answers,
            raw_scheduled_event, raw_invitee,
            contact_id, agency_id, client_id, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15, $16, NOW())
        ON CONFLICT (scheduled_event_uri) DO UPDATE SET
            invitee_uri = EXCLUDED.invitee_uri,
            event_name = COALESCE(EXCLUDED.event_name, calendly_bookings.event_name),
            start_time = COALESCE(EXCLUDED.start_time, calendly_bookings.start_time),
            end_time = COALESCE(EXCLUDED.end_time, calendly_bookings.end_time),
            invitee_name = COALESCE(EXCLUDED.invitee_name, calendly_bookings.invitee_name),
            invitee_email = COALESCE(EXCLUDED.invitee_email, calendly_bookings.invitee_email),
            timezone = COALESCE(EXCLUDED.timezone, calendly_bookings.timezone),
            status = EXCLUDED.status,
            location = COALESCE(EXCLUDED.location, calendly_bookings.location),
            questions_and_answers = CASE
                WHEN EXCLUDED.questions_and_answers = '[]'::jsonb THEN calendly_bookings.questions_and_answers
                ELSE EXCLUDED.questions_and_answers
            END,
            raw_scheduled_event = calendly_bookings.raw_scheduled_event || EXCLUDED.raw_scheduled_event,
            raw_invitee = calendly_bookings.raw_invitee || EXCLUDED.raw_invitee,
            contact_id = COALESCE(EXCLUDED.contact_id, calendly_bookings.contact_id),
            agency_id = COALESCE(EXCLUDED.agency_id, calendly_bookings.agency_id),
            client_id = COALESCE(EXCLUDED.client_id, calendly_bookings.client_id),
            updated_at = NOW()
        RETURNING id, status, contact_id`,
        [
            scheduledEventUri,
            inviteeUri,
            eventName,
            startTime,
            endTime,
            inviteeName,
            email,
            timezone,
            status,
            location,
            JSON.stringify(questionsAndAnswers || []),
            JSON.stringify(rawScheduledEvent || {}),
            JSON.stringify(rawInvitee || {}),
            contact?.id || null,
            contact?.agency_id || null,
            contact?.client_id || null
        ]
    );

    return result.rows[0] || null;
}

/**
 * The invitee a no-show event refers to. Calendly sends either the invitee
 * resource itself (uri .../invitees/...) or a no-show resource whose `invitee`
 * is the invitee URI.
 */
export function extractNoShowInviteeUri(body) {
    const payload = (typeof body?.payload === 'object' && body.payload) ? body.payload : {};
    return [
        payload.uri,
        typeof payload.invitee === 'string' ? payload.invitee : payload.invitee?.uri,
        payload.no_show?.invitee
    ].find((v) => typeof v === 'string' && v.includes('/invitees/')) || null;
}

function resolveEventTimestamp(value) {
    if (!value) return new Date();
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function resolveTimelineEventTimestamp({ eventType, invitee, payload, body, enrichedInvitee = null }) {
    const source = enrichedInvitee || invitee;

    if (eventType === 'invitee.canceled') {
        return resolveEventTimestamp(
            source?.updated_at
            || invitee?.updated_at
            || payload?.updated_at
            || body?.created_at
        );
    }

    return resolveEventTimestamp(
        source?.created_at
        || invitee?.created_at
        || payload?.created_at
        || body?.created_at
    );
}

function extractLocation(scheduledEvent) {
    if (!scheduledEvent?.location) return null;
    if (typeof scheduledEvent.location === 'string') return scheduledEvent.location;
    if (typeof scheduledEvent.location?.join_url === 'string') return scheduledEvent.location.join_url;
    if (typeof scheduledEvent.location?.location === 'string') return scheduledEvent.location.location;
    return JSON.stringify(scheduledEvent.location);
}

/**
 * Process a Calendly webhook: persist event, upsert booking, match contact, add timeline entry.
 */
export async function processCalendlyWebhook({
    body,
    deliveryId = null,
    pat = process.env.CALENDLY_PAT || '',
    scope = {}
}) {
    const startMs = Date.now();
    const parsed = parseWebhookPayload(body);
    const {
        eventType,
        payload,
        invitee,
        scheduledEventUri,
        inviteeUri,
        email,
        inviteeName,
        scheduledEventStartTime,
        calendlyEventUuid
    } = parsed;

    const logBase = {
        event: eventType,
        email: email || null,
        scheduled_event_uri: scheduledEventUri || null
    };

    if (!eventType) {
        return { ...logBase, success: false, skipped: true, reason: 'missing_event_type', duration_ms: Date.now() - startMs };
    }

    // No-shows only update the Metrics sales log; the booking flow below would
    // otherwise record them as a new "meeting booked".
    if (eventType === 'invitee_no_show.created' || eventType === 'invitee_no_show.deleted') {
        const noShowInviteeUri = extractNoShowInviteeUri(body);
        if (!noShowInviteeUri) {
            return { ...logBase, success: false, skipped: true, reason: 'missing_invitee_uri', duration_ms: Date.now() - startMs };
        }
        const result = await applyCalendlyNoShow({
            inviteeUri: noShowInviteeUri,
            noShow: eventType === 'invitee_no_show.created'
        });
        return { ...logBase, success: true, invitee_uri: noShowInviteeUri, ...result, duration_ms: Date.now() - startMs };
    }

    if (!['invitee.created', 'invitee.canceled'].includes(eventType)) {
        return { ...logBase, success: true, skipped: true, reason: 'unsupported_event_type', duration_ms: Date.now() - startMs };
    }

    const webhookDeliveryId = deliveryId
        || (typeof body?.webhook_delivery_id === 'string' ? body.webhook_delivery_id : null)
        || null;

    const eventRecord = await persistCalendlyEvent({
        eventType,
        calendlyEventUuid,
        webhookDeliveryId,
        scheduledEventUri,
        inviteeUri,
        email,
        inviteeName,
        startTime: scheduledEventStartTime,
        payload: body
    });

    if (eventRecord.duplicate) {
        return {
            ...logBase,
            success: true,
            duplicate: true,
            duration_ms: Date.now() - startMs
        };
    }

    let scheduledEvent = payload.scheduled_event || null;
    let enrichedInvitee = null;
    let questionsAndAnswers = invitee.questions_and_answers || payload.questions_and_answers || [];

    if (eventType === 'invitee.created' && scheduledEventUri && pat) {
        try {
            const details = await fetchCalendlyEventDetails(scheduledEventUri, pat);
            scheduledEvent = details.scheduledEvent || scheduledEvent;

            enrichedInvitee = details.invitees.find(i => normalizeEmail(i.email) === email)
                || details.invitees[0]
                || null;
            if (enrichedInvitee?.questions_and_answers?.length) {
                questionsAndAnswers = enrichedInvitee.questions_and_answers;
            }
        } catch (error) {
            console.warn('[calendly-webhook] failed to fetch event details:', error?.message || error);
        }
    }

    const enrichedStartTime = parseScheduledEventStartTime(scheduledEvent?.start_time);
    if (eventRecord.id && !scheduledEventStartTime && enrichedStartTime) {
        await pool.query(
            `UPDATE calendly_events
             SET start_time = $1::timestamptz
             WHERE id = $2 AND start_time IS NULL`,
            [enrichedStartTime, eventRecord.id]
        );
    }

    const eventName = scheduledEvent?.name || payload.event_type?.name || null;
    const startTime = scheduledEvent?.start_time || invitee.created_at || payload.start_time || null;
    const endTime = scheduledEvent?.end_time || payload.end_time || null;
    const timezone = invitee.timezone || payload.timezone || scheduledEvent?.timezone || null;
    const location = extractLocation(scheduledEvent) || payload.location || null;

    const bookingStatus = eventType === 'invitee.canceled' ? 'canceled' : 'active';
    const timelineEventType = eventType === 'invitee.canceled' ? 'meeting_canceled' : 'lead_meeting_booked';

    const { contacts: matchedContacts, matchedBy } = await resolveBookingContacts(email, scope);
    const contact = matchedContacts[0] || null;
    let timelineAdded = false;
    let campaign = null;

    const eventTimestamp = resolveTimelineEventTimestamp({
        eventType,
        invitee,
        payload,
        body,
        enrichedInvitee
    });
    for (const matched of matchedContacts) {
        const leadMatchedBy = matched.matchedBy || matchedBy;
        // Booked by someone other than this lead: a colleague at their domain, or
        // the person they referred us to. One booking can then sit on several leads.
        const sameDomain = leadMatchedBy !== 'email';
        const matchedCampaign = await resolveLatestCampaignForContact(matched.id, { at: eventTimestamp });
        if (matched === contact) campaign = matchedCampaign;
        const fingerprint = buildTimelineFingerprint({
            inviteeUri,
            email,
            startTime,
            timelineEventType,
            contactId: sameDomain ? matched.id : null
        });
        const messageText = buildTimelineMessage({
            inviteeName,
            eventName,
            timelineEventType,
            sameDomainEmail: sameDomain ? email : null,
            relation: leadMatchedBy === 'forward' ? 'whom they referred us to' : 'same organization'
        });
        const storedPayload = {
            calendly_event: eventType,
            matched_by: leadMatchedBy,
            booked_by_email: email,
            invitee_uri: inviteeUri,
            scheduled_event_uri: scheduledEventUri,
            meeting_name: eventName,
            start_time: startTime,
            end_time: endTime,
            timezone,
            location,
            cancel_url: payload.cancel_url || null,
            reschedule_url: payload.reschedule_url || null,
            questions_and_answers: questionsAndAnswers,
            contact_id: matched.id,
            campaign_id: matchedCampaign?.campaign_id || null,
            raw: body
        };

        await insertTimelineEvent({
            agencyId: matched.agency_id,
            clientId: matched.client_id,
            contactId: matched.id,
            campaignId: matchedCampaign?.campaign_id || null,
            instantlyCampaignId: matchedCampaign?.instantly_campaign_id || null,
            timelineEventType,
            email,
            messageText,
            eventTimestamp,
            fingerprint,
            storedPayload
        });
        timelineAdded = true;
    }

    if (scheduledEventUri) {
        await upsertCalendlyBooking({
            scheduledEventUri,
            inviteeUri,
            eventName,
            startTime,
            endTime,
            inviteeName,
            email,
            timezone,
            status: bookingStatus,
            location,
            questionsAndAnswers,
            rawScheduledEvent: scheduledEvent || {},
            rawInvitee: invitee || {},
            contact
        });
    }

    let resendNotify = null;
    if (eventType === 'invitee.created') {
        try {
            const resendContact = await findEssenceRetentionContactByEmail(email);
            if (!resendContact) {
                resendNotify = { skipped: true, reason: 'not_essence_retention_client' };
            } else {
                const industry = await findResearchIndustryForContact(resendContact.id);
                resendNotify = await notifyEssenceAiDemoBooked({
                    eventType,
                    eventName,
                    email,
                    inviteeName,
                    invitee,
                    enrichedInvitee,
                    payload,
                    scheduledEvent,
                    questionsAndAnswers,
                    location,
                    startTime,
                    contact: resendContact,
                    agencyId: resendContact.agency_id,
                    clientSlug: resendContact.client_slug,
                    industry
                });
            }
        } catch (error) {
            console.warn('[calendly-webhook] resend discovery notify failed:', error?.message || error);
            resendNotify = { skipped: false, success: false, error: error?.message || String(error) };
        }
    }

    // Last, so a slow Close never delays the booking itself. Never throws.
    let close = null;
    if (eventType === 'invitee.created' && scope.agencyId && scope.clientId) {
        close = await syncCloseBooking({
            agencyId: scope.agencyId,
            clientId: scope.clientId,
            contact,
            booking: {
                email,
                name: inviteeName,
                eventName,
                startTime: scheduledEvent?.start_time || null,
                timezone,
                location,
                answers: questionsAndAnswers
            }
        });
    }

    const result = {
        ...logBase,
        success: true,
        contact_id: contact?.id || null,
        matched_by: matchedBy,
        matched_contact_ids: matchedContacts.map((c) => c.id),
        campaign_id: campaign?.campaign_id || null,
        timeline_added: timelineAdded,
        booking_status: bookingStatus,
        resend: resendNotify,
        close,
        duration_ms: Date.now() - startMs
    };

    console.log(JSON.stringify(result));
    return result;
}

/**
 * Adds the "Meeting Booked" timeline event for a stored Calendly booking that
 * was linked to a lead by hand (e.g. the lead booked with a personal email).
 * Same fingerprint as the webhook, so it never duplicates one already there.
 */
export async function recordLinkedBookingTimeline({ booking, contact }) {
    const rawInvitee = booking.raw_invitee || {};
    const eventTimestamp = resolveEventTimestamp(rawInvitee.created_at || booking.created_at);
    const startTime = booking.raw_scheduled_event?.start_time
        || (booking.start_time ? new Date(booking.start_time).toISOString() : null);
    const email = normalizeEmail(booking.invitee_email);
    const campaign = await resolveLatestCampaignForContact(contact.id, { at: eventTimestamp });
    await insertTimelineEvent({
        agencyId: contact.agency_id,
        clientId: contact.client_id,
        contactId: contact.id,
        campaignId: campaign?.campaign_id || null,
        instantlyCampaignId: campaign?.instantly_campaign_id || null,
        timelineEventType: 'lead_meeting_booked',
        email,
        messageText: buildTimelineMessage({
            inviteeName: booking.invitee_name,
            eventName: booking.event_name,
            timelineEventType: 'lead_meeting_booked'
        }),
        eventTimestamp,
        fingerprint: buildTimelineFingerprint({
            inviteeUri: booking.invitee_uri,
            email,
            startTime,
            timelineEventType: 'lead_meeting_booked'
        }),
        storedPayload: {
            calendly_event: 'invitee.created',
            linked_manually: true,
            invitee_uri: booking.invitee_uri,
            scheduled_event_uri: booking.scheduled_event_uri,
            meeting_name: booking.event_name,
            start_time: startTime,
            end_time: booking.end_time,
            timezone: booking.timezone,
            location: booking.location,
            contact_id: contact.id,
            campaign_id: campaign?.campaign_id || null
        }
    });
}

/**
 * Webhook handler for a known client — scopes contact lookup to agency + client.
 */
export async function processCalendlyWebhookForClient({ body, agencyId, clientId, deliveryId = null }) {
    const sqlClientId = await getOrCreateClient(agencyId, clientId);

    return processCalendlyWebhook({
        body,
        deliveryId,
        scope: {
            agencyId,
            clientId: sqlClientId
        }
    });
}

export {
    buildTimelineFingerprint,
    buildTimelineMessage,
    resolveBookingContacts,
    normalizeEmail,
    parseScheduledEventStartTime,
    parseWebhookPayload,
    resolveTimelineEventTimestamp,
    verifyCalendlySignature as verifySignature
};
