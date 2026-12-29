/**
 * Public Calendly availability + booking for the essence-retention client.
 * Uses the shared CALENDLY_PAT (same token the webhook uses to enrich bookings).
 */
import express from 'express';
import { resolveClientRow } from '../services/db/queries.js';
import {
    ESSENCE_RETENTION_AGENCY_ID,
    isEssenceRetentionClient
} from '../services/resendScope.js';
import { listEventTypeAvailableTimes } from '../services/calendlyAvailability.js';
import { recordAssessmentAnswers } from '../services/assessmentAnswers.js';
import { bookEventInvitee } from '../services/calendlyBooking.js';
import {
    applyLeadToBookingBody,
    findAssessmentLead,
    publicBooking,
    publicLead,
    unknownLeadError
} from '../services/assessmentLead.js';

const router = express.Router();

function setNoStoreHeaders(res) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
}

function sendError(res, error, fallback) {
    const status = Number(error?.statusCode) || 500;
    if (status >= 500) {
        console.error(fallback, error?.message || error);
    }
    const message = error?.statusCode && error?.message
        ? error.message
        : (status >= 500 ? fallback : (error?.message || fallback));
    const payload = { error: message };
    if (error?.details) payload.details = error.details;
    res.status(status).json(payload);
}

async function requireEssenceRetentionClient(clientId) {
    const clientRow = await resolveClientRow(ESSENCE_RETENTION_AGENCY_ID, clientId);
    if (!clientRow) return { error: { status: 404, message: 'Client not found.' } };
    if (!isEssenceRetentionClient({
        agencyId: clientRow.agency_id,
        clientSlug: clientRow.slug
    })) {
        return { error: { status: 403, message: 'Calendly is only available for essence-retention.' } };
    }
    return { clientRow };
}

router.get('/clients/:clientId/calendly/available-times', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const scoped = await requireEssenceRetentionClient(req.params.clientId);
        if (scoped.error) return res.status(scoped.error.status).json({ error: scoped.error.message });

        const result = await listEventTypeAvailableTimes({
            eventType: req.query.eventType || req.query.event_type,
            startTime: req.query.startTime || req.query.start_time,
            endTime: req.query.endTime || req.query.end_time
        });
        res.json(result);
    } catch (error) {
        sendError(res, error, 'Failed to load Calendly available times.');
    }
});

router.get('/clients/:clientId/assessment/lead', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const scoped = await requireEssenceRetentionClient(req.params.clientId);
        if (scoped.error) return res.status(scoped.error.status).json({ error: scoped.error.message });

        const lead = await findAssessmentLead(req.query.code, scoped.clientRow.id);
        if (!lead) throw unknownLeadError();
        res.json(publicLead(lead));
    } catch (error) {
        sendError(res, error, 'Failed to load the lead.');
    }
});

router.post('/clients/:clientId/assessment/answers', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const scoped = await requireEssenceRetentionClient(req.params.clientId);
        if (scoped.error) return res.status(scoped.error.status).json({ error: scoped.error.message });

        await recordAssessmentAnswers(req.body, {
            agencyId: scoped.clientRow.agency_id,
            clientId: scoped.clientRow.id
        });
        res.status(204).end();
    } catch (error) {
        sendError(res, error, 'Failed to save the assessment answers.');
    }
});

router.post('/clients/:clientId/calendly/book', async (req, res) => {
    try {
        setNoStoreHeaders(res);
        const scoped = await requireEssenceRetentionClient(req.params.clientId);
        if (scoped.error) return res.status(scoped.error.status).json({ error: scoped.error.message });

        const body = req.body || {};
        if (body.lead) {
            // Assessment link: the lead's name, email and website come from us.
            const lead = await findAssessmentLead(body.lead, scoped.clientRow.id);
            if (!lead) throw unknownLeadError();
            const booking = await bookEventInvitee({ body: applyLeadToBookingBody(body, lead) });
            return res.status(201).json(publicBooking(booking));
        }

        const result = await bookEventInvitee({ body });
        res.status(201).json(result);
    } catch (error) {
        sendError(res, error, 'Failed to book Calendly event.');
    }
});

export default router;
