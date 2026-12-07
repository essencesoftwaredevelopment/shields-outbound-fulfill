import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    decideDraftDelivery,
    deliveryPromptBlock,
    participantsFromEmail,
    sanitizeDelivery,
    serializeDelivery
} from '../draftDelivery.js';
import {
    buildInstantlyForwardPayload,
    normalizeForwardRecipients
} from '../interestedAutoResponder.js';

const handoffEmail = {
    eaccount: 'michael@mehlman-med.com',
    from_address_email: 'Lead@School.edu',
    from_address_json: [{ name: 'Rhonda Lead', address: 'lead@school.edu' }],
    to_address_email_list: 'michael@mehlman-med.com,dean@school.edu',
    to_address_json: [{ name: 'Pat Dean', address: 'dean@school.edu' }],
    cc_address_email_list: 'other@mehlman-med.com'
};

describe('participantsFromEmail', () => {
    it('keeps the lead and colleagues, drops our own mailboxes', () => {
        assert.deepEqual(participantsFromEmail(handoffEmail, { eaccount: 'michael@mehlman-med.com' }), [
            { email: 'lead@school.edu', name: 'Rhonda Lead', role: 'from' },
            { email: 'dean@school.edu', name: 'Pat Dean', role: 'to' }
        ]);
    });
    it('returns [] for a missing email', () => {
        assert.deepEqual(participantsFromEmail(null), []);
    });
});

describe('sanitizeDelivery', () => {
    const opts = { leadEmail: 'lead@school.edu', eaccount: 'michael@mehlman-med.com', allowed: ['lead@school.edu', 'dean@school.edu'] };
    it('drops invented addresses and the lead on a reply', () => {
        const d = sanitizeDelivery({ mode: 'reply', to: ['made@up.com', 'lead@school.edu'], cc: ['Dean@School.edu'] }, opts);
        assert.deepEqual([d.mode, d.to, d.cc], ['reply', [], ['dean@school.edu']]);
    });
    it('keeps the lead on Cc of a forward', () => {
        const d = sanitizeDelivery({ mode: 'forward', to: ['dean@school.edu'], cc: ['lead@school.edu'] }, opts);
        assert.deepEqual([d.mode, d.to, d.cc], ['forward', ['dean@school.edu'], ['lead@school.edu']]);
    });
    it('falls back to reply when a forward has nobody on To', () => {
        const d = sanitizeDelivery({ mode: 'forward', to: ['made@up.com'], cc: [] }, opts);
        assert.equal(d.mode, 'reply');
        assert.deepEqual(d.to, []);
    });
});

describe('decideDraftDelivery', () => {
    it('skips the model when only the lead is on the email', async () => {
        let called = false;
        const { delivery } = await decideDraftDelivery({
            openaiKey: 'k', leadEmail: 'lead@school.edu', eaccount: 'michael@mehlman-med.com',
            deps: { email: { from_address_email: 'lead@school.edu', to_address_email_list: 'michael@mehlman-med.com' }, createResponse: () => { called = true; } }
        });
        assert.equal(called, false);
        assert.equal(delivery.mode, 'reply');
    });
    it('uses the model choice, clamped to participants', async () => {
        const { delivery, participants } = await decideDraftDelivery({
            openaiKey: 'k', leadEmail: 'lead@school.edu', eaccount: 'michael@mehlman-med.com', leadMessage: 'Routing to Pat.',
            deps: {
                email: handoffEmail,
                createResponse: async () => ({ output_text: JSON.stringify({ mode: 'forward', to: ['dean@school.edu', 'ceo@school.edu'], cc: ['lead@school.edu'], reason: 'Handoff to Pat.' }) })
            }
        });
        assert.deepEqual([delivery.mode, delivery.to, delivery.cc, delivery.decidedBy], ['forward', ['dean@school.edu'], ['lead@school.edu'], 'ai']);
        assert.equal(participants.length, 2);
    });
    it('falls back to a reply when the model fails', async () => {
        const { delivery } = await decideDraftDelivery({
            openaiKey: 'k', leadEmail: 'lead@school.edu', eaccount: 'michael@mehlman-med.com',
            deps: { email: handoffEmail, createResponse: async () => { throw new Error('boom'); } }
        });
        assert.equal(delivery.mode, 'reply');
        assert.equal(delivery.decidedBy, 'default');
    });
});

describe('deliveryPromptBlock', () => {
    it('is empty for a plain reply', () => {
        assert.equal(deliveryPromptBlock({ mode: 'reply', to: [], cc: [] }), '');
    });
    it('names the forward recipients', () => {
        const parts = participantsFromEmail(handoffEmail, { eaccount: 'michael@mehlman-med.com' });
        const block = deliveryPromptBlock({ mode: 'forward', to: ['dean@school.edu'], cc: ['lead@school.edu'] }, parts, { leadEmail: 'lead@school.edu' });
        assert.match(block, /forward to: Pat Dean <dean@school\.edu>/);
        assert.match(block, /Rhonda Lead <lead@school\.edu> pointed us/);
    });
    it('serializes with participants', () => {
        const s = serializeDelivery({ mode: 'reply', to: [], cc: [], reason: null, decidedBy: 'default' }, [{ email: 'a@b.com', role: 'from' }]);
        assert.deepEqual(s.participants, [{ email: 'a@b.com', name: null, role: 'from' }]);
    });
});

describe('forward send', () => {
    it('requires a To address and drops the sending inbox', () => {
        assert.throws(() => normalizeForwardRecipients({ to: [], cc: ['lead@school.edu'] }, { eaccount: 'm@x.com' }), /at least one To/);
        assert.deepEqual(
            normalizeForwardRecipients({ to: 'dean@school.edu, m@x.com', cc: ['lead@school.edu', 'dean@school.edu'] }, { eaccount: 'm@x.com' }),
            { to: ['dean@school.edu'], cc: ['lead@school.edu'], bcc: [] }
        );
    });
    it('builds the Instantly forward body', () => {
        const body = buildInstantlyForwardPayload({
            replyToUuid: 'u1', eaccount: 'm@x.com', subject: 'Re: Hi', html: '<p>Hi</p>', text: 'Hi',
            recipients: { to: ['dean@school.edu', 'two@school.edu'], cc: ['lead@school.edu'], bcc: [] }
        });
        assert.deepEqual(body, {
            reply_to_uuid: 'u1', eaccount: 'm@x.com', to_address_email_list: 'dean@school.edu,two@school.edu',
            subject: 'Re: Hi', body: { html: '<p>Hi</p>', text: 'Hi' }, cc_address_email_list: 'lead@school.edu',
            include_original_body: true
        });
    });
});
