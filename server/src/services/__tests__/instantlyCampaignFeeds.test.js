import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LIST_STATS_STALE_MS, estimateFootprint, listStatsNeedRefresh, plannedCapacity, summarizeListStates } from '../instantlyCampaignFeeds.js';
import { detectRefillIssues } from '../instantlyRefillAlerts.js';

const threeSteps = { steps: [{}, {}, {}] };

describe('plannedCapacity', () => {
    it('takes the lower of the new-lead cap and the daily limit over the steps', () => {
        // 2027 Jan BOF as drafted on 2026-12-21: 12,600/day over 3 steps, cap 4,200.
        assert.deepEqual(
            plannedCapacity({ daily_limit: 12600, daily_max_leads: 4200, sequences: [threeSteps] }),
            { newLeadsPerDay: 4200, sendsPerDay: 12600, inboxes: null, steps: 3, limitedBy: 'daily_max_leads', planned: true }
        );
        assert.equal(plannedCapacity({ daily_limit: 9000, daily_max_leads: 4200, sequences: [threeSteps] }).newLeadsPerDay, 3000);
        assert.equal(plannedCapacity({ daily_limit: 9000, daily_max_leads: 4200, sequences: [threeSteps] }).limitedBy, 'campaign_daily_limit');
    });

    it('uses whichever limit is set, and is null with neither', () => {
        assert.equal(plannedCapacity({ daily_max_leads: 500, sequences: [] }).newLeadsPerDay, 500);
        assert.equal(plannedCapacity({ daily_limit: 900, sequences: [threeSteps] }).newLeadsPerDay, 300);
        assert.equal(plannedCapacity({ daily_limit: 900 }), null);
        assert.equal(plannedCapacity({}), null);
    });
});

describe('estimateFootprint', () => {
    it('counts backlog, steps and the cleanup delay in sending days', () => {
        // 4,200/day × (1 + 3 + 3×5/7) ≈ 25,800
        assert.equal(estimateFootprint({ newLeadsPerDay: 4200, backlogDays: 1, steps: 3, cleanupEnabled: true, cleanupDays: 3 }), 25800);
        // Current ER settings: 2-day backlog, 7-day cleanup → 4,200 × 10 = 42,000
        assert.equal(estimateFootprint({ newLeadsPerDay: 4200, backlogDays: 2, steps: 3, cleanupEnabled: true, cleanupDays: 7 }), 42000);
    });

    it('is null when cleanup is off and 0 without a pace', () => {
        assert.equal(estimateFootprint({ newLeadsPerDay: 4200, backlogDays: 1, steps: 3, cleanupEnabled: false, cleanupDays: 7 }), null);
        assert.equal(estimateFootprint({ newLeadsPerDay: 0, backlogDays: 1, steps: 3, cleanupEnabled: true, cleanupDays: 7 }), 0);
    });
});

describe('summarizeListStates', () => {
    it('rolls member states up into sent / ready / skipped', () => {
        const out = summarizeListStates([
            { state: 'ready', n: 100 },
            { state: 'in_instantly', n: 40 },
            { state: 'finished', n: 10 },
            { state: 'busy', n: 5 },
            { state: 'same_company', n: 3 },
            { state: 'blocked', n: 2 },
            { state: 'no_valid_email', n: 1 },
            { state: 'not_ready', n: 4 },
            { state: 'something_else', n: 99 }
        ]);
        assert.equal(out.total, 165);
        assert.equal(out.ready, 100);
        assert.equal(out.sent, 50);
        assert.equal(out.busy, 5);
        assert.equal(out.skipped, 10);
        assert.deepEqual(out.skippedBreakdown, { sameCompany: 3, blocked: 2, noValidEmail: 1, notReady: 4 });
    });
});

describe('detectRefillIssues for a lead list', () => {
    it('talks about the list, not the lead bank', () => {
        const issues = detectRefillIssues({
            status: 'completed',
            summary: { need: 1000, added: 100, candidates: 100, backlog: 0, capacity: { newLeadsPerDay: 4200 }, poolLeft: 0 },
            source: 'list'
        });
        const exhausted = issues.find((i) => i.key === 'pool_exhausted');
        assert.equal(exhausted.headline, 'Lead list ran out of leads to send');
        assert.match(exhausted.fix, /next list on the Sending tab/);
        assert.match(issues.find((i) => i.key === 'pool_low').headline, /^Lead list down to/);
    });
});

describe('listStatsNeedRefresh', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    const recent = new Date(now - 60_000).toISOString();
    it('recounts when missing, for another list, or stale', () => {
        assert.equal(listStatsNeedRefresh({ listId: 14, stats: null, statsAt: null }, now), true);
        assert.equal(listStatsNeedRefresh({ listId: 14, stats: { listId: 6 }, statsAt: recent }, now), true);
        assert.equal(listStatsNeedRefresh({ listId: 14, stats: { listId: 14 }, statsAt: new Date(now - LIST_STATS_STALE_MS - 1).toISOString() }, now), true);
    });
    it('keeps fresh counts, and has nothing to count without a list', () => {
        assert.equal(listStatsNeedRefresh({ listId: 14, stats: { listId: 14 }, statsAt: recent }, now), false);
        assert.equal(listStatsNeedRefresh({ listId: null, stats: null, statsAt: null }, now), false);
    });
});
