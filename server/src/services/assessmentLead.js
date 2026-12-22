/**
 * Klaviyo assessment leads: look up the lead behind a signed link
 * (assessmentLinks.js) and book as them. Express server only.
 *
 * Links get forwarded, so nothing here returns a lead's email to the browser.
 */
import { pool } from '../config/db.js';
import { readLeadCode } from './assessmentLinks.js';
import { calendlyHttpError } from './calendlyAvailability.js';
import { collectQuestionAnswers } from './calendlyBooking.js';
import { splitPersonName } from './discoveryCallResend.js';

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
