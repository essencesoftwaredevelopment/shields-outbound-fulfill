/**
 * Reminder emails before a booked Calendly call, per client (opt-in via
 * clients.pre_call_reminders_enabled; copy and timing in
 * clients.pre_call_reminder_steps).
 *
 * Each reminder goes to whoever booked, from the Instantly inbox that was
 * talking to the lead, under its own subject. Instantly has no "compose"
 * endpoint: /emails/reply stays in the old thread, so this uses /emails/forward
 * with a fresh subject and without the original email in the body.
 *
 * A step is due from `minutes_before` the call until a quarter of that time has
 * passed. Later than that, or when the call was booked after the step's moment,
 * the step is dropped rather than sent late.
 */

import { pool } from '../config/db.js';
import { formatCallDateRelative } from './discoveryCallResend.js';
import { isContactDoNotEmail } from './doNotEmail.js';
import { htmlToPlainText, renderTemplate, sanitizeHtml, splitPersonName } from './followUpSender.js';
import { buildInstantlyForwardPayload, sendInstantlyForward } from './instantlyState.js';

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const LATE_FRACTION = 0.25;
const TITLE_RE = /^(dr|prof|professor)\.?\s+/i;

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** The configured steps that can actually be sent. */
export function parseReminderSteps(raw) {
    return (Array.isArray(raw) ? raw : []).filter((step) =>
        step?.key && Number(step.minutes_before) > 0 && step.subject && step.html);
}

export function dueSteps({ steps, startTime, bookedAt, now = new Date() }) {
    const start = new Date(startTime).getTime();
    const booked = new Date(bookedAt).getTime();
    const current = now.getTime();
    if (!Number.isFinite(start) || current >= start) return [];
    return parseReminderSteps(steps).filter((step) => {
        const leadMs = Number(step.minutes_before) * 60_000;
        const dueAt = start - leadMs;
        return booked <= dueAt && current >= dueAt && current <= dueAt + leadMs * LATE_FRACTION;
    });
}

/** "Dr. Jane Smith" → "Dr. Smith"; "Nikki Dixon" → "Nikki"; nothing → "there". */
export function greetingName(name) {
    const raw = String(name || '').trim();
    const { first, last } = splitPersonName(raw);
    const title = raw.match(TITLE_RE)?.[1];
    if (title && (last || first)) {
        const surname = (last || first).split(/\s+/).pop();
        return `${/^dr$/i.test(title) ? 'Dr.' : 'Professor'} ${surname}`;
    }
    return first || 'there';
}

function zoneName(date, timeZone) {
    return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
        .formatToParts(date)
        .find((part) => part.type === 'timeZoneName')?.value || '';
}

function safeTimeZone(timeZone) {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timeZone || 'UTC' });
        return timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
}

export function renderReminder(step, { booking, signature = '', now = new Date() }) {
    const timeZone = safeTimeZone(booking.timezone);
    const start = new Date(booking.start_time);
    const zone = zoneName(start, timeZone);
    const relative = formatCallDateRelative(start.toISOString(), timeZone, now);
    const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(start);
    const joinUrl = /^https?:\/\//i.test(booking.location || '') ? booking.location : null;
    const rescheduleUrl = booking.raw_invitee?.reschedule_url || null;

    const text = {
        greeting_name: greetingName(booking.invitee_name),
        call_time: `${relative} ${zone}`.trim(),
        call_day: relative.split(' at ')[0],
        call_clock: `${clock} ${zone}`.trim()
    };
    const htmlVars = {
        ...Object.fromEntries(Object.entries(text).map(([key, value]) => [key, escapeHtml(value)])),
        join_line: joinUrl
            ? `<p>Join here: <a href="${escapeHtml(joinUrl)}">${escapeHtml(joinUrl)}</a></p>`
            : '<p>The joining details are in your calendar invite.</p>',
        reschedule_line: rescheduleUrl
            ? `<p>Need another time? <a href="${escapeHtml(rescheduleUrl)}">Reschedule here</a>.</p>`
            : '',
        signature
    };
    const html = sanitizeHtml(renderTemplate(step.html, htmlVars));
    // One line only: the name comes from a public booking form.
    const subject = renderTemplate(step.subject, text).replace(/\s+/g, ' ').trim();
    return { subject, html, text: htmlToPlainText(html) };
}

