/**
 * Correct a contact whose stored name is someone else's (a founder lookup named
 * the founder while the email stayed a colleague's) when that contact replies.
 * Runs before the phone lookup and the Close sync, which both search by name.
 * Best-effort: never throws.
 */
import { pool } from '../config/db.js';
import { correctedContactName } from '../utils/replyName.js';

/** @returns {Promise<string | null>} the new name, or null when nothing changed */
export async function fixContactNameFromReply({ agencyId, contactId, replyText, db = pool, logger = (msg) => console.log(msg) }) {
    try {
        if (!agencyId || contactId == null) return null;
        const { rows } = await db.query(
            `SELECT c.full_name, c.email,
                    (SELECT e.payload->>'firstName'
                     FROM contact_instantly_events e
                     WHERE e.contact_id = c.id AND e.event_type = 'reply_received'
                     ORDER BY e.event_timestamp DESC
                     LIMIT 1) AS campaign_first_name
             FROM contacts c
             WHERE c.id = $1 AND c.agency_id = $2`,
            [contactId, agencyId]
        );
        const contact = rows[0];
        if (!contact) return null;
        const name = correctedContactName({
            fullName: contact.full_name,
            email: contact.email,
            replyText,
            campaignFirstName: contact.campaign_first_name
        });
        if (!name || name === contact.full_name) return null;
        await db.query(
            `UPDATE contacts SET full_name = $2, updated_at = NOW()
             WHERE id = $1 AND full_name IS NOT DISTINCT FROM $3`,
            [contactId, name, contact.full_name]
        );
        logger(`[contact-name] contact=${contactId} "${contact.full_name || ''}" → "${name}" (${contact.email})`);
        return name;
    } catch (error) {
        logger(`[contact-name] contact=${contactId} failed: ${error?.message || error}`);
        return null;
    }
}
