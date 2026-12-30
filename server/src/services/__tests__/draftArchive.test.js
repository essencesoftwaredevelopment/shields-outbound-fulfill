import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../../config/db.js';
import { archiveInterestedAutoResponderDraftByToken, parseArchiveRequest } from '../interestedAutoResponder.js';
import { resurfaceDueDrafts } from '../draftResurface.js';

const realQuery = pool.query;
afterEach(() => { pool.query = realQuery; });

const DRAFT = {
    id: 7, agency_id: 'a', client_id: 2, contact_id: 3, campaign_id: 4, instantly_campaign_id: 'camp',
    instantly_lead_id: 'lead', lead_email: 'x@y.com', client_instantly_key: 'key', status: 'pending_review'
};
const DAY = 24 * 60 * 60 * 1000;

async function archive(outcome, { resurfaceAt = null, labels = [{ label: 'Bad Fit', interest_status: -499 }], setStatus } = {}) {
    const updates = [];
    const statuses = [];
    let removed = 0;
    pool.query = async (sql, params) => {
        if (sql.includes('WHERE d.review_token = $1')) return { rows: [DRAFT] };
        updates.push({ sql, params });
        return { rows: [], rowCount: 1 };
    };
    const result = await archiveInterestedAutoResponderDraftByToken({ token: 't', outcome, resurfaceAt }, {
        setStatus: setStatus || (async (args) => { statuses.push(args); }),
        listLabels: async () => labels,
        removeFollowUps: async () => { removed += 1; }
    }).catch((error) => ({ error }));
    return { result, updates, statuses, removed };
}

test('each status choice sets that Instantly status, archives the draft and stops follow-ups', async () => {
    for (const [outcome, value] of [['bad_fit', -499], ['wrong_person', -2], ['not_interested', -1]]) {
        const { updates, statuses, removed } = await archive(outcome);
        assert.equal(statuses[0].interestValue, value);
        assert.match(updates[0].sql, /blocked_reason = 'archived'/);
        assert.equal(removed, 1);
    }
});

test('just archive leaves the lead alone', async () => {
    const { updates, statuses, removed } = await archive('none');
    assert.deepEqual([updates.length, statuses.length, removed], [1, 0, 0]);
});

test('the draft stays in review when Instantly refuses or has no Bad Fit label', async () => {
    const refused = await archive('not_interested', { setStatus: async () => { throw new Error('404'); } });
    assert.equal(refused.result.error.statusCode, 502);
    assert.equal(refused.updates.length, 0);
    const noLabel = await archive('bad_fit', { labels: [] });
    assert.equal(noLabel.result.error.statusCode, 400);
    assert.equal(noLabel.updates.length, 0);
});

test('follow up later snoozes the draft without touching the lead status', async () => {
    const at = new Date(Date.now() + 7 * DAY).toISOString();
    const { updates, statuses } = await archive('follow_up', { resurfaceAt: at });
    assert.match(updates[0].sql, /status = 'snoozed'/);
    assert.deepEqual(updates[0].params, [7, at]);
    assert.equal(statuses.length, 0);
});

test('bad archive requests are refused', () => {
    const now = Date.now();
    for (const request of [
        {}, { outcome: 'won' }, { outcome: 'follow_up' }, { outcome: 'follow_up', resurfaceAt: 'soon' },
        { outcome: 'follow_up', resurfaceAt: new Date(now - DAY).toISOString() },
        { outcome: 'follow_up', resurfaceAt: new Date(now + 400 * DAY).toISOString() }
    ]) assert.throws(() => parseArchiveRequest(request, now), { statusCode: 400 });
});

test('only drafts that came back are pushed, and a failed push does not stop the rest', async () => {
    const pushed = [];
    const row = (id, status) => ({ id, status, contact_id: null, lead_email: `${id}@x.com`, review_token: 't', ntfy_topic: 'topic' });
    await resurfaceDueDrafts({
        db: { query: async (sql) => ({ rows: sql.includes('WITH due') ? [row(1, 'pending_review'), row(2, 'cancelled'), row(3, 'pending_review')] : [] }) },
        notify: async (_topic, args) => {
            pushed.push(args.leadEmail);
            assert.equal(args.isResurfaced, true);
            if (pushed.length === 1) throw new Error('ntfy down');
        },
        logger: () => {}
    });
    assert.deepEqual(pushed, ['1@x.com', '3@x.com']);
});
