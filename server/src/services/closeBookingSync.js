/**
 * Calendly booking → Close.com: everything the prospect told us, on their lead.
 *
 * Runs on invitee.created. Finds or creates the Close lead (same rules and
 * gating as positive replies, see closeLeadSync.js), puts the booker on it with
 * the phone number from the booking form, and adds a note with the meeting, the
 * form answers and the Klaviyo assessment answers. The lead moves to
 * BOOKED_STATUS, unless it is already a client.
 *
 * A booker who matches no lead of ours still gets a Close lead when they left a
 * phone number; without one it is usually an internal or client meeting.
 * Never throws: Close must not fail the webhook.
 */
import { pool } from '../config/db.js';
import { companyEmailDomain } from '../utils/domain.js';
import { getAgencySettings, closeLeadsEnabled } from './db/agencySettings.js';
import {
    addPhoneToCloseContact,
    createCloseContact,
    createCloseNote,
    findCloseLeadStatusId,
    getCloseLead,
    setCloseLeadStatus
} from './close.js';
import {
    buildCloseLeadPayload,
    closeLeadStatusLabel,
    linkOrCreateCloseLead,
    syncCloseLeadForContact
} from './closeLeadSync.js';

/** Status names in Close. */
const BOOKED_STATUS = 'Intro Call Booked';
const CLIENT_STATUS = 'Client';

const defaultDeps = {
    getAgencySettings,
    syncCloseLeadForContact,
    linkOrCreateCloseLead,
    getCloseLead,
    createCloseContact,
    addPhoneToCloseContact,
    createCloseNote,
    findCloseLeadStatusId,
    setCloseLeadStatus
};

function answerTo(answers, pattern) {
    const item = answers.find((qa) => pattern.test(String(qa?.question || '').trim()));
    return String(item?.answer || '').trim() || null;
}

/** Phone number from the booking form, or null when it can't be one. */
export function bookingPhone(answers = []) {
    const phone = answerTo(answers, /^(phone|mobile)\b/i);
    const digits = String(phone || '').replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15 ? phone : null;
}

function websiteDomain(answers) {
    const site = answerTo(answers, /^website\b/i);
    const host = String(site || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0];
    return host.includes('.') ? host : null;
}

function formatStart(startTime, timezone) {
    const date = new Date(startTime || NaN);
    if (Number.isNaN(date.getTime())) return null;
    const options = {
        weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'short'
    };
    try {
        return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: timezone || 'UTC' }).format(date);
    } catch {
        return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(date);
    }
}

export function buildBookingNote({ booking, quizSummary = null }) {
    const answers = (booking.answers || []).filter((qa) => qa?.question && String(qa.answer || '').trim());
    // Bookings made from the quiz page already carry the quiz answers.
    const hasQuiz = answers.some((qa) => /assessment/i.test(qa.question));
    const start = formatStart(booking.startTime, booking.timezone);
    const booker = [booking.name, booking.email && `<${booking.email}>`].filter(Boolean).join(' ');
    return [
        `Meeting booked: ${booking.eventName || 'Calendly meeting'}`,
        start && `When: ${start}`,
        booker && `Booked by: ${booker}`,
        booking.location && `Where: ${booking.location}`,
        ...answers.map((qa) => {
            const answer = String(qa.answer).trim();
            return answer.includes('\n') ? `\n${qa.question}:\n${answer}` : `${qa.question}: ${answer}`;
        }),
        quizSummary && !hasQuiz && `\nKlaviyo assessment answers:\n${quizSummary}`
    ].filter(Boolean).join('\n');
}

async function loadQuizSummary(db, { clientId, contactId, email }) {
    const { rows } = await db.query(
        `SELECT summary FROM assessment_sessions
         WHERE client_id = $1 AND NOT is_test AND summary IS NOT NULL
           AND (contact_id = $2 OR LOWER(email) = $3)
         ORDER BY last_event_at DESC
         LIMIT 1`,
        [clientId, contactId, email]
    );
    return rows[0]?.summary || null;
}

