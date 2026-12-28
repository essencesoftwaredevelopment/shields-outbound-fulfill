import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../../config/db.js';
import {
    createInterestedAutoResponderDraftFromEvent,
    maybeCreatePostAutoresponderFollowUpDraft,
    WAIT_FOR_INTEREST_UPDATE
} from '../interestedAutoResponder.js';

const realQuery = pool.query;
const realConnect = pool.connect;
afterEach(() => {
    pool.query = realQuery;
    pool.connect = realConnect;
});

/** Runs the second-reply check against canned rows. Reaching pool.connect means a draft is being created. */
async function run({ status = 51, warmValue = 51, laterDraft = false, newerReply = false, ...args } = {}) {
    const logs = [];
    let draftStarted = false;
    pool.query = async (sql) => {
        if (sql.includes('has_prior_autoresponder')) return { rows: [{ has_prior_autoresponder: true }] };
        if (sql.includes('has_later_draft')) return { rows: [{ has_later_draft: laterDraft, has_newer_reply: newerReply }] };
        if (sql.includes('warm_follow_up_interest_value')) {
            return { rows: [{ warm_follow_up_interest_value: warmValue, interest_status: status }] };
        }
        if (sql.includes('message_text')) return { rows: [{ id: 9, message_text: 'What would this cost us per month?', reply_category: 'other' }] };
        return { rows: [], rowCount: 0 };
    };
    pool.connect = async () => {
        draftStarted = true;
        throw new Error('stop before drafting');
    };
    const result = await maybeCreatePostAutoresponderFollowUpDraft({
        agencyId: 'agency', clientId: 1, campaignId: 2, contactId: 3, replyEventId: 9,
        logger: (line) => logs.push(line), ...args
    }).catch((error) => ({ reason: error.message }));
    return { reason: result.reason, draftStarted, logs };
}

test('a warm lead waits first, then gets a draft', async () => {
    const first = await run();
    assert.equal(first.reason, WAIT_FOR_INTEREST_UPDATE);
    assert.equal(first.draftStarted, false);
    assert.equal((await run({ afterInterestWait: true })).draftStarted, true);
});

test('an interested lead is drafted without waiting', async () => {
    assert.equal((await run({ status: 1 })).draftStarted, true);
});

test('no second draft when one was created since the reply, or a newer reply arrived', async () => {
    const later = await run({ afterInterestWait: true, laterDraft: true });
    assert.deepEqual([later.reason, later.draftStarted], ['draft_created_since_reply', false]);
    const newer = await run({ afterInterestWait: true, newerReply: true });
    assert.deepEqual([newer.reason, newer.draftStarted], ['newer_reply_exists', false]);
});

test('booked, closed, not interested and unconfigured leads get no draft, and the skip is logged', async () => {
    for (const args of [{ status: 2 }, { status: 3 }, { status: 4 }, { status: -1 }, { status: -2 }, { status: null }, { warmValue: null }, { warmValue: 60 }]) {
        const result = await run({ ...args, afterInterestWait: true });
        assert.equal(result.draftStarted, false, JSON.stringify(args));
        assert.match(result.logs.join(), /replyEvent=9 reason=ineligible_reply_category status=/);
    }
});

test('a late interested event drafts only when the reply has no draft yet', async () => {
    for (const drafted of [true, false]) {
        let draftStarted = false;
        pool.query = async (sql) => ({ rows: sql.includes('latest_reply_drafted') ? [{ latest_reply_drafted: drafted }] : [] });
        pool.connect = async () => {
            draftStarted = true;
            throw new Error('stop before drafting');
        };
        const result = await createInterestedAutoResponderDraftFromEvent({
            agencyId: 'agency', clientId: 1, campaignId: 2, contactId: 3, sourceEventId: 10
        }).catch((error) => ({ reason: error.message }));
        assert.equal(draftStarted, !drafted);
        if (drafted) assert.equal(result.reason, 'latest_reply_already_drafted');
    }
});
