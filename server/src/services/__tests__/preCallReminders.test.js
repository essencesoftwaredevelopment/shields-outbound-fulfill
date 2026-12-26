import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { sendInstantlyNewEmail } from '../instantlyState.js';
import { dueSteps, greetingName, renderReminder, sendReminder } from '../preCallReminders.js';

const migration = readFileSync(new URL('../../../migrations/0092_pre_call_reminders.sql', import.meta.url), 'utf8');
const steps = JSON.parse(migration.split('$json$')[1]);
const [dayBefore, hourBefore] = steps;
const START = '2026-12-23T04:30:00Z'; // 10:30 PM on 22 Dec in Chicago

const booking = {
    id: 'b1',
    client_id: 33,
    contact_id: 7,
    start_time: START,
    created_at: '2026-12-20T15:00:00Z',
    timezone: 'America/Chicago',
    location: 'https://us05web.zoom.us/j/1?pwd=a&x=1',
    invitee_name: 'Nikki Dixon',
    invitee_email: 'nikki@school.edu',
    raw_invitee: { reschedule_url: 'https://calendly.com/reschedulings/abc' }
};

const due = (now, bookedAt = booking.created_at) =>
    dueSteps({ steps, startTime: START, bookedAt, now: new Date(now) }).map((step) => step.key);

describe('dueSteps', () => {
    it('sends each step at its time, with a short late window', () => {
        assert.deepEqual(due('2026-12-22T04:29:00Z'), []);
        assert.deepEqual(due('2026-12-22T04:31:00Z'), ['day_before']);
        assert.deepEqual(due('2026-12-22T11:00:00Z'), []);
        assert.deepEqual(due('2026-12-23T03:31:00Z'), ['hour_before']);
        assert.deepEqual(due('2026-12-23T03:50:00Z'), []);
        assert.deepEqual(due('2026-12-23T04:31:00Z'), []);
    });

    it('drops steps whose moment had passed when the call was booked', () => {
        const sameDay = '2026-12-22T15:00:00Z';
        assert.deepEqual(due('2026-12-22T15:05:00Z', sameDay), []);
        assert.deepEqual(due('2026-12-23T03:31:00Z', sameDay), ['hour_before']);
        assert.deepEqual(due('2026-12-23T03:40:00Z', '2026-12-23T03:38:00Z'), []);
    });
});

