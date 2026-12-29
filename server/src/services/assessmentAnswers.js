/**
 * Klaviyo assessment answers: one assessment_sessions row per quiz session,
 * updated as the visitor goes through it. The payload is answersPayload() in
 * the website repo (assets/js/klaviyo-assessment/leads-api.mjs).
 *
 * The endpoint is public, so nothing here is trusted: sizes are capped, text
 * is stripped of markup (the lead timeline renders it as HTML), and the reply
 * never says whether a lead was found.
 */
import { pool } from '../config/db.js';
import { readLeadCode } from './assessmentLinks.js';
import { calendlyHttpError } from './calendlyAvailability.js';

export const ANSWER_EVENTS = ['started', 'answered', 'completed', 'email_added', 'booking_started', 'booking_failed', 'booked'];

const SESSION_ID_RE = /^[\w-]{8,64}$/;
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
const MAX_PAYLOAD_BYTES = 32 * 1024;

function cleanText(value, max) {
    if (typeof value !== 'string') return null;
    // eslint-disable-next-line no-control-regex
    return value.replace(/[<>]/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) || null;
}

/** Same shape, with every string and key cleaned. Postgres JSONB refuses NUL. */
function cleanJson(value, depth = 0) {
    if (typeof value === 'string') return cleanText(value, 2000) ?? '';
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (!value || typeof value !== 'object' || depth > 6) return null;
    if (Array.isArray(value)) return value.map((item) => cleanJson(item, depth + 1));
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [cleanText(key, 100) ?? '', cleanJson(item, depth + 1)])
    );
}

function plainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? cleanJson(value) : null;
}

function summaryText(snapshot) {
    const lines = (Array.isArray(snapshot?.summary) ? snapshot.summary : [])
        .filter((item) => item?.question && item?.answer)
        .map((item) => `${item.question}: ${item.answer}`);
    return lines.length ? lines.join('\n') : null;
}

/** Checked and cleaned payload. Throws a 400 or 413. */
export function parseAnswersPayload(body, { now = new Date() } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw calendlyHttpError(400, 'Invalid payload.');
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_PAYLOAD_BYTES) throw calendlyHttpError(413, 'Payload too large.');
    if (typeof body.sessionId !== 'string' || !SESSION_ID_RE.test(body.sessionId)) throw calendlyHttpError(400, 'Invalid sessionId.');
    if (!ANSWER_EVENTS.includes(body.event)) throw calendlyHttpError(400, 'Unknown event.');

    const at = new Date(typeof body.at === 'string' ? body.at : NaN);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const snapshot = plainObject(body.snapshot);
    return {
        sessionId: body.sessionId,
        event: body.event,
        // A clock running ahead must not block the events that follow.
        at: Number.isNaN(at.getTime()) || at > now ? now : at,
        lead: typeof body.lead === 'string' ? body.lead : null,
        email: email.length <= 254 && EMAIL_RE.test(email) ? email : null,
        version: cleanText(body.version, 50),
        screen: cleanText(body.screen, 50),
        answers: plainObject(body.answers) || {},
        snapshot,
        summary: summaryText(snapshot),
        // "answered" repeats what is already in answers.
        details: body.event === 'answered' ? {} : { [body.event]: plainObject(body.details) || {} },
        test: body.test === true
    };
}

/** The lead behind a session: their link first, else a lead with that exact email. */
async function findSessionContact(payload, clientId, { db, secret }) {
    const linkedId = readLeadCode(payload.lead, secret);
    if (linkedId) {
        const { rows } = await db.query('SELECT id FROM contacts WHERE id = $1 AND client_id = $2', [linkedId, clientId]);
        if (rows[0]) return { contactId: rows[0].id, matchedBy: 'link' };
    }
    if (payload.email) {
        const { rows } = await db.query(
            `SELECT id FROM contacts
             WHERE client_id = $1 AND email IS NOT NULL AND LOWER(email) = $2
             ORDER BY last_contacted_at DESC NULLS LAST, id DESC
             LIMIT 1`,
            [clientId, payload.email]
        );
        if (rows[0]) return { contactId: rows[0].id, matchedBy: 'email' };
    }
    return { contactId: null, matchedBy: null };
}

