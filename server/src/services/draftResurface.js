/**
 * Brings snoozed autoresponder drafts ("Follow up later" on the review page)
 * back to pending review on their date, with a push to the client's ntfy topic.
 * A draft is dropped instead when the lead has since moved off "interested"
 * (booked, not interested, …) or may no longer be emailed.
 */

import { pool } from '../config/db.js';
import { loadContactCloseUrl } from './closeLeadSync.js';
import { doNotEmailSql } from './doNotEmail.js';
import {
    buildReviewUrl,
    draftStillWantedSql,
    INTERESTED_PENDING_REVIEW_LAST_EVENT_TYPES,
    loadContactPhone,
    REVIEW_TOKEN_TTL_MS,
    sendNtfyNotification
} from './interestedAutoResponder.js';

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export async function resurfaceDueDrafts({ db = pool, notify = sendNtfyNotification, logger = console.log } = {}) {
    const { rows } = await db.query(
        `WITH due AS (
            SELECT d.id, cl.ntfy_topic, ic.name AS campaign_name,
                   (COALESCE(${draftStillWantedSql('$1')}, FALSE) AND NOT ${doNotEmailSql('d.contact_id')}) AS wanted
            FROM interested_autoresponder_drafts d
            JOIN clients cl ON cl.id = d.client_id
            JOIN instantly_campaigns ic ON ic.id = d.campaign_id
            LEFT JOIN contact_instantly_campaigns cic
                ON cic.contact_id = d.contact_id AND cic.campaign_id = d.campaign_id
            WHERE d.status = 'snoozed'
              AND d.resurface_at <= NOW()
            FOR UPDATE OF d SKIP LOCKED
         )
         UPDATE interested_autoresponder_drafts d
         SET status = CASE WHEN due.wanted THEN 'pending_review' ELSE 'cancelled' END,
             blocked_reason = CASE WHEN due.wanted THEN NULL ELSE 'lead_status_changed_while_snoozed' END,
             review_token_expires_at = $2,
             updated_at = NOW()
         FROM due
         WHERE d.id = due.id
         RETURNING d.id, d.status, d.contact_id, d.lead_email, d.review_token, due.ntfy_topic, due.campaign_name`,
        [INTERESTED_PENDING_REVIEW_LAST_EVENT_TYPES, new Date(Date.now() + REVIEW_TOKEN_TTL_MS).toISOString()]
    );

    for (const row of rows) {
        logger(`[draft-resurface] draft=${row.id} ${row.status === 'pending_review' ? 'back in review' : 'dropped: lead no longer interested'}`);
        const topic = String(row.ntfy_topic || '').trim();
        if (row.status !== 'pending_review' || !topic) continue;
        try {
            await notify(topic, {
                leadEmail: row.lead_email,
                campaignName: row.campaign_name,
                reviewUrl: buildReviewUrl(row.review_token),
                isResurfaced: true,
                phone: await loadContactPhone(db, row.contact_id),
                closeUrl: await loadContactCloseUrl(db, row.contact_id)
            });
        } catch (error) {
            console.error(`[draft-resurface] ntfy failed draft=${row.id}:`, error?.message || error);
        }
    }
    return rows;
}

/** Production only: local dev shares the database. */
export function startDraftResurfaceSweep() {
    if (process.env.NODE_ENV !== 'production') {
        console.log('[draft-resurface] sweep disabled (NODE_ENV)');
        return () => {};
    }
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await resurfaceDueDrafts();
        } catch (error) {
            console.error('[draft-resurface] sweep failed:', error?.message || error);
        } finally {
            running = false;
        }
    };
    const initial = setTimeout(tick, 30_000);
    const interval = setInterval(tick, SWEEP_INTERVAL_MS);
    initial.unref?.();
    interval.unref?.();
    console.log(`[draft-resurface] sweep every ${SWEEP_INTERVAL_MS / 60000}m`);
    return () => {
        clearTimeout(initial);
        clearInterval(interval);
    };
}
