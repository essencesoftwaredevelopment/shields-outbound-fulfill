/**
 * Reminder emails before a booked Calendly call, per client (opt-in via
 * clients.pre_call_reminders_enabled; copy and timing in
 * clients.pre_call_reminder_steps).
 *
 * Each reminder goes to whoever booked, from the Instantly inbox that was
 * talking to the lead, as a new thread (see sendInstantlyNewEmail). The sent
 * email is not in Instantly's Unibox; pre_call_reminder_sends keeps a copy.
 *
 * A step is due from `minutes_before` the call until a quarter of that time (at
 * least 10 minutes) has passed. Later than that, or when the call was booked after the step's moment,
 * the step is dropped rather than sent late.
 */

import crypto from 'crypto';

import { pool } from '../config/db.js';
import { formatCallDateRelative } from './discoveryCallResend.js';
import { isContactDoNotEmail } from './doNotEmail.js';
import { sanitizeHtml, splitPersonName } from './followUpSender.js';
import { sendInstantlyNewEmail } from './instantlyState.js';

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const LATE_FRACTION = 0.25;
// Two sweeps, so a short reminder can't fall between them.
const MIN_LATE_MS = 2 * SWEEP_INTERVAL_MS;

const MAX_STEPS = 10;
const MIN_MINUTES_BEFORE = 10;
const MAX_MINUTES_BEFORE = 14 * 24 * 60;
const MAX_SUBJECT_CHARS = 200;
const MAX_BODY_CHARS = 5000;
const PLACEHOLDERS = ['name', 'call_day', 'call_time', 'call_clock', 'join_link', 'reschedule_link'];
/** Links only make sense in the body. */
const BODY_ONLY_PLACEHOLDERS = ['join_link', 'reschedule_link'];
const PLACEHOLDER_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;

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
        step?.key && Number(step.minutes_before) > 0 && step.subject && step.body);
}

function badRequest(message) {
    return Object.assign(new Error(message), { statusCode: 400 });
}

/** Checks one reminder from the settings screen. Throws a 400 a person can act on. */
export function validateReminderStep(raw, label = 'Reminder') {
    const minutes = raw?.minutes_before;
    const subject = typeof raw?.subject === 'string' ? raw.subject.replace(/\s+/g, ' ').trim() : '';
    const body = typeof raw?.body === 'string' ? raw.body.replace(/\r\n?/g, '\n').trim() : '';
    if (!Number.isInteger(minutes) || minutes < MIN_MINUTES_BEFORE || minutes > MAX_MINUTES_BEFORE) {
        throw badRequest(`${label}: send it between ${MIN_MINUTES_BEFORE} minutes and 14 days before the call.`);
    }
    if (!subject) throw badRequest(`${label}: add a subject.`);
    if (!body) throw badRequest(`${label}: add a body.`);
    if (subject.length > MAX_SUBJECT_CHARS) throw badRequest(`${label}: keep the subject under ${MAX_SUBJECT_CHARS} characters.`);
    if (body.length > MAX_BODY_CHARS) throw badRequest(`${label}: keep the body under ${MAX_BODY_CHARS} characters.`);
    for (const [, name] of `${subject}\n${body}`.matchAll(PLACEHOLDER_RE)) {
        if (!PLACEHOLDERS.includes(name)) throw badRequest(`${label}: {{${name}}} is not a placeholder you can use.`);
    }
    for (const [, name] of subject.matchAll(PLACEHOLDER_RE)) {
        if (BODY_ONLY_PLACEHOLDERS.includes(name)) throw badRequest(`${label}: {{${name}}} only works in the body.`);
    }
    return { minutes_before: minutes, subject, body };
}

/** Checks the whole list, earliest reminder first. Keeps existing keys, so an edit never re-sends. */
export function validateReminderSteps(raw) {
    if (!Array.isArray(raw)) throw badRequest('steps must be a list.');
    if (raw.length > MAX_STEPS) throw badRequest(`Use at most ${MAX_STEPS} reminders.`);
    const keys = new Set();
    const times = new Set();
    return raw.map((item, index) => {
        const step = validateReminderStep(item, `Reminder ${index + 1}`);
        if (times.has(step.minutes_before)) throw badRequest(`Reminder ${index + 1}: another reminder already goes out at that time.`);
        times.add(step.minutes_before);
        let key = typeof item.key === 'string' && /^[a-z0-9_-]{1,64}$/i.test(item.key) ? item.key : null;
        if (!key || keys.has(key)) key = crypto.randomUUID();
        keys.add(key);
        return { key, ...step };
    }).sort((a, b) => b.minutes_before - a.minutes_before);
}

