import { qualifyStore, homepageScraper, retryRateLimitedScrape } from '../../services/storeQualification.js';
import { CONTEXT_DEV_DEFAULT_RPM } from '../../services/metaAds.js';
import {
    listQualifyWork,
    loadDomainQualification,
    saveQualifyResults,
    gateUnqualifiedJobDomains,
    incrementQualifyStats
} from '../../services/db/storeQualification.js';
import { runWithProviderLimit } from '../postgresRateLimit.js';
import { assertJobActive, setJobActivity } from '../persist.js';
import { createStageLogger } from '../stageProgress.js';
import { storeQualifyEnabled } from '../storeQualifyOptions.js';

function parsePositiveInt(value, fallback) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Stores in flight per batch. Kept low on purpose: in the Dec 2026 fetch spike
 * an instance fetching hundreds of stores at once got its egress IP blocked
 * (25% usable), while 50–100 in flight stayed clean (93%).
 */
const CONCURRENCY = parsePositiveInt(process.env.STORE_QUALIFY_CONCURRENCY, 10);
/** Stores started per minute across every batch of the agency (Postgres rate gate). */
const STORES_PER_MINUTE = parsePositiveInt(process.env.STORE_QUALIFY_RPM, 600);
/** A verdict younger than this is reused instead of fetching the store again. */
const REUSE_DAYS = parsePositiveInt(process.env.STORE_QUALIFY_REUSE_DAYS, 90);
/** Qualified at or above this probability. */
const THRESHOLD = (() => {
    const value = Number.parseFloat(process.env.STORE_QUALIFY_THRESHOLD);
    return Number.isFinite(value) && value > 0 && value < 1 ? value : 0.5;
})();
const FLUSH_EVERY = 20;

function isFresh(row) {
    if (!row?.checked_at || row.qualified == null || row.error) return false;
    const age = Date.now() - new Date(row.checked_at).getTime();
    return age >= 0 && age < REUSE_DAYS * 24 * 60 * 60 * 1000;
}

function missingKeyError() {
    const err = new Error('Store qualification needs an OpenAI API key. Add it in the API Vault, then resume the job.');
    err.code = 'MISSING_API_KEY';
    return err;
}

/** Stats delta for a list of saved results. */
function tally(results) {
    const fresh = results.filter((r) => r.status === 'checked');
    const judged = results.filter((r) => r.status === 'checked' || r.status === 'reused');
    const errors = results.filter((r) => r.status === 'error');
    return {
        checked: fresh.length,
        reused: results.filter((r) => r.status === 'reused').length,
        qualified: judged.filter((r) => r.qualified === true).length,
        notQualified: judged.filter((r) => r.qualified === false).length,
        errors: errors.length,
        fromProducts: fresh.filter((r) => r.source === 'products').length,
        fromHomepage: fresh.filter((r) => r.source === 'homepage').length,
        fromContextDev: fresh.filter((r) => r.source === 'contextdev').length,
        rateLimited: results.reduce((sum, r) => sum + (r.rateLimited || 0), 0),
        credits: results.reduce((sum, r) => sum + (r.credits || 0), 0),
        lastError: errors.map((r) => r.error).pop() || null
    };
}

/**
 * Judge one batch of stores, then skip the ones that are not direct-to-consumer
 * online stores. Idempotent: domains this job already handled drop out, so step
 * retries and resumes only do what's left. A store that could not be read or
 * judged is never skipped.
 *
 * @param {import('../context.js').EnrichmentContext} ctx
 * @param {string[]} batchDomains
 * @param {{ batchIndex?: number }} [batchOpts]
 */