describe('renderReminder', () => {
    it('uses the invitee\'s time zone and booking links', () => {
        const day = renderReminder(dayBefore, { booking, signature: '<div>Rachel</div>', now: new Date('2026-12-22T04:31:00Z') });
        assert.equal(day.subject, 'Your call with Dr. Mehlman tomorrow');
        assert.match(day.html, /tomorrow at 10:30\sPM CST/);
        assert.match(day.html, /href="https:\/\/us05web\.zoom\.us\/j\/1\?pwd=a&amp;x=1"/);
        assert.match(day.html, /reschedulings\/abc/);
        assert.match(day.html, /Rachel/);
        const hour = renderReminder(hourBefore, { booking, now: new Date('2026-12-23T03:31:00Z') });
        assert.match(hour.subject, /^Dr\. Mehlman at 10:30 PM CST$/);
        assert.doesNotMatch(day.html + hour.html, /\{\{/);
    });

    it('copes with no link, a bad time zone and markup in the name', () => {
        const out = renderReminder(dayBefore, {
            booking: { ...booking, location: null, timezone: 'Nope/Zone', invitee_name: '<b>Eve</b>', raw_invitee: {} },
            now: new Date('2026-12-22T04:31:00Z')
        });
        assert.match(out.html, /calendar invite/);
        assert.match(out.html, /UTC/);
        assert.doesNotMatch(out.html, /<b>Eve/);
    });

    it('greets people by title or first name', () => {
        assert.equal(greetingName('Dr. Irvin Maldonado'), 'Dr. Maldonado');
        assert.equal(greetingName('Nikki Dixon'), 'Nikki');
        assert.equal(greetingName(''), 'there');
    });
});

describe('sendReminder', () => {
    function fakeDb({ claim = true, eaccount = 'rachel@m.org', blocked = false } = {}) {
        const updates = [];
        let deleted = false;
        return {
            updates,
            wasDeleted: () => deleted,
            async query(sql, params) {
                if (sql.includes('INSERT INTO pre_call_reminder_sends')) return { rows: claim ? [{ id: 1 }] : [] };
                if (sql.includes('UPDATE pre_call_reminder_sends')) { updates.push(params); return { rows: [] }; }
                if (sql.includes('DELETE FROM pre_call_reminder_sends')) { deleted = true; return { rows: [] }; }
                if (sql.includes('AS blocked')) return { rows: [{ blocked }] };
                if (sql.includes('lead_unsubscribed')) return { rows: [] };
                if (sql.includes('AS eaccount')) return { rows: eaccount ? [{ eaccount }] : [] };
                if (sql.includes('FROM email_accounts')) return { rows: [{ signature: '<div>Rachel</div>' }] };
                throw new Error(`unexpected query: ${sql}`);
            }
        };
    }
    const run = (db, send) => sendReminder({ booking, step: hourBefore, apiKey: 'k', now: new Date('2026-12-23T03:31:00Z'), db, send });

    it('sends to the invitee from the lead\'s inbox', async () => {
        const db = fakeDb();
        const calls = [];
        const result = await run(db, async (key, payload) => { calls.push(payload); return { status: 'success' }; });
        assert.equal(result.status, 'sent');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].eaccount, 'rachel@m.org');
        assert.equal(calls[0].to, 'nikki@school.edu');
        assert.equal(db.updates[0][1], 'sent');
    });

    it('never sends when the step is claimed, blocked, or has no inbox', async () => {
        const send = async () => assert.fail('should not send');
        assert.equal((await run(fakeDb({ claim: false }), send)).status, 'already_handled');
        assert.equal((await run(fakeDb({ blocked: true }), send)).reason, 'do_not_email');
        assert.equal((await run(fakeDb({ eaccount: null }), send)).reason, 'no_sending_account');
    });

    it('retries only a rate limit; an unanswered send is recorded as unknown', async () => {
        const fail = (instantlyStatus) => async () => { throw Object.assign(new Error('x'), { instantlyStatus }); };
        const limited = fakeDb();
        assert.equal((await run(limited, fail(429))).status, 'rate_limited');
        assert.equal(limited.wasDeleted(), true);
        assert.equal((await run(fakeDb(), fail(400))).status, 'failed');
        assert.equal((await run(fakeDb(), fail(502))).status, 'unknown');
        assert.equal((await run(fakeDb(), fail(undefined))).status, 'unknown');
    });
});

describe('sendInstantlyNewEmail', () => {
    const answer = async (t, status, body) => {
        const calls = [];
        t.mock.method(globalThis, 'fetch', async (url, init) => {
            calls.push({ url, body: JSON.parse(init.body) });
            return new Response(JSON.stringify(body), { status });
        });
        const result = await sendInstantlyNewEmail('k', { eaccount: 'a@b.c', to: 'z@y.x', subject: 'New', html: '<p>x</p>' })
            .then(() => 'sent', (error) => error.instantlyStatus ?? 'unknown');
        return { result, calls };
    };

    it('sends with no parent email', async (t) => {
        const { result, calls } = await answer(t, 200, { status: 'success' });
        assert.equal(result, 'sent');
        assert.match(calls[0].url, /\/api\/v2\/emails\/test$/);
        assert.deepEqual(calls[0].body, { eaccount: 'a@b.c', to_address_email_list: 'z@y.x', subject: 'New', body: { html: '<p>x</p>' } });
    });

    it('treats a 200 with an error as a failure', async (t) => {
        assert.equal((await answer(t, 200, { error: 'ACC_AUTH_ERROR' })).result, 400);
        t.mock.restoreAll();
        assert.equal((await answer(t, 200, { error: 'ACC_UNKNOWN_ERROR', send_outcome_unknown: true })).result, 'unknown');
        t.mock.restoreAll();
        assert.equal((await answer(t, 429, { message: 'slow down' })).result, 429);
    });
});
