import assert from 'node:assert/strict';
import test from 'node:test';
import {
    applyLeadToBookingBody,
    findAssessmentLead,
    publicBooking,
    publicLead
} from '../assessmentLead.js';
import {
    ASSESSMENT_URL,
    buildAssessmentUrl,
    makeLeadCode,
    pinAssessmentLinks,
    readLeadCode,
    unsignAssessmentLinks
} from '../assessmentLinks.js';
import { mapAnswersToEventQuestions, parseBookingBody } from '../calendlyBooking.js';
import { resolveTemplateVars, varsForDelivery } from '../followUpSender.js';
import { ESSENCE_RETENTION_AGENCY_ID } from '../resendScope.js';
import { env } from '../../config/env.js';

const SECRET = 'test-secret';
const CODE = makeLeadCode(1041, SECRET);
const LINK = `${ASSESSMENT_URL}?lead=${CODE}`;
const LEAD = { id: '1041', fullName: 'Ada King Lovelace', email: 'ada@acme.com', domain: 'acme.com' };

test('a code reads back to its contact id', () => {
    for (const id of [1, 1041, '1341417', '9007199254740993']) {
        assert.equal(readLeadCode(makeLeadCode(id, SECRET), SECRET), String(id));
    }
});

test('changed, foreign and malformed codes are refused', () => {
    assert.equal(readLeadCode(CODE.replace('1041', '1042'), SECRET), null);
    assert.equal(readLeadCode(CODE, 'other-secret'), null);
    for (const code of ['', null, undefined, 1041, '1041', '1041-', `0${CODE}`, `${CODE}x`, [CODE], { a: CODE }]) {
        assert.equal(readLeadCode(code, SECRET), null);
    }
});

test('without a secret there are no codes and links fall back to the plain page', () => {
    assert.equal(makeLeadCode(1041, ''), null);
    assert.equal(readLeadCode(CODE, ''), null);
    assert.equal(buildAssessmentUrl(1041, ''), ASSESSMENT_URL);
    assert.equal(buildAssessmentUrl(1041, SECRET), LINK);
});

test('findAssessmentLead: looks up by id within the client, and skips the db for a bad code', async () => {
    const calls = [];
    const db = {
        query: async (sql, params) => {
            calls.push(params);
            return { rows: params[1] === 2 ? [{ id: '1041', full_name: ' Ada King Lovelace ', email: 'ada@acme.com', domain: 'acme.com' }] : [] };
        }
    };
    assert.deepEqual(await findAssessmentLead(CODE, 2, { db, secret: SECRET }), LEAD);
    assert.equal(await findAssessmentLead(CODE, 3, { db, secret: SECRET }), null);
    assert.equal(await findAssessmentLead('1041-aaaaaaaaaaaaaaaa', 2, { db, secret: SECRET }), null);
    assert.deepEqual(calls, [['1041', 2], ['1041', 3]]);
});

test('the page never gets the email', () => {
    assert.deepEqual(publicLead(LEAD), { firstName: 'Ada', domain: 'acme.com' });
    assert.deepEqual(publicLead({ ...LEAD, fullName: '', domain: null }), { firstName: null, domain: null });
    const booking = publicBooking({
        status: 'active', startTime: 't', eventType: 'e', email: LEAD.email, name: LEAD.fullName, cancelUrl: 'c', questionsAndAnswers: [1]
    });
    assert.deepEqual(booking, { status: 'active', startTime: 't', eventType: 'e' });
});

test('a lead booking uses our details over anything sent', () => {
    const parsed = parseBookingBody(applyLeadToBookingBody({
        lead: CODE,
        startTime: '2026-12-29T14:00:00Z',
        timezone: 'America/Toronto',
        email: 'someone@else.com',
        name: 'Someone Else',
        invitee: { email: 'third@else.com', first_name: 'Third' },
        questionsAndAnswers: [{ question: 'Phone', answer: '+1 416 555 0100' }, { question: 'website', answer: 'else.com' }]
    }, LEAD));
    assert.equal(parsed.email, 'ada@acme.com');
    assert.equal(parsed.name, 'Ada King Lovelace');
    assert.equal(parsed.firstName, 'Ada');
    assert.equal(parsed.timezone, 'America/Toronto');
    assert.deepEqual(parsed.answers.map((a) => [a.question, a.answer]), [['Website', 'https://acme.com'], ['Phone', '+1 416 555 0100']]);
});

test('an extra question never shares a position with a real one', () => {
    const { questionsAndAnswers } = applyLeadToBookingBody({
        questionsAndAnswers: [{ question: 'Phone', answer: '1' }, { question: 'Revenue', answer: '2' }, { question: 'Assessment answers', answer: '3' }]
    }, LEAD);
    const mapped = mapAnswersToEventQuestions(questionsAndAnswers, ['Phone', 'Website', 'Revenue'].map((name, position) => ({ name, position, enabled: true })));
    assert.deepEqual(mapped.map((row) => [row.position, row.question]), [[0, 'Phone'], [1, 'Website'], [2, 'Revenue'], [3, 'Assessment answers']]);
});

test('a lead with no name on file can send one', () => {
    const body = { startTime: '2026-12-29T14:00:00Z', firstName: 'Ada' };
    assert.equal(parseBookingBody(applyLeadToBookingBody(body, { ...LEAD, fullName: '' })).name, 'Ada');
    assert.throws(() => parseBookingBody(applyLeadToBookingBody({ startTime: body.startTime }, { ...LEAD, fullName: '' })), /name is required/);
});

test('pinAssessmentLinks repairs a miscopied code and keeps punctuation', () => {
    const prompt = `Send this link: ${LINK}.`;
    assert.equal(pinAssessmentLinks(`See ${ASSESSMENT_URL}?lead=1041-wrong.`, prompt), `See ${LINK}.`);
    assert.equal(pinAssessmentLinks(`<a href="${ASSESSMENT_URL}">here</a>`, prompt), `<a href="${LINK}">here</a>`);
    assert.equal(pinAssessmentLinks(`See ${ASSESSMENT_URL}`, 'no link'), `See ${ASSESSMENT_URL}`);
    assert.equal(pinAssessmentLinks('https://essenceretention.com/booking', prompt), 'https://essenceretention.com/booking');
});

test('a colleague gets the plain page', () => {
    assert.equal(unsignAssessmentLinks(`<a href="${LINK}">x</a>`), `<a href="${ASSESSMENT_URL}">x</a>`);
    const next = varsForDelivery({ assessment_url: LINK }, { recipients: [{ email: 'b@acme.com', name: 'Bo Li' }] });
    assert.equal(next.assessment_url, ASSESSMENT_URL);
});

test('resolveTemplateVars: signed link for essence-retention only', async (t) => {
    const before = env.ASSESSMENT_LINK_SECRET;
    env.ASSESSMENT_LINK_SECRET = SECRET;
    t.after(() => { env.ASSESSMENT_LINK_SECRET = before; });
    const db = (agencyId, slug) => ({
        query: async (sql) => ({
            rows: sql.includes('FROM contacts') ? [{ full_name: 'Ada', email: 'ada@acme.com', agency_id: agencyId, client_slug: slug }] : []
        })
    });
    assert.equal((await resolveTemplateVars(db(ESSENCE_RETENTION_AGENCY_ID, 'essence-retention'), 1041, 1)).assessment_url, LINK);
    assert.equal((await resolveTemplateVars(db(ESSENCE_RETENTION_AGENCY_ID, 'other'), 1041, 1)).assessment_url, '');
    assert.equal((await resolveTemplateVars(db('another-agency', 'essence-retention'), 1041, 1)).assessment_url, '');
});
