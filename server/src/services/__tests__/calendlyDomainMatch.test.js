import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { pool } from '../../config/db.js';
import { calendlyDomainMatchMode } from '../db/agencySettings.js';
import { companyEmailDomain } from '../../utils/domain.js';
import {
    buildTimelineFingerprint,
    buildTimelineMessage,
    resolveBookingContacts
} from '../calendlyWebhook.js';

afterEach(() => mock.restoreAll());

/** Answers pool.query by which table the SQL reads; records every call. */
function stubDb({ exact = [], settings = null, byDomain = [], byForward = [] }) {
    const calls = [];
    mock.method(pool, 'query', async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes('FROM agency_settings')) return { rows: settings ? [settings] : [] };
        if (sql.includes('SPLIT_PART')) return { rows: byDomain };
        if (sql.includes('forward_to')) return { rows: byForward };
        return { rows: exact };
    });
    return calls;
}

const SCOPE = { agencyId: 'agency-1', clientId: 33 };
const ON = { features: { calendlyDomainMatch: { ids: '33' } } };

describe('companyEmailDomain', () => {
    it('returns company domains and drops free mail', () => {
        assert.equal(companyEmailDomain('Jane@URMC.Rochester.edu'), 'urmc.rochester.edu');
        assert.equal(companyEmailDomain('jane@gmail.com'), '');
        assert.equal(companyEmailDomain('jane@icloud.com'), '');
        assert.equal(companyEmailDomain('not-an-email'), '');
        assert.equal(companyEmailDomain(null), '');
    });
});

describe('calendlyDomainMatchMode', () => {
    const mode = (calendlyDomainMatch, clientId) => calendlyDomainMatchMode({ features: { calendlyDomainMatch } }, clientId);
    it('is off unless the client is listed', () => {
        assert.equal(calendlyDomainMatchMode(null, 33), null);
        assert.equal(mode(undefined, 33), null);
        assert.equal(mode({ ids: '', interestedIds: '' }, 33), null);
        assert.equal(mode({ ids: '2, 33' }, 33), 'all');
        assert.equal(mode({ ids: '33' }, 2), null);
        assert.equal(mode({ ids: '33', interestedIds: '2' }, 2), 'interested');
        assert.equal(mode({ ids: '33', interestedIds: '2' }, 33), 'all');
    });
});

describe('resolveBookingContacts', () => {
    it('uses only the exact email match in all-leads mode', async () => {
        const calls = stubDb({ exact: [{ id: 1 }], settings: ON, byDomain: [{ id: 2 }] });
        const result = await resolveBookingContacts('lead@urmc.rochester.edu', SCOPE);
        assert.deepEqual(result, { contacts: [{ id: 1 }], matchedBy: 'email' });
        assert.ok(!calls.some((c) => c.sql.includes('SPLIT_PART')));
    });

    it('falls back to every lead at the domain for an enabled client', async () => {
        const calls = stubDb({ settings: ON, byDomain: [{ id: 2 }, { id: 3 }] });
        const result = await resolveBookingContacts('colleague@urmc.rochester.edu', SCOPE);
        assert.deepEqual(result, { contacts: [{ id: 2 }, { id: 3 }], matchedBy: 'domain' });
        const domainCall = calls.find((c) => c.sql.includes('SPLIT_PART'));
        assert.deepEqual(domainCall.params.slice(0, 2), [33, 'urmc.rochester.edu']);
    });

    it('puts a referred colleague\'s booking on the lead who referred us, before any domain match', async () => {
        const calls = stubDb({ settings: ON, byDomain: [{ id: 2 }, { id: 3 }], byForward: [{ id: 4 }] });
        const result = await resolveBookingContacts('imaldonado@sanjuanbautista.edu', SCOPE);
        assert.deepEqual(result, { contacts: [{ id: 4 }], matchedBy: 'forward' });
        const forwardCall = calls.find((c) => c.sql.includes('forward_to'));
        assert.deepEqual(forwardCall.params.slice(0, 3), ['agency-1', 'imaldonado@sanjuanbautista.edu', 33]);
        assert.ok(!calls.some((c) => c.sql.includes('SPLIT_PART')));
    });

    it('matches a referred colleague even when same-domain matching is off', async () => {
        stubDb({ settings: null, byForward: [{ id: 4 }] });
        const result = await resolveBookingContacts('dean@school.edu', { agencyId: 'agency-1', clientId: 2 });
        assert.deepEqual(result, { contacts: [{ id: 4 }], matchedBy: 'forward' });
    });

    it('does not match by domain when the client is not enabled', async () => {
        const calls = stubDb({ settings: { features: { calendlyDomainMatch: { ids: '2' } } }, byDomain: [{ id: 2 }] });
        const result = await resolveBookingContacts('colleague@urmc.rochester.edu', SCOPE);
        assert.deepEqual(result, { contacts: [], matchedBy: null });
        assert.ok(!calls.some((c) => c.sql.includes('SPLIT_PART')));
    });

    it('never matches free-mail domains', async () => {
        const calls = stubDb({ settings: ON, byDomain: [{ id: 2 }] });
        const result = await resolveBookingContacts('someone@gmail.com', SCOPE);
        assert.deepEqual(result, { contacts: [], matchedBy: null });
        assert.ok(!calls.some((c) => c.sql.includes('SPLIT_PART')));
    });

    it('needs a known client (the global webhook URL has none)', async () => {
        const calls = stubDb({ settings: ON, byDomain: [{ id: 2 }] });
        const result = await resolveBookingContacts('colleague@urmc.rochester.edu', {});
        assert.deepEqual(result, { contacts: [], matchedBy: null });
        assert.equal(calls.length, 1);
    });
});

