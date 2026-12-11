/**
 * Warm follow-ups after a referral: the thread stays on the lead, but each
 * follow-up goes as a forward to the colleague the lead pointed us to.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../../config/db.js';
import {
    deliveryFromOutboundEvent,
    deliveryRecipientNote,
    sendRenderedFollowUp,
    splitPersonName,
    varsForDelivery
} from '../followUpSender.js';
import { buildInstantlyForwardPayload } from '../instantlyState.js';
import { assembleFollowUpAgentInput, assembleFollowUpMessages } from '../warmFollowUpGeneration/prompt.js';

const autoresponderForward = {
    event_type: 'interested_reply_sent',
    source: 'interested_autoresponder',
    payload: {
        send_mode: 'forward',
        forward_to: ['IMaldonado@SanJuanBautista.edu'],
        forward_recipients: [{ email: 'imaldonado@sanjuanbautista.edu', name: 'Dr. Irvin Maldonado' }],
        cc: ['kathia.marie@sanjuanbautista.edu'],
        email_id: 'fwd-1',
        parent_reply_to_uuid: 'lead-reply-1'
    }
};

test('a reply, or no outbound at all, keeps following up with the lead', () => {
    assert.deepEqual(deliveryFromOutboundEvent(null), { mode: 'reply' });
    assert.deepEqual(deliveryFromOutboundEvent({ event_type: 'interested_reply_sent', payload: { send_mode: 'reply' } }), { mode: 'reply' });
    assert.deepEqual(deliveryFromOutboundEvent({ event_type: 'email_sent', payload: {} }), { mode: 'reply' });
    // A forward with nobody on To can't be followed.
    assert.deepEqual(deliveryFromOutboundEvent({ payload: { send_mode: 'forward', forward_to: [] } }), { mode: 'reply' });
});

test('after a forward, follow-ups go to the colleague only, forwarding our last forward', () => {
    assert.deepEqual(deliveryFromOutboundEvent(autoresponderForward), {
        mode: 'forward',
        to: ['imaldonado@sanjuanbautista.edu'],
        recipients: [{ email: 'imaldonado@sanjuanbautista.edu', name: 'Dr. Irvin Maldonado' }],
        forwardUuid: 'fwd-1',
        originUuid: 'lead-reply-1'
    });
});

test('a forwarded follow-up keeps the chain going and remembers the lead\'s original email', () => {
    const followUp = {
        event_type: 'email_sent',
        source: 'server_follow_up',
        payload: {
            send_mode: 'forward',
            forward_to: ['imaldonado@sanjuanbautista.edu'],
            forward_recipients: [{ email: 'imaldonado@sanjuanbautista.edu', name: 'Dr. Irvin Maldonado' }],
            forward_origin_uuid: 'lead-reply-1',
            parent_reply_to_uuid: 'fwd-1',
            email_id: 'fwd-2'
        }
    };
    const delivery = deliveryFromOutboundEvent(followUp);
    assert.equal(delivery.forwardUuid, 'fwd-2');
    assert.equal(delivery.originUuid, 'lead-reply-1');
});

test('splitPersonName drops titles', () => {
    assert.deepEqual(splitPersonName('Dr. Irvin Maldonado'), { first: 'Irvin', last: 'Maldonado', full: 'Irvin Maldonado' });
    assert.deepEqual(splitPersonName('Prof Jane van Dyke'), { first: 'Jane', last: 'van Dyke', full: 'Jane van Dyke' });
    assert.deepEqual(splitPersonName('Dr.'), { first: '', last: '', full: '' });
    assert.deepEqual(splitPersonName(null), { first: '', last: '', full: '' });
});

test('varsForDelivery addresses the colleague, and leaves a plain reply alone', () => {
    const vars = { first_name: 'Kathia', last_name: 'Marie Rosado', email: 'kathia.marie@sanjuanbautista.edu', company_domain: 'sanjuanbautista.edu' };
    assert.equal(varsForDelivery(vars, { mode: 'reply' }), vars);
    const next = varsForDelivery(vars, deliveryFromOutboundEvent(autoresponderForward));
    assert.equal(next.first_name, 'Irvin');
    assert.equal(next.last_name, 'Maldonado');
    assert.equal(next.email, 'imaldonado@sanjuanbautista.edu');
    assert.equal(next.company_domain, 'sanjuanbautista.edu');
    assert.match(next.booking_url, /firstname=Irvin/);
    assert.match(next.booking_url, /email=imaldonado%40sanjuanbautista\.edu/);
    assert.doesNotMatch(next.booking_url, /Kathia/);
});

test('an unnamed colleague gets no first name rather than the lead\'s', () => {
    const next = varsForDelivery({ first_name: 'Kathia' }, deliveryFromOutboundEvent({
        payload: { send_mode: 'forward', forward_to: ['dean@school.edu'], email_id: 'f' }
    }));
    assert.equal(next.first_name, '');
    assert.equal(next.email, 'dean@school.edu');
});

test('the writer is told who the follow-up goes to', () => {
    const delivery = deliveryFromOutboundEvent(autoresponderForward);
    const note = deliveryRecipientNote(delivery, 'kathia.marie@sanjuanbautista.edu');
    assert.match(note, /Dr\. Irvin Maldonado <imaldonado@sanjuanbautista\.edu>/);
    assert.match(note, /not to the lead/);
    assert.equal(deliveryRecipientNote({ mode: 'reply' }, 'x@y.com'), '');

    const agentInput = assembleFollowUpAgentInput({ leadEmail: 'kathia.marie@sanjuanbautista.edu', recipientNote: note, firstName: 'Irvin' });
    assert.ok(agentInput.includes(note));
    const [, user] = assembleFollowUpMessages({ leadEmail: 'kathia.marie@sanjuanbautista.edu', recipientNote: note, firstName: 'Irvin' });
    assert.ok(user.content.includes(note));
});

test('forward payload sends to the colleague with the earlier email quoted', () => {
    const body = buildInstantlyForwardPayload({
        replyToUuid: 'fwd-1',
        eaccount: 'emily@mehlmanmedicalschools.org',
        subject: 'Re: QBank',
        html: '<p>Hi Irvin</p>',
        text: 'Hi Irvin',
        recipients: { to: ['imaldonado@sanjuanbautista.edu'] }
    });
    assert.deepEqual(body, {
        reply_to_uuid: 'fwd-1',
        eaccount: 'emily@mehlmanmedicalschools.org',
        to_address_email_list: 'imaldonado@sanjuanbautista.edu',
        subject: 'Re: QBank',
        body: { html: '<p>Hi Irvin</p>', text: 'Hi Irvin' },
        include_original_body: true
    });
});

// ─── Sending ─────────────────────────────────────────────────────────────────

function stubSend(responses) {
    const queries = [];
    mock.method(pool, 'query', async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('INSERT INTO follow_up_sends')) return { rows: [{ id: 77 }] };
        return { rows: [] };
    });
    const requests = [];
    mock.method(globalThis, 'fetch', async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body) });
        const next = responses.shift();
        return {
            ok: next.status < 400,
            status: next.status,
            statusText: String(next.status),
            json: async () => next.body || {}
        };
    });
    return { queries, requests };
}

const forwardSendArgs = () => ({
    prospect: {
        contact_id: 4052225,
        campaign_id: 867745,
        email: 'kathia.marie@sanjuanbautista.edu',
        reply_to_uuid: 'lead-reply-1',
        eaccount: 'emily@mehlmanmedicalschools.org',
        thread_subject: 'Re: QBank'
    },
    script: null,
    renderedHtml: '<p>Hi Irvin</p>',
    renderedText: 'Hi Irvin',
    renderedSubject: 'Re: QBank',
    apiKey: 'key',
    agencyId: 'agency-1',
    clientId: 33,
    sentForDate: '2026-12-14',
    logger: () => {},
    delivery: deliveryFromOutboundEvent(autoresponderForward)
});

test('a forwarded follow-up goes to the colleague and is recorded on the lead\'s thread', async (t) => {
    t.after(() => mock.restoreAll());
    const { queries, requests } = stubSend([{ status: 200, body: { id: 'fwd-2' } }]);
    const result = await sendRenderedFollowUp(forwardSendArgs());
    assert.equal(result.sent, true);
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/api\/v2\/emails\/forward$/);
    assert.equal(requests[0].body.reply_to_uuid, 'fwd-1');
    assert.equal(requests[0].body.to_address_email_list, 'imaldonado@sanjuanbautista.edu');
    assert.equal(requests[0].body.cc_address_email_list, undefined);

    const activity = queries.find((q) => q.sql.includes('INSERT INTO contact_instantly_events'));
    assert.equal(activity.params[8], 'kathia.marie@sanjuanbautista.edu');
    const payload = JSON.parse(activity.params[16]);
    assert.equal(payload.send_mode, 'forward');
    assert.deepEqual(payload.forward_to, ['imaldonado@sanjuanbautista.edu']);
    assert.equal(payload.forward_origin_uuid, 'lead-reply-1');
    assert.equal(payload.email_id, 'fwd-2');
    // The next follow-up forwards this one.
    assert.equal(deliveryFromOutboundEvent({ payload }).forwardUuid, 'fwd-2');
});

test('if Instantly refuses to forward our last forward, the lead\'s original email is forwarded instead', async (t) => {
    t.after(() => mock.restoreAll());
    const { requests } = stubSend([{ status: 404, body: { message: 'Email not found' } }, { status: 200, body: { id: 'fwd-2' } }]);
    const result = await sendRenderedFollowUp(forwardSendArgs());
    assert.equal(result.sent, true);
    assert.deepEqual(requests.map((r) => r.body.reply_to_uuid), ['fwd-1', 'lead-reply-1']);
});

test('a forward that fails on Instantly\'s side is not tried again: it may have gone', async (t) => {
    t.after(() => mock.restoreAll());
    const { requests } = stubSend([{ status: 502 }, { status: 200 }]);
    const result = await sendRenderedFollowUp(forwardSendArgs());
    assert.equal(result.failed, true);
    assert.equal(requests.length, 1);
});

test('once the colleague writes back and we reply to them, follow-ups are replies addressed to them', () => {
    const delivery = deliveryFromOutboundEvent({
        event_type: 'interested_reply_sent',
        payload: { send_mode: 'reply', reply_to: 'IMaldonado@sanjuanbautista.edu', reply_to_name: 'Irvin Maldonado' }
    });
    assert.deepEqual(delivery, {
        mode: 'reply',
        to: ['imaldonado@sanjuanbautista.edu'],
        recipients: [{ email: 'imaldonado@sanjuanbautista.edu', name: 'Irvin Maldonado' }]
    });
    assert.equal(varsForDelivery({ first_name: 'Kathia' }, delivery).first_name, 'Irvin');
    assert.match(deliveryRecipientNote(delivery, 'kathia.marie@sanjuanbautista.edu'), /our last email answered them/);
});
