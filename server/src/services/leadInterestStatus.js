/**
 * Set a lead's Instantly interest status by hand and mirror it locally (campaign
 * row + timeline event), so the UI and warm follow-ups don't wait on Instantly's
 * webhook. Used by the lead modal and by archiving an autoresponder draft.
 */

import crypto from 'crypto';
import { pool } from '../config/db.js';
import { mapInterestStatusToEventType, updateInstantlyLeadInterestStatus } from './instantlyState.js';

/** Throws when Instantly refuses the change; nothing is written locally then. */
export async function setLeadInterestStatus({
    apiKey,
    agencyId,
    clientId,
    contactId,
    campaignId,
    instantlyCampaignId,
    instantlyLeadId = null,
    leadEmail,
    interestValue,
    label
}, { db = pool, updateFn = updateInstantlyLeadInterestStatus } = {}) {
    await updateFn(apiKey, { campaignId: instantlyCampaignId, leadEmail, interestValue });

    // Never write "Warm Follow Up" as event_type — that re-enrolls follow-ups.
    const eventType = mapInterestStatusToEventType(interestValue) || 'interest_status_set';
    const eventTimestamp = new Date().toISOString();
    const fingerprint = crypto
        .createHash('sha256')
        .update([
            'manual_interest_status',
            String(contactId),
            String(campaignId),
            String(interestValue),
            eventTimestamp
        ].join('|'))
        .digest('hex');

    const payload = {
        event_type: eventType,
        source: 'manual',
        interest_value: interestValue,
        label,
        interest_status_label: label,
        previous_interest_status: null,
        next_interest_status: interestValue
    };

    const insertEventResult = await db.query(
        `INSERT INTO contact_instantly_events (
            agency_id, client_id, contact_id, campaign_id, instantly_campaign_id, instantly_lead_id,
            event_type, lead_email, message_text, event_timestamp, fingerprint, source, payload
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'manual', $12::jsonb)
        ON CONFLICT (source, fingerprint) DO NOTHING
        RETURNING id, event_type, campaign_id, instantly_campaign_id, lead_email,
                  message_text, event_timestamp, source, payload, created_at`,
        [
            agencyId,
            clientId,
            contactId,
            campaignId,
            instantlyCampaignId,
            instantlyLeadId || null,
            eventType,
            leadEmail,
            label,
            eventTimestamp,
            fingerprint,
            JSON.stringify(payload)
        ]
    );

    await db.query(
        `UPDATE contact_instantly_campaigns
         SET interest_status = $3,
             interest_status_label = $4,
             timestamp_last_interest_change = $5::timestamptz,
             last_event_type = $6,
             last_synced_at = NOW()
         WHERE contact_id = $1
           AND campaign_id = $2`,
        [contactId, campaignId, interestValue, label, eventTimestamp, eventType]
    );

    return { eventType, event: insertEventResult.rows[0] || null };
}
