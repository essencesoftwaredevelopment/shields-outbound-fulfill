/**
 * Pre-call reminder emails, by hand.
 *
 *   node src/scripts/run-pre-call-reminders.js
 *       Lists the reminders due right now. Sends nothing.
 *   node src/scripts/run-pre-call-reminders.js --test-to you@example.com --booking <uuid> [--step hour_before]
 *       Sends that booking's reminder to you instead of the invitee, from the
 *       real inbox. Works while the client's reminders are off and records nothing.
 */

import { pool } from '../config/db.js';
import { sendInstantlyNewEmail } from '../services/instantlyState.js';
import {
    findSendingAccount,
    loadSignature,
    parseReminderSteps,
    renderReminder,
    runPreCallReminders
} from '../services/preCallReminders.js';

function arg(name) {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? null : process.argv[index + 1] || null;
}

async function sendTest({ to, bookingId, stepKey }) {
    const { rows } = await pool.query(
        `SELECT b.*, cl.instantly_key, cl.pre_call_reminder_steps AS steps
         FROM calendly_bookings b JOIN clients cl ON cl.id = b.client_id
         WHERE b.id = $1`,
        [bookingId]
    );
    const booking = rows[0];
    if (!booking) throw new Error(`No booking ${bookingId}`);
    const steps = parseReminderSteps(booking.steps).filter((step) => !stepKey || step.key === stepKey);
    if (!steps.length) throw new Error('No matching reminder step for this client');
    const eaccount = await findSendingAccount(pool, booking.contact_id);
    if (!eaccount) throw new Error('No sending account found for this lead');
    const signature = await loadSignature(pool, booking.client_id, eaccount);
    for (const step of steps) {
        const now = new Date(new Date(booking.start_time).getTime() - step.minutes_before * 60_000);
        const rendered = renderReminder(step, { booking, signature, now });
        await sendInstantlyNewEmail(booking.instantly_key, { eaccount, to, ...rendered });
        console.log(`Sent "${rendered.subject}" from ${eaccount} to ${to}`);
    }
}

async function main() {
    const to = arg('test-to');
    if (to) {
        const bookingId = arg('booking');
        if (!bookingId) throw new Error('--test-to needs --booking <uuid>');
        await sendTest({ to, bookingId, stepKey: arg('step') });
        return;
    }
    const results = await runPreCallReminders({ dryRun: true });
    console.log(`${results.length} reminder(s) due now`);
}

main()
    .catch((error) => {
        console.error('[pre-call-reminders] failed:', error?.message || error);
        process.exitCode = 1;
    })
    .finally(() => pool.end());
