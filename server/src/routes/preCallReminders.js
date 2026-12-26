/**
 * Pre-call reminder settings (client Follow-ups tab). See services/preCallReminders.js.
 */

import express from 'express';
import { verifyFirebaseToken as requireAuth } from '../middleware/auth.js';
import { resolveClientRow } from '../services/db/queries.js';
import {
    getReminderSettings,
    previewReminder,
    sendTestReminder,
    updateReminderSettings
} from '../services/preCallReminders.js';

const router = express.Router();
const BASE = '/clients/:clientId/pre-call-reminders';

function route(label, handler) {
    return async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            const client = await resolveClientRow(req.agencyId, req.params.clientId);
            if (!client) return res.status(404).json({ error: 'Client not found.' });
            res.json(await handler(client, req.body || {}));
        } catch (error) {
            if (error?.statusCode === 400) return res.status(400).json({ error: error.message });
            console.error(`${label} pre-call-reminders error:`, error?.message || error);
            res.status(500).json({ error: `Failed to ${label} pre-call reminders.` });
        }
    };
}

router.get(BASE, requireAuth, route('load', (client) => getReminderSettings(client.id)));

// Body: { enabled?: boolean, steps?: [{ key?, minutes_before, subject, body }] }
router.put(BASE, requireAuth, route('save', async (client, body) => {
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        throw Object.assign(new Error('enabled must be a boolean.'), { statusCode: 400 });
    }
    await updateReminderSettings(client.id, { enabled: body.enabled, steps: body.steps });
    return getReminderSettings(client.id);
}));

// Body: { step }
router.post(`${BASE}/preview`, requireAuth, route('preview', (client, body) => previewReminder(client.id, body.step)));

// Body: { step, to }
router.post(`${BASE}/test`, requireAuth, async (req, res) => {
    try {
        const client = await resolveClientRow(req.agencyId, req.params.clientId);
        if (!client) return res.status(404).json({ error: 'Client not found.' });
        res.json(await sendTestReminder({
            clientId: client.id,
            apiKey: String(client.instantly_key || '').trim(),
            step: req.body?.step,
            to: req.body?.to
        }));
    } catch (error) {
        if (error?.statusCode === 400) return res.status(400).json({ error: error.message });
        console.error('test pre-call-reminders error:', error?.message || error);
        // Instantly's own reason, so the person can fix the inbox.
        res.status(502).json({ error: error?.message || 'Failed to send the test.' });
    }
});

export default router;
