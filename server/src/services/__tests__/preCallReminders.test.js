import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildReminderPayload, dueSteps, greetingName, renderReminder, sendReminder } from '../preCallReminders.js';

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
        assert.match(day.text, /tomorrow at 10:30\sPM CST/);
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
        assert.match(out.text, /calendar invite/);
        assert.match(out.text, /UTC/);
        assert.doesNotMatch(out.html, /<b>Eve/);
    });

    it('greets people by title or first name', () => {
        assert.equal(greetingName('Dr. Irvin Maldonado'), 'Dr. Maldonado');
        assert.equal(greetingName('Nikki Dixon'), 'Nikki');
        assert.equal(greetingName(''), 'there');
    });
});

describe('sendReminder', () => {
    function fakeDb({ claim = true, thread = { eaccount: 'rachel@m.org', email_id: 'e1' }, blocked = false } = {}) {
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
                if (sql.includes('AS email_id')) return { rows: thread ? [thread] : [] };
                if (sql.includes('FROM email_accounts')) return { rows: [{ signature: '<div>Rachel</div>' }] };
                throw new Error(`unexpected query: ${sql}`);
            }
        };
    }
    const run = (db, send) => sendReminder({ booking, step: hourBefore, apiKey: 'k', now: new Date('2026-12-23T03:31:00Z'), db, send });

    it('sends to the invitee from the lead\'s inbox without the old thread', async () => {
        const db = fakeDb();
        const calls = [];
        const result = await run(db, async (key, payload) => { calls.push(payload); return { id: 'sent-1' }; });
        assert.equal(result.status, 'sent');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].eaccount, 'rachel@m.org');
        assert.equal(calls[0].reply_to_uuid, 'e1');
        assert.equal(calls[0].to_address_email_list, 'nikki@school.edu');
        assert.equal(calls[0].include_original_body, false);
        assert.equal(db.updates[0][1], 'sent');
    });

    it('never sends when the step is claimed, blocked, or has no inbox', async () => {
        const send = async () => assert.fail('should not send');
        assert.equal((await run(fakeDb({ claim: false }), send)).status, 'already_handled');
        assert.equal((await run(fakeDb({ blocked: true }), send)).reason, 'do_not_email');
        assert.equal((await run(fakeDb({ thread: null }), send)).reason, 'no_sending_account');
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

it('buildReminderPayload keeps the fresh subject', () => {
    const payload = buildReminderPayload({
        thread: { eaccount: 'a@b.c', email_id: 'e' },
        rendered: { subject: 'New', html: '<p>x</p>', text: 'x' },
        to: 'z@y.x'
    });
    assert.equal(payload.subject, 'New');
});