/**
 * The inbox that was talking to this lead and one of its emails to hang the
 * send on. Both come from the same event, because Instantly only accepts an
 * email id together with the inbox it belongs to.
 */
export async function findSendingThread(db, contactId) {
    const { rows } = await db.query(
        `SELECT email_account AS eaccount, reply_to_uuid AS email_id
         FROM contact_instantly_events
         WHERE contact_id = $1
           AND email_account IS NOT NULL
           AND reply_to_uuid IS NOT NULL
         ORDER BY (event_type = 'reply_received') DESC, event_timestamp DESC, id DESC
         LIMIT 1`,
        [contactId]
    );
    return rows[0] || null;
}

async function loadSignature(db, clientId, eaccount) {
    const { rows } = await db.query(
        `SELECT signature FROM email_accounts WHERE client_id = $1 AND LOWER(email) = LOWER($2)`,
        [clientId, eaccount]
    );
    return rows[0]?.signature || '';
}

async function unsubscribedSinceBooking(db, booking) {
    const { rows } = await db.query(
        `SELECT 1 FROM contact_instantly_events
         WHERE contact_id = $1 AND event_type = 'lead_unsubscribed' AND event_timestamp >= $2
         LIMIT 1`,
        [booking.contact_id, booking.created_at]
    );
    return rows.length > 0;
}

/** Claims the step, only while the booking is still active at the same time. */
async function claimStep(db, booking, step) {
    const { rows } = await db.query(
        `INSERT INTO pre_call_reminder_sends (booking_id, client_id, contact_id, step_key, call_at, to_email)
         SELECT b.id, b.client_id, b.contact_id, $2, b.start_time, b.invitee_email
         FROM calendly_bookings b
         WHERE b.id = $1 AND b.status = 'active'
           AND date_trunc('milliseconds', b.start_time) = $3
         ON CONFLICT (booking_id, step_key) DO NOTHING
         RETURNING id`,
        [booking.id, step.key, booking.start_time]
    );
    return rows[0]?.id || null;
}

async function finishStep(db, sendId, { status, error = null, eaccount = null, subject = null, html = null, emailId = null }) {
    await db.query(
        `UPDATE pre_call_reminder_sends
         SET status = $2, error_message = $3, eaccount = $4, subject = $5, html = $6,
             instantly_email_id = $7, updated_at = NOW()
         WHERE id = $1`,
        [sendId, status, error, eaccount, subject, html, emailId]
    );
}

export function buildReminderPayload({ thread, rendered, to }) {
    return {
        ...buildInstantlyForwardPayload({
            replyToUuid: thread.email_id,
            eaccount: thread.eaccount,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
            recipients: { to: [to] }
        }),
        include_original_body: false
    };
}