/**
 * Save one event. Each payload carries all the answers so far, so the newest
 * one wins; a late arrival only fills in the timestamps. The contact also
 * follows the newest payload: "Not you?" on a forwarded link drops the lead.
 */
export async function recordAssessmentAnswers(body, { agencyId, clientId, db = pool, secret } = {}) {
    const payload = parseAnswersPayload(body);
    const { contactId, matchedBy } = await findSessionContact(payload, clientId, { db, secret });
    const newest = (column) => `${column} = CASE WHEN EXCLUDED.last_event_at >= s.last_event_at THEN EXCLUDED.${column} ELSE s.${column} END`;
    await db.query(
        `INSERT INTO assessment_sessions AS s (
            agency_id, client_id, session_id, contact_id, matched_by, email, is_test,
            version, screen, last_event, last_event_at, answers, snapshot, summary, details,
            completed_at, booking_started_at, booked_at
        )
        VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text, $11, $12::jsonb, $13::jsonb, $14, $15::jsonb,
            CASE WHEN $10::text = 'completed' THEN NOW() END,
            CASE WHEN $10::text = 'booking_started' THEN NOW() END,
            CASE WHEN $10::text = 'booked' THEN NOW() END
        )
        ON CONFLICT (client_id, session_id) DO UPDATE SET
            ${['contact_id', 'matched_by', 'email', 'version', 'screen', 'last_event', 'answers', 'snapshot', 'summary'].map(newest).join(',\n            ')},
            last_event_at = GREATEST(s.last_event_at, EXCLUDED.last_event_at),
            is_test = s.is_test OR EXCLUDED.is_test,
            details = s.details || EXCLUDED.details,
            completed_at = COALESCE(s.completed_at, EXCLUDED.completed_at),
            booking_started_at = COALESCE(s.booking_started_at, EXCLUDED.booking_started_at),
            booked_at = COALESCE(s.booked_at, EXCLUDED.booked_at),
            updated_at = NOW()`,
        [
            agencyId, clientId, payload.sessionId, contactId, matchedBy, payload.email, payload.test,
            payload.version, payload.screen, payload.event, payload.at.toISOString(),
            JSON.stringify(payload.answers), payload.snapshot && JSON.stringify(payload.snapshot),
            payload.summary, JSON.stringify(payload.details)
        ]
    );
}

/**
 * Quiz rows for the lead timeline, as a SELECT matching the columns of
 * GET /leads/:contactId/events. "Booked" is left to the Calendly row.
 * $1 = contact id, $2 = agency id.
 */
export const ASSESSMENT_TIMELINE_SQL = `
    SELECT
        CONCAT('assessment:', s.id, ':', step.name) AS id,
        CONCAT('klaviyo_assessment_', step.name) AS event_type,
        NULL::text AS reply_category,
        NULL::text AS instantly_campaign_id,
        NULL::text AS campaign_name,
        NULL::text AS instantly_lead_id,
        c.email AS lead_email,
        NULL::text AS email_account,
        NULL::text AS unibox_url,
        NULL::integer AS step,
        NULL::integer AS variant,
        CASE WHEN step.name = 'completed' OR s.completed_at IS NULL THEN s.summary END AS message_text,
        NULL::text AS reply_text_snippet,
        step.at AS event_timestamp,
        'shields' AS source,
        jsonb_build_object('session_id', s.session_id, 'matched_by', s.matched_by) AS payload,
        step.at AS created_at
    FROM assessment_sessions s
    JOIN contacts c ON c.id = s.contact_id
    CROSS JOIN LATERAL (VALUES ('started', s.started_at), ('completed', s.completed_at)) AS step(name, at)
    WHERE s.contact_id = $1
    AND c.agency_id = $2
    AND NOT s.is_test
    AND step.at IS NOT NULL`;
