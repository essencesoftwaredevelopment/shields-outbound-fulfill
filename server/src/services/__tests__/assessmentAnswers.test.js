import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAnswersPayload, recordAssessmentAnswers } from '../assessmentAnswers.js';
import { makeLeadCode } from '../assessmentLinks.js';

const SECRET = 'test-secret';
const NOW = new Date('2026-12-29T12:00:00Z');
const BODY = {
    sessionId: '3f0c9a52-1111-4222-8333-444455556666',
    lead: null,
    version: 'v4',
    event: 'completed',
    screen: 'report',
    answers: { share: '10-20' },
    email: ' Ada@Acme.com ',
    snapshot: { summary: [{ question: 'Share?', answer: '10 to 20%' }, { question: 'Owner?', answer: 'Me' }] },
    details: { route: 'call' },
    test: false,
    at: '2026-12-29T11:59:00Z'
};

test('parses a payload', () => {
    const parsed = parseAnswersPayload(BODY, { now: NOW });
    assert.equal(parsed.email, 'ada@acme.com');
    assert.equal(parsed.summary, 'Share?: 10 to 20%\nOwner?: Me');
    assert.deepEqual(parsed.details, { completed: { route: 'call' } });
    assert.equal(parsed.at.toISOString(), '2026-12-29T11:59:00.000Z');
    assert.deepEqual(parseAnswersPayload({ ...BODY, event: 'answered' }, { now: NOW }).details, {});
});

test('refuses bad payloads', () => {
    const status = (body) => {
        try { parseAnswersPayload(body, { now: NOW }); } catch (error) { return error.statusCode; }
        return null;
    };
    for (const body of [null, [], 'x', {}, { ...BODY, sessionId: 'a b' }, { ...BODY, sessionId: 7 }, { ...BODY, event: 'clicked' }]) {
        assert.equal(status(body), 400);
    }
    assert.equal(status({ ...BODY, answers: { a: 'x'.repeat(40_000) } }), 413);
});

test('strips markup and NUL bytes, and ignores a clock running ahead', () => {
    const parsed = parseAnswersPayload({
        ...BODY,
        answers: { a: 'x\u0000y' },
        email: 'not an email',
        snapshot: { summary: [{ question: 'Q', answer: '<img src=x onerror=alert(1)>' }] },
        at: '2099-01-01T00:00:00Z'
    }, { now: NOW });
    assert.equal(parsed.summary, 'Q: img src=x onerror=alert(1)');
    assert.deepEqual(parsed.answers, { a: 'x y' });
    assert.equal(parsed.email, null);
    assert.equal(parsed.at, NOW);
});

test('links by lead code first, then by email, always within the client', async () => {
    const run = async (body, found) => {
        const calls = [];
        const db = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: found(sql) ? [{ id: '1041' }] : [] }; } };
        await recordAssessmentAnswers(body, { agencyId: 'a', clientId: 2, db, secret: SECRET });
        const insert = calls.at(-1).params;
        return { contact: insert[3], by: insert[4], lookups: calls.length - 1 };
    };
    const lead = makeLeadCode(1041, SECRET);
    assert.deepEqual(await run({ ...BODY, lead }, () => true), { contact: '1041', by: 'link', lookups: 1 });
    assert.deepEqual(await run({ ...BODY, lead: '1041-aaaaaaaaaaaaaaaa' }, () => true), { contact: '1041', by: 'email', lookups: 1 });
    assert.deepEqual(await run({ ...BODY, lead }, () => false), { contact: null, by: null, lookups: 2 });
    assert.deepEqual(await run({ ...BODY, email: null }, () => true), { contact: null, by: null, lookups: 0 });
});
