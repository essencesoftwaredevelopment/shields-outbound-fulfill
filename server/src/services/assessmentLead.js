/**
 * Signed lead links for the Klaviyo assessment (essenceretention.com/klaviyo-assessment).
 *
 * A lead code is contacts.id plus an HMAC signature: `1041-55eWphgNnMSb_TyR`.
 * The signature stops anyone reaching other leads by changing the number, and
 * nothing is stored, so there is no column or migration behind it.
 *
 * Links get forwarded, so nothing here returns a lead's email to the browser.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { pool } from '../config/db.js';
import { calendlyHttpError } from './calendlyAvailability.js';
import { collectQuestionAnswers } from './calendlyBooking.js';
import { splitPersonName } from './discoveryCallResend.js';

export const ASSESSMENT_URL = 'https://essenceretention.com/klaviyo-assessment';

const CODE_RE = /^([1-9]\d{0,17})-([\w-]{16})$/;
const ASSESSMENT_LINK_RE = /https?:\/\/(?:www\.)?essenceretention\.com\/klaviyo-assessment(?![\w-])[^\s"'<>()[\]{}]*/gi;

function sign(contactId, secret) {
    return createHmac('sha256', secret)
        .update(`assessment:${contactId}`)
        .digest('base64url')
        .slice(0, 16);
}

/** Code for a contact, or null when no secret is configured. */
export function makeLeadCode(contactId, secret = env.ASSESSMENT_LINK_SECRET) {
    const id = String(contactId ?? '');
    if (!secret || !/^[1-9]\d{0,17}$/.test(id)) return null;
    return `${id}-${sign(id, secret)}`;
}

/** Contact id from a code, or null when the code is malformed or not ours. */
export function readLeadCode(code, secret = env.ASSESSMENT_LINK_SECRET) {
    if (!secret || typeof code !== 'string') return null;
    const match = CODE_RE.exec(code.trim());
    if (!match) return null;
    const expected = Buffer.from(sign(match[1], secret));
    return timingSafeEqual(Buffer.from(match[2]), expected) ? match[1] : null;
}

/** Assessment link for a contact. Without a secret it is the plain page. */
export function buildAssessmentUrl(contactId, secret = env.ASSESSMENT_LINK_SECRET) {
    const code = makeLeadCode(contactId, secret);
    return code ? `${ASSESSMENT_URL}?lead=${code}` : ASSESSMENT_URL;
}

/**
 * Replace every assessment link in a draft with the one from its prompt. The
 * model copies the code by hand, and one wrong character breaks the link.
 */
export function pinAssessmentLinks(text, prompt) {
    const source = text == null ? '' : String(text);
    const trim = (link) => link.replace(/[.,;:!?]+$/, '');
    const signed = (String(prompt || '').match(ASSESSMENT_LINK_RE) || [])
        .map(trim)
        .find((link) => link.includes('?lead='));
    if (!signed) return source;
    return source.replace(ASSESSMENT_LINK_RE, (link) => signed + link.slice(trim(link).length));
}

/** Drop lead codes from assessment links, for an email going to someone other than the lead. */
export function unsignAssessmentLinks(text) {
    return (text == null ? '' : String(text)).replace(/(\/klaviyo-assessment)\?lead=[1-9]\d{0,17}-[\w-]{16}/gi, '$1');
}

/** Lead behind a code, for one client only. Null when the code or lead is unknown. */
export async function findAssessmentLead(code, clientId, { db = pool, secret } = {}) {
    const contactId = readLeadCode(code, secret);
    if (!contactId) return null;
    const { rows: [row] } = await db.query(
        `SELECT c.id, c.full_name, c.email, co.domain_normalized AS domain
         FROM contacts c
         LEFT JOIN companies co ON co.id = c.company_id
         WHERE c.id = $1 AND c.client_id = $2
         LIMIT 1`,
        [contactId, clientId]
    );
    if (!row?.email) return null;
    return {
        id: String(row.id),
        fullName: String(row.full_name || '').trim(),
        email: row.email,
        domain: row.domain || null
    };
}

/** What the page may see. */
export function publicLead(lead) {
    return {
        firstName: splitPersonName({ fullName: lead.fullName }).firstName,
        domain: lead.domain
    };
}

/**
 * Booking body with the lead's own name, email and website filled in. The
 * lead's details win over anything sent; a name is taken from the body only
 * when we don't have one.
 */
export function applyLeadToBookingBody(body = {}, lead) {
    const invitee = body.invitee && typeof body.invitee === 'object' ? body.invitee : {};
    const names = lead.fullName
        ? { name: lead.fullName }
        : {
            name: body.name ?? invitee.name,
            firstName: body.firstName ?? body.first_name ?? invitee.first_name,
            lastName: body.lastName ?? body.last_name ?? invitee.last_name
        };
    const answers = collectQuestionAnswers(
        body.questionsAndAnswers ?? body.questions_and_answers ?? body.answers ?? null
    );
    const isWebsite = (item) => String(item.question || '').trim().toLowerCase() === 'website';
    return {
        ...names,
        email: lead.email,
        startTime: body.startTime ?? body.start_time,
        timezone: body.timezone ?? invitee.timezone,
        eventType: body.eventType ?? body.event_type ?? invitee.event_type,
        location: body.location,
        questionsAndAnswers: lead.domain
            // First, so extra questions the event doesn't have still get a position of their own.
            ? [{ question: 'Website', answer: `https://${lead.domain}` }, ...answers.filter((item) => !isWebsite(item))]
            : answers
    };
}

/** Booking result without the lead's details or the links that show them. */
export function publicBooking(booking) {
    return { status: booking.status, startTime: booking.startTime, eventType: booking.eventType };
}

export function unknownLeadError() {
    return calendlyHttpError(404, 'Lead link not recognized.');
}