export async function sendReminder({ booking, step, apiKey, now = new Date(), db = pool, send = sendInstantlyForward }) {
    const sendId = await claimStep(db, booking, step);
    if (!sendId) return { status: 'already_handled' };

    let sending = false;
    const record = {};
    try {
        const skip = async (reason) => {
            await finishStep(db, sendId, { status: 'skipped', error: reason });
            return { status: 'skipped', reason };
        };
        if (await isContactDoNotEmail(db, booking.contact_id)) return await skip('do_not_email');
        if (await unsubscribedSinceBooking(db, booking)) return await skip('unsubscribed');
        const thread = await findSendingThread(db, booking.contact_id);
        if (!thread) return await skip('no_sending_account');

        const signature = await loadSignature(db, booking.client_id, thread.eaccount);
        const rendered = renderReminder(step, { booking, signature, now });
        Object.assign(record, { eaccount: thread.eaccount, subject: rendered.subject, html: rendered.html });

        sending = true;
        const response = await send(apiKey, buildReminderPayload({ thread, rendered, to: booking.invitee_email }));
        await finishStep(db, sendId, { status: 'sent', ...record, emailId: response?.id || null });
        return { status: 'sent', eaccount: thread.eaccount, subject: rendered.subject };
    } catch (error) {
        if (error?.instantlyStatus === 429) {
            // Refused before sending: free the step so the next sweep tries again.
            await db.query(`DELETE FROM pre_call_reminder_sends WHERE id = $1`, [sendId]);
            return { status: 'rate_limited' };
        }
        // A 4xx was refused. A 5xx or no answer may still have gone out.
        const refused = !sending || (error?.instantlyStatus >= 400 && error.instantlyStatus < 500);
        const status = refused ? 'failed' : 'unknown';
        await finishStep(db, sendId, { status, ...record, error: error?.message || String(error) });
        return { status, error: error?.message || String(error) };
    }
}

/** Upcoming booked calls of every client with reminders on. */
export async function listUpcomingBookings(db = pool) {
    const { rows } = await db.query(
        `SELECT b.id, b.client_id, b.contact_id, b.start_time, b.created_at, b.timezone,
                b.location, b.invitee_name, b.invitee_email, b.raw_invitee,
                cl.slug AS client_slug, cl.instantly_key, cl.pre_call_reminder_steps AS steps
         FROM calendly_bookings b
         JOIN clients cl ON cl.id = b.client_id
         WHERE cl.pre_call_reminders_enabled = TRUE
           AND NULLIF(BTRIM(cl.instantly_key), '') IS NOT NULL
           AND b.status = 'active'
           AND b.contact_id IS NOT NULL
           AND b.invitee_email IS NOT NULL
           AND b.start_time > NOW()
         ORDER BY b.start_time`
    );
    return rows;
}

export async function runPreCallReminders({ dryRun = false, now = new Date(), db = pool, send, logger = console.log } = {}) {
    const results = [];
    for (const booking of await listUpcomingBookings(db)) {
        for (const step of dueSteps({ steps: booking.steps, startTime: booking.start_time, bookedAt: booking.created_at, now })) {
            const result = dryRun
                ? { status: 'dry_run' }
                : await sendReminder({ booking, step, apiKey: booking.instantly_key, now, db, send });
            results.push({ bookingId: booking.id, step: step.key, ...result });
            if (result.status !== 'already_handled') {
                logger(`[pre-call-reminders] ${booking.client_slug} booking=${booking.id} step=${step.key}: ${result.status}${result.reason || result.error ? ` (${result.reason || result.error})` : ''}`);
            }
        }
    }
    return results;
}

function isSweepEnabled(env = process.env) {
    const raw = String(env.PRE_CALL_REMINDERS_ENABLED ?? '').trim().toLowerCase();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return env.NODE_ENV === 'production';
}

export function startPreCallReminderSweep() {
    if (!isSweepEnabled()) {
        console.log('[pre-call-reminders] sweep disabled (PRE_CALL_REMINDERS_ENABLED / NODE_ENV)');
        return () => {};
    }
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await runPreCallReminders();
        } catch (error) {
            console.error('[pre-call-reminders] sweep failed:', error?.message || error);
        } finally {
            running = false;
        }
    };
    const initial = setTimeout(tick, 30_000);
    const interval = setInterval(tick, SWEEP_INTERVAL_MS);
    initial.unref?.();
    interval.unref?.();
    console.log(`[pre-call-reminders] sweep every ${SWEEP_INTERVAL_MS / 60000}m`);
    return () => {
        clearTimeout(initial);
        clearInterval(interval);
    };
}