export function dueSteps({ steps, startTime, bookedAt, now = new Date() }) {
    const start = new Date(startTime).getTime();
    const booked = new Date(bookedAt).getTime();
    const current = now.getTime();
    if (!Number.isFinite(start) || current >= start) return [];
    return parseReminderSteps(steps).filter((step) => {
        const leadMs = Number(step.minutes_before) * 60_000;
        const dueAt = start - leadMs;
        return booked <= dueAt && current >= dueAt && current <= dueAt + Math.max(leadMs * LATE_FRACTION, MIN_LATE_MS);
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

function linkHtml(url, label = url) {
    return `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`;
}

/** Escapes typed text and turns the web addresses in it into links. */
function linkifyHtml(value) {
    return String(value)
        .split(/(https?:\/\/[^\s<>"{}]*[^\s<>"{}.,;:!?)])/)
        .map((part, index) => (index % 2 ? linkHtml(part) : escapeHtml(part)))
        .join('');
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
        name: greetingName(booking.invitee_name),
        call_time: `${relative} ${zone}`.trim(),
        call_day: relative.split(' at ')[0],
        call_clock: `${clock} ${zone}`.trim()
    };
    const links = {
        join_link: joinUrl ? linkHtml(joinUrl) : 'the link in your calendar invite',
        reschedule_link: rescheduleUrl ? linkHtml(rescheduleUrl, 'Reschedule here') : ''
    };
    const fill = (template, format) => String(template).replace(PLACEHOLDER_RE, (_, key) => links[key] ?? format(text[key] ?? ''));

    const paragraphs = step.body
        .split(/\n\s*\n/)
        // No reschedule link on this booking: drop the paragraph that offers it.
        .filter((paragraph) => links.reschedule_link || !/\{\{\s*reschedule_link\s*\}\}/.test(paragraph))
        .map((paragraph) => `<p>${fill(linkifyHtml(paragraph.trim()), escapeHtml).replace(/\n/g, '<br>')}</p>`);
    return {
        // One line only: the name comes from a public booking form.
        subject: fill(step.subject, (value) => value).replace(/\s+/g, ' ').trim(),
        html: sanitizeHtml(paragraphs.join('') + signature)
    };
}

/** The inbox that was talking to this lead: the one they last wrote to, else the last one we used. */
export async function findSendingAccount(db, contactId) {
    const { rows } = await db.query(
        `SELECT email_account AS eaccount
         FROM contact_instantly_events
         WHERE contact_id = $1
           AND email_account IS NOT NULL
         ORDER BY (event_type = 'reply_received') DESC, event_timestamp DESC, id DESC
         LIMIT 1`,
        [contactId]
    );
    return rows[0]?.eaccount || null;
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

async function finishStep(db, sendId, { status, error = null, eaccount = null, subject = null, html = null }) {
    await db.query(
        `UPDATE pre_call_reminder_sends
         SET status = $2, error_message = $3, eaccount = $4, subject = $5, html = $6,
             updated_at = NOW()
         WHERE id = $1`,
        [sendId, status, error, eaccount, subject, html]
    );
}

export async function sendReminder({ booking, step, apiKey, now = new Date(), db = pool, send = sendInstantlyNewEmail }) {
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
        const eaccount = await findSendingAccount(db, booking.contact_id);
        if (!eaccount) return await skip('no_sending_account');

        const signature = await loadSignature(db, booking.client_id, eaccount);
        const rendered = renderReminder(step, { booking, signature, now });
        Object.assign(record, { eaccount, ...rendered });

        sending = true;
        await send(apiKey, { eaccount, to: booking.invitee_email, ...rendered });
        await finishStep(db, sendId, { status: 'sent', ...record });
        return { status: 'sent', eaccount, subject: rendered.subject };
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

/** Settings, the calls they apply to, and the latest sends, for the Follow-ups tab. */
export async function getReminderSettings(clientId, db = pool) {
    const [client, upcoming, sends] = await Promise.all([
        db.query(
            `SELECT pre_call_reminders_enabled AS enabled, pre_call_reminder_steps AS steps,
                    NULLIF(BTRIM(instantly_key), '') IS NOT NULL AS has_instantly_key
             FROM clients WHERE id = $1`,
            [clientId]
        ),
        db.query(
            `SELECT COUNT(*)::int AS count FROM calendly_bookings
             WHERE client_id = $1 AND status = 'active' AND start_time > NOW()
               AND contact_id IS NOT NULL AND invitee_email IS NOT NULL`,
            [clientId]
        ),
        db.query(
            `SELECT id, to_email, eaccount, subject, status, error_message, call_at, updated_at
             FROM pre_call_reminder_sends WHERE client_id = $1
             ORDER BY created_at DESC, id DESC LIMIT 5`,
            [clientId]
        )
    ]);
    const row = client.rows[0];
    return {
        enabled: row.enabled,
        steps: parseReminderSteps(row.steps),
        has_instantly_key: row.has_instantly_key,
        upcoming_calls: upcoming.rows[0].count,
        recent_sends: sends.rows
    };
}

export async function updateReminderSettings(clientId, { enabled, steps }, db = pool) {
    const nextSteps = steps === undefined ? null : validateReminderSteps(steps);
    const { rows } = await db.query(
        `UPDATE clients
         SET pre_call_reminders_enabled = COALESCE($2, pre_call_reminders_enabled),
             pre_call_reminder_steps = COALESCE($3::jsonb, pre_call_reminder_steps),
             updated_at = NOW()
         WHERE id = $1
           -- Reminders can't be on with nothing to send.
           AND (NOT COALESCE($2, pre_call_reminders_enabled)
                OR jsonb_array_length(COALESCE($3::jsonb, pre_call_reminder_steps)) > 0)
         RETURNING id`,
        [clientId, enabled ?? null, nextSteps && JSON.stringify(nextSteps)]
    );
    if (!rows.length) throw badRequest('Add at least one reminder, or turn reminders off first.');
}

/**
 * One reminder as the client's latest booker would have got it (made-up details
 * when nobody has booked yet), and the inbox it would come from.
 */
export async function previewReminder(clientId, rawStep, db = pool) {
    const step = validateReminderStep(rawStep);
    const { rows } = await db.query(
        `SELECT * FROM calendly_bookings
         WHERE client_id = $1 AND contact_id IS NOT NULL AND start_time IS NOT NULL
         ORDER BY created_at DESC LIMIT 20`,
        [clientId]
    );
    let booking = rows[0];
    let eaccount = null;
    for (const row of rows) {
        eaccount = await findSendingAccount(db, row.contact_id);
        if (eaccount) {
            booking = row;
            break;
        }
    }
    if (!eaccount) {
        const accounts = await db.query(`SELECT email FROM email_accounts WHERE client_id = $1 ORDER BY id LIMIT 1`, [clientId]);
        eaccount = accounts.rows[0]?.email || null;
    }
    booking ||= {
        start_time: '2030-01-15T19:00:00Z',
        timezone: 'America/New_York',
        invitee_name: 'Alex Smith',
        location: 'https://example.com/join',
        raw_invitee: { reschedule_url: 'https://example.com/reschedule' }
    };
    const signature = eaccount ? await loadSignature(db, clientId, eaccount) : '';
    const now = new Date(new Date(booking.start_time).getTime() - step.minutes_before * 60_000);
    return { eaccount, sample_name: booking.invitee_name, ...renderReminder(step, { booking, signature, now }) };
}

/** Sends one reminder to someone on the team instead of the booker. Records nothing. */
export async function sendTestReminder({ clientId, apiKey, step, to, db = pool, send = sendInstantlyNewEmail }) {
    const recipient = String(to || '').trim();
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(recipient)) throw badRequest('Enter one email address to send the test to.');
    if (!apiKey) throw badRequest('This client has no Instantly API key.');
    const { eaccount, subject, html } = await previewReminder(clientId, step, db);
    if (!eaccount) throw badRequest('This client has no sending inbox yet.');
    await send(apiKey, { eaccount, to: recipient, subject, html });
    return { eaccount, to: recipient, subject };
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
