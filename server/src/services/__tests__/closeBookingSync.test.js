import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bookingPhone, buildBookingNote, syncCloseBooking } from '../closeBookingSync.js';

const SETTINGS = { close_key: 'k', features: { closeLeads: true, closeClients: { ids: '2' } } };
const BOOKING = {
    email: 'Jane@acme.com',
    name: 'Jane Doe',
    eventName: 'Discovery Call',
    startTime: '2027-01-05T15:00:00Z',
    timezone: 'America/New_York',
    answers: [
        { question: 'Phone', answer: '+1 555-010-1234' },
        { question: 'Current D2C Revenue Per Month', answer: '$20k to $50k' }
    ]
};

function setup({ contacts = [], quiz = null, status = 'Potential', overrides = {} } = {}) {
    const calls = [];
    const record = (name, result) => async (...args) => { calls.push([name, ...args]); return result; };
    return {
        calls,
        names: () => calls.map((c) => c[0]),
        args: {
            agencyId: 'a1', clientId: 2, contact: { id: 7 }, booking: BOOKING, logger: () => {},
            db: { query: async () => ({ rows: quiz ? [{ summary: quiz }] : [] }) },
            deps: {
                getAgencySettings: async () => SETTINGS,
                syncCloseLeadForContact: record('sync', { status: 'exists', leadId: 'lead_1' }),
                linkOrCreateCloseLead: record('linkOrCreate', { status: 'created', leadId: 'lead_new' }),
                getCloseLead: async () => ({ id: 'lead_1', status_label: status, contacts }),
                createCloseContact: record('createContact', 'cont_new'),
                addPhoneToCloseContact: record('addPhone', true),
                createCloseNote: record('note', 'acti_1'),
                findCloseLeadStatusId: async (_key, label) => (label === 'Intro Call Booked' ? 'stat_booked' : null),
                setCloseLeadStatus: record('setStatus'),
                ...overrides
            }
        }
    };
}
const JANE = { id: 'cont_1', emails: [{ email: 'jane@acme.com' }] };

describe('syncCloseBooking', () => {
    it('adds the phone and a note with the form and quiz answers to the existing lead', async () => {
        const t = setup({ contacts: [JANE], quiz: 'How soon?: ASAP' });
        assert.deepEqual(await syncCloseBooking(t.args), { status: 'exists', leadId: 'lead_1' });
        assert.deepEqual(t.names(), ['sync', 'addPhone', 'setStatus', 'note']);
        assert.deepEqual(t.calls[1].slice(2), ['cont_1', '+1 555-010-1234', { first: true }]);
        assert.deepEqual(t.calls[2].slice(2), ['lead_1', 'stat_booked']);
        const note = t.calls[3][3];
        assert.match(note, /Meeting booked: Discovery Call/);
        assert.match(note, /5 Jan 2027.*10:00/);
        assert.match(note, /Revenue Per Month: \$20k to \$50k/);
        assert.match(note, /Klaviyo assessment answers:\nHow soon\?: ASAP/);
    });

    it('adds a colleague who booked as their own contact', async () => {
        const t = setup({ contacts: [{ id: 'cont_9', emails: [{ email: 'boss@acme.com' }] }] });
        await syncCloseBooking(t.args);
        assert.deepEqual(t.names(), ['sync', 'createContact', 'setStatus', 'note']);
        assert.equal(t.calls[1][3].email, 'jane@acme.com');
    });

    it('creates a lead for an unknown booker only when they left a phone number', async () => {
        const t = setup({ contacts: [JANE] });
        await syncCloseBooking({ ...t.args, contact: null });
        assert.equal(t.calls[0][0], 'linkOrCreate');
        assert.equal(t.calls[0][2].url, 'https://acme.com');
        assert.equal(t.calls[0][2].description, 'Meeting booked');

        const none = setup();
        const result = await syncCloseBooking({ ...none.args, contact: null, booking: { ...BOOKING, answers: [] } });
        assert.equal(result.status, 'skipped');
        assert.deepEqual(none.names(), []);
    });

    it('names an unknown free-mail booker after the person', async () => {
        const t = setup();
        await syncCloseBooking({ ...t.args, contact: null, booking: { ...BOOKING, email: 'jane@gmail.com' } });
        assert.equal(t.calls[0][2].name, 'Jane Doe');
        assert.equal(t.calls[0][2].url, null);
    });

    it('leaves the status of a client alone', async () => {
        const t = setup({ contacts: [JANE], status: 'Client' });
        await syncCloseBooking(t.args);
        assert.deepEqual(t.names(), ['sync', 'addPhone', 'note']);
    });

    it('does nothing for other clients', async () => {
        const t = setup();
        assert.deepEqual(await syncCloseBooking({ ...t.args, clientId: 33 }), { status: 'disabled' });
        assert.deepEqual(t.names(), []);
    });

    it('still writes the note when the phone fails, and never throws', async () => {
        const boom = async () => { throw new Error('boom'); };
        const t = setup({ contacts: [JANE], overrides: { addPhoneToCloseContact: boom } });
        assert.equal((await syncCloseBooking(t.args)).status, 'exists');
        assert.ok(t.names().includes('note'));
        const bad = setup({ contacts: [JANE], overrides: { createCloseNote: boom } });
        assert.equal((await syncCloseBooking(bad.args)).status, 'error');
    });
});

describe('booking note and phone', () => {
    it('does not repeat quiz answers the booking already carries', () => {
        const note = buildBookingNote({
            booking: { ...BOOKING, answers: [{ question: 'Klaviyo assessment answers', answer: 'A: 1\nB: 2' }] },
            quizSummary: 'A: 1\nB: 2'
        });
        assert.equal(note.match(/A: 1/g).length, 1);
    });

    it('ignores answers that are not a phone number', () => {
        assert.equal(bookingPhone([{ question: 'Phone', answer: 'n/a' }]), null);
        assert.equal(bookingPhone([{ question: 'Phone', answer: '+372 5657 3756' }]), '+372 5657 3756');
    });
});
