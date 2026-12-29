/**
 * Send stored Calendly bookings to Close, the same way the webhook does.
 * Each run adds a note, so don't send the same booking twice.
 * Without --apply it only lists them.
 *
 * Usage:
 *   node src/scripts/backfill-close-bookings.js <calendly_bookings.id>... [--apply]
 */
import { pool } from '../config/db.js';
import { syncCloseBooking } from '../services/closeBookingSync.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const ids = args.filter((a) => a !== '--apply');

try {
    const { rows } = await pool.query(
        `SELECT b.*, c.agency_id AS lead_agency_id, c.client_id AS lead_client_id
         FROM calendly_bookings b
         JOIN contacts c ON c.id = b.contact_id
         WHERE b.id::text = ANY($1) AND b.status = 'active'
         ORDER BY b.created_at`,
        [ids]
    );
    for (const b of rows) {
        const label = `${b.id} ${b.invitee_name}, ${b.event_name}`;
        if (!apply) {
            console.log(`would send ${label}`);
            continue;
        }
        const result = await syncCloseBooking({
            agencyId: b.lead_agency_id,
            clientId: b.lead_client_id,
            contact: { id: b.contact_id },
            booking: {
                email: b.invitee_email,
                name: b.invitee_name,
                eventName: b.event_name,
                startTime: b.start_time,
                timezone: b.timezone,
                location: b.location,
                answers: b.questions_and_answers
            }
        });
        console.log(label, JSON.stringify(result));
    }
    console.log(`${rows.length} of ${ids.length} booking(s) found, active and on a lead`);
} finally {
    await pool.end();
}