export async function runQualifyBatch(ctx, batchDomains, batchOpts = {}) {
    if (!storeQualifyEnabled(ctx.options)) return { skipped: true };

    const openaiKey = String(ctx.apiKeys?.openai || '').trim();
    if (!openaiKey) throw missingKeyError();
    const contextDevKey = String(ctx.apiKeys?.contextDev || '').trim();
    const contextDevRpm = Number(ctx.options?.rateLimits?.contextdev) || CONTEXT_DEV_DEFAULT_RPM;

    const batchIndex = batchOpts.batchIndex ?? 0;
    const log = createStageLogger(ctx, 'storeQualify', { label: 'qualify', batchIndex });
    const stats = { ...tally([]), gated: 0 };
    const add = (delta) => {
        for (const [key, value] of Object.entries(delta)) {
            if (key === 'lastError') stats.lastError = value || stats.lastError;
            else stats[key] += value;
        }
    };

    const todo = await listQualifyWork(ctx.jobId, batchDomains);
    if (todo.length) {
        await setJobActivity(ctx.jobId, ctx.agencyId, `Qualifying stores (${todo.length} domains)…`);

        const stored = await loadDomainQualification(ctx.agencyId, todo);
        const pending = [];
        const reused = [];
        for (const domain of todo) {
            const row = stored.get(domain);
            if (isFresh(row)) reused.push({ domain, status: 'reused', qualified: row.qualified });
            else pending.push(domain);
        }
        if (reused.length) {
            await saveQualifyResults({ agencyId: ctx.agencyId, jobId: ctx.jobId, results: reused });
            const delta = tally(reused);
            await incrementQualifyStats(ctx.jobId, ctx.agencyId, delta);
            add(delta);
        }

        // Context.dev fallback. A bad key or an empty balance turns it off for
        // the rest of the batch: those stores end "unknown", the job carries on.
        let scrapeDown = !contextDevKey;
        const rawScrape = contextDevKey ? homepageScraper(contextDevKey) : null;
        const scrape = async (url) => {
            if (scrapeDown) throw Object.assign(new Error('Context.dev fallback is off'), { code: 'off' });
            try {
                // Each try goes through our own gate again, so retries count towards the pace.
                return await retryRateLimitedScrape(() =>
                    runWithProviderLimit(ctx.agencyId, 'contextdev', () => rawScrape(url), { customRpm: contextDevRpm })
                );
            } catch (err) {
                if (err?.fatal) {
                    scrapeDown = true;
                    log(`Context.dev fallback stopped: ${err.message}`);
                }
                throw err;
            }
        };

        let buffer = [];
        let flushChain = Promise.resolve();
        const flush = () => {
            const results = buffer;
            buffer = [];
            if (!results.length) return flushChain;
            const delta = tally(results);
            flushChain = flushChain.then(async () => {
                await saveQualifyResults({ agencyId: ctx.agencyId, jobId: ctx.jobId, results });
                await incrementQualifyStats(ctx.jobId, ctx.agencyId, delta);
            });
            add(delta);
            return flushChain;
        };

        let fatal = null;
        let next = 0;
        let done = 0;

        const worker = async () => {
            while (!fatal && next < pending.length) {
                const domain = pending[next];
                next += 1;
                try {
                    // Our own gate timing out throws, so the step retries the
                    // domain (it stays unhandled) rather than marking it failed.
                    const result = await runWithProviderLimit(
                        ctx.agencyId,
                        'storefetch',
                        () => qualifyStore(domain, { openaiKey, threshold: THRESHOLD, scrape: scrapeDown ? null : scrape }),
                        { customRpm: STORES_PER_MINUTE }
                    );
                    buffer.push(result);
                } catch (err) {
                    fatal = fatal || err;
                    return;
                }
                done += 1;
                if (buffer.length >= FLUSH_EVERY) await flush();
                if (done % 20 === 0) {
                    log(`qualified ${done}/${pending.length}`);
                    await assertJobActive(ctx.jobId, ctx.agencyId).catch((err) => {
                        fatal = fatal || err;
                    });
                }
            }
        };

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));
        await flush();
        if (fatal) throw fatal;
        log(
            `done: ${stats.qualified} qualified, ${stats.notQualified} not, ${stats.errors} unknown`
            + ` (products ${stats.fromProducts}, homepage ${stats.fromHomepage}, Context.dev ${stats.fromContextDev},`
            + ` reused ${stats.reused}; ${stats.rateLimited} rate-limit waits)`
        );
    }

    stats.gated = await gateUnqualifiedJobDomains({ agencyId: ctx.agencyId, jobId: ctx.jobId, domains: batchDomains });
    if (stats.gated) {
        await incrementQualifyStats(ctx.jobId, ctx.agencyId, { gated: stats.gated });
        log(`skipped ${stats.gated} stores that are not direct-to-consumer stores`);
    }
    return stats;
}