describe('resolveBookingContacts, interested leads only', () => {
    const ER = { agencyId: 'agency-1', clientId: 2 };
    const settings = { features: { calendlyDomainMatch: { ids: '33', interestedIds: '2' } } };

    it('puts a colleague\'s booking on the interested lead at the domain', async () => {
        const calls = stubDb({ settings, byDomain: [{ id: 5 }] });
        const result = await resolveBookingContacts('benjamin@shop.com', ER);
        assert.deepEqual(result, { contacts: [{ id: 5 }], matchedBy: 'domain' });
        assert.ok(calls.find((c) => c.sql.includes('SPLIT_PART')).sql.includes("'lead_interested'"));
    });

    it('also marks the interested colleague when the booker is a lead, without repeating the booker', async () => {
        stubDb({ settings, exact: [{ id: 1 }], byDomain: [{ id: 1 }, { id: 5 }] });
        const result = await resolveBookingContacts('benjamin@shop.com', ER);
        assert.deepEqual(result, { contacts: [{ id: 1 }, { id: 5, matchedBy: 'domain' }], matchedBy: 'email' });
    });

    it('does not filter on interest for all-leads clients', async () => {
        const calls = stubDb({ settings, byDomain: [{ id: 5 }] });
        await resolveBookingContacts('a@shop.com', SCOPE);
        assert.ok(!calls.find((c) => c.sql.includes('SPLIT_PART')).sql.includes("'lead_interested'"));
    });

    it('never matches free-mail domains', async () => {
        const calls = stubDb({ settings, byDomain: [{ id: 5 }] });
        assert.deepEqual(await resolveBookingContacts('ben@gmail.com', ER), { contacts: [], matchedBy: null });
        assert.ok(!calls.some((c) => c.sql.includes('SPLIT_PART')));
    });
});

describe('timeline fingerprint and message', () => {
    const base = {
        inviteeUri: 'https://api.calendly.com/scheduled_events/E/invitees/INV1',
        email: 'colleague@urmc.rochester.edu',
        startTime: '2026-12-15T15:00:00Z',
        timelineEventType: 'lead_meeting_booked'
    };

    it('gives each same-domain lead its own fingerprint and keeps the exact-match one unchanged', () => {
        const exact = buildTimelineFingerprint(base);
        assert.equal(exact, buildTimelineFingerprint({ ...base, contactId: null }));
        const a = buildTimelineFingerprint({ ...base, contactId: 2 });
        const b = buildTimelineFingerprint({ ...base, contactId: 3 });
        assert.notEqual(a, b);
        assert.notEqual(a, exact);
        assert.equal(a, buildTimelineFingerprint({ ...base, contactId: 2 }));
    });

    it('says who booked when it was a colleague', () => {
        assert.equal(
            buildTimelineMessage({ inviteeName: 'Sam Lee', eventName: 'Intro call', timelineEventType: 'lead_meeting_booked', sameDomainEmail: base.email }),
            'Sam Lee (colleague@urmc.rochester.edu), same organization, booked: Intro call'
        );
        assert.equal(
            buildTimelineMessage({ inviteeName: 'Sam Lee', eventName: 'Intro call', timelineEventType: 'lead_meeting_booked' }),
            'Sam Lee booked: Intro call'
        );
    });
});
