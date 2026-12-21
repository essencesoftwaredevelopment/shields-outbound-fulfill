import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAiCreditsError, isOpenAiCreditsError } from '../openaiCredits.js';
import { runPersonalizationFromRows } from '../personalization/index.js';
import { runFounderFinder } from '../founderFinder.js';

// The body OpenAI sent on 2026-12-21, when job 1797875150758-gnxbir ran dry.
const NO_CREDITS = 'You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Stores serve a homepage; OpenAI answers `okCalls` times, then has no credits. */
function stubFetch(okCalls) {
    const calls = { openai: 0 };
    globalThis.fetch = async (input) => {
        const url = String(input?.url || input);
        if (new URL(url).hostname === 'api.openai.com') {
            calls.openai += 1;
            if (calls.openai > okCalls) return json(429, { error: { message: NO_CREDITS } });
            return json(200, {
                choices: [{ message: { content: JSON.stringify({
                    opening_line: 'Saw that you hand pour every candle in small batches in your Vermont barn.',
                    detail: 'hand poured'
                }) } }],
                usage: { prompt_tokens: 10, completion_tokens: 10 }
            });
        }
        return new Response(
            `<html><head><title>Barn Candles</title></head><body><h1>Hand poured candles</h1><p>${'We hand pour every candle in small batches in our Vermont barn. '.repeat(8)}</p></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
        );
    };
    return calls;
}

describe('isOpenAiCreditsError', () => {
    it('spots an empty balance', () => {
        assert.equal(isOpenAiCreditsError(Object.assign(new Error(`429 ${NO_CREDITS}`), { status: 429 })), true);
        assert.equal(isOpenAiCreditsError({ status: 429, code: 'insufficient_quota', message: '429' }), true);
        assert.equal(isOpenAiCreditsError(createOpenAiCreditsError('first lines')), true);
    });
    it('leaves an ordinary rate limit alone', () => {
        assert.equal(isOpenAiCreditsError({ status: 429, code: 'rate_limit_exceeded', message: '429 Rate limit reached for gpt-5-mini' }), false);
        assert.equal(isOpenAiCreditsError(null), false);
    });
});

describe('first lines when OpenAI runs out of credits', () => {
    const run = (saved, rows) => runPersonalizationFromRows({
        rows: Array.from({ length: rows }, (_, i) => ({ domain: `store${i}.com` })),
        apiKeys: { openai: 'test' },
        industry: 'ecom',
        siteOpeners: true,
        allLeads: true,
        concurrency: 1,
        onBatch: async (batch) => { saved.push(...batch); }
    });

    it('saves the finished lines, then throws the error that pauses the job', async () => {
        const calls = stubFetch(3);
        const saved = [];
        await assert.rejects(run(saved, 40), (err) => {
            assert.equal(err.code, 'CREDIT_EXHAUSTED');
            assert.match(err.message, /^OpenAI is out of credits/);
            return true;
        });
        assert.deepEqual(saved.map((r) => r.domain), ['store0.com', 'store1.com', 'store2.com']);
        // It stops at the first refusal (plus the SDK's own retries), not 37 more stores.
        assert.ok(calls.openai <= 6, `made ${calls.openai} OpenAI calls`);
    });

    it('finishes normally while there are credits', async () => {
        stubFetch(Infinity);
        const saved = [];
        const summary = await run(saved, 4);
        assert.equal(saved.length, 4);
        assert.equal(summary.processed, 4);
    });
});

describe('founder lookup when OpenAI runs out of credits', () => {
    it('stops without saving stores as "Not Found" or marking them done', async () => {
        stubFetch(0);
        const saved = [];
        const done = [];
        await assert.rejects(runFounderFinder({
            domains: ['store0.com', 'store1.com', 'store2.com'],
            loadSerperCache: async () => Object.fromEntries([0, 1, 2].map((i) => [`store${i}.com`, {
                organic: [{ title: 'Jane Doe, founder', link: 'https://example.com', snippet: 'Jane Doe founded the store' }]
            }])),
            saveSerperCache: async () => {},
            markDomainsDone: async (domains) => { done.push(...domains); },
            checkpoint: async () => {},
            apiKeys: { openai: 'test', serper: 'test' },
            log: () => {},
            onBatch: async (rows) => { saved.push(...rows); }
        }), { code: 'CREDIT_EXHAUSTED' });
        assert.deepEqual(saved, []);
        assert.deepEqual(done, []);
    });
});