/**
 * @param {{
 *   agencyId: string,
 *   clientId: number | string,
 *   contact?: { id: number | string } | null,  lead the booking is stored on
 *   booking: { email: string, name?: string | null, eventName?: string | null, startTime?: string | null,
 *              timezone?: string | null, location?: string | null, answers?: Array<{ question: string, answer: string }> },
 *   db?: { query: Function },
 *   logger?: (msg: string) => void,
 *   deps?: Partial<typeof defaultDeps>
 * }} args
 * @returns {Promise<{ status: string, leadId?: string, reason?: string }>}
 */
export async function syncCloseBooking({
    agencyId,
    clientId,
    contact = null,
    booking,
    db = pool,
    logger = (msg) => console.log(msg),
    deps = {}
}) {
    const d = { ...defaultDeps, ...deps };
    const log = (msg) => logger(`[close] booking agency=${agencyId} contact=${contact?.id ?? 'none'} ${msg}`);
    try {
        const settings = await d.getAgencySettings(agencyId);
        if (!closeLeadsEnabled(settings, clientId)) return { status: 'disabled' };
        const email = String(booking?.email || '').trim().toLowerCase();
        if (!email) return { status: 'skipped', reason: 'missing_email' };

        const apiKey = String(settings.close_key).trim();
        const answers = Array.isArray(booking.answers) ? booking.answers : [];
        const phone = bookingPhone(answers);
        const booker = { name: booking.name || null, title: null, email, phone };

        let synced;
        if (contact) {
            synced = await d.syncCloseLeadForContact({
                agencyId, contactId: contact.id, clientId, source: 'Meeting booked', note: false, db, logger
            });
        } else {
            if (!phone) return { status: 'skipped', reason: 'unknown_booker_without_phone' };
            const domain = websiteDomain(answers) || companyEmailDomain(email) || null;
            const payload = buildCloseLeadPayload(
                { full_name: booking.name, email, phone, company_domain: domain },
                { source: 'Meeting booked' }
            );
            // A free-mail address says nothing about the company.
            if (!domain) Object.assign(payload, { name: booking.name || email, url: null });
            synced = await d.linkOrCreateCloseLead(apiKey, payload, closeLeadStatusLabel(settings), log);
        }
        const leadId = synced.leadId;
        if (!leadId) {
            log(`no Close lead: ${synced.reason || synced.status}`);
            return { status: synced.status, reason: synced.reason };
        }

        // Each step on its own: one failing must not lose the others or the note.
        try {
            await putBookerOnLead(d, apiKey, leadId, booker);
        } catch (err) {
            log(`booker update failed on ${leadId}: ${err?.message || err}`);
        }
        try {
            await markBooked(d, apiKey, leadId, log);
        } catch (err) {
            log(`status update failed on ${leadId}: ${err?.message || err}`);
        }

        let quizSummary = null;
        try {
            quizSummary = await loadQuizSummary(db, { clientId, contactId: contact?.id ?? null, email });
        } catch (err) {
            log(`assessment read failed: ${err?.message || err}`);
        }
        await d.createCloseNote(apiKey, leadId, buildBookingNote({ booking: { ...booking, email, answers }, quizSummary }));
        log(`${synced.status} Close lead ${leadId}, booking note added`);
        return { status: synced.status, leadId };
    } catch (err) {
        log(`sync failed: ${err?.message || err}`);
        return { status: 'error', reason: err?.message || String(err) };
    }
}

async function markBooked(d, apiKey, leadId, log) {
    const { status_label: current } = await d.getCloseLead(apiKey, leadId);
    if (current === BOOKED_STATUS || current === CLIENT_STATUS) return;
    const statusId = await d.findCloseLeadStatusId(apiKey, BOOKED_STATUS);
    if (!statusId) {
        log(`no Close lead status "${BOOKED_STATUS}", status left as is`);
        return;
    }
    await d.setCloseLeadStatus(apiKey, leadId, statusId);
}

/** The booker may be a colleague of the lead, so match on their own email. */
async function putBookerOnLead(d, apiKey, leadId, booker) {
    const lead = await d.getCloseLead(apiKey, leadId);
    const existing = (lead?.contacts || []).find((c) =>
        (c.emails || []).some((e) => String(e.email || '').trim().toLowerCase() === booker.email)
    );
    if (!existing) {
        await d.createCloseContact(apiKey, leadId, booker);
    } else if (booker.phone) {
        await d.addPhoneToCloseContact(apiKey, existing.id, booker.phone, { first: true });
    }
}
