/**
 * Opener lab spike: shared constants and paths. Nothing here calls an API.
 */
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(HERE, '..', '..', '..');

export const PATHS = Object.freeze({
    spike: HERE,
    prompts: path.join(HERE, 'prompts'),
    datasets: path.join(HERE, 'datasets'),
    // Outputs and cached inputs go under server/tmp (gitignored).
    out: path.join(SERVER_ROOT, 'tmp', 'opener-lab'),
    cache: path.join(SERVER_ROOT, 'tmp', 'opener-lab', 'cache')
});

// ESSENCE Retention: the agency whose agency_settings holds both an OpenAI
// and a Context.dev key (checked 2026-12-10).
export const DEFAULT_CLIENT_ID = '2';

export const OPENAI = Object.freeze({
    // Generator matches production (gpt-5-mini); the optimiser only makes a few calls, so it gets a stronger model.
    generatorModel: process.env.OPENER_LAB_GENERATOR_MODEL || 'gpt-5-mini',
    // One sentence from ~6k chars of context: reasoning is mostly cost and latency.
    generatorReasoningEffort: process.env.OPENER_LAB_GENERATOR_REASONING || 'minimal',
    optimizerModel: process.env.OPENER_LAB_OPTIMIZER_MODEL || 'gpt-6.1-terra',
    decisionsUrl: 'https://api.openai.com/v1/decisions',
    decisionsModel: process.env.OPENER_LAB_DECISIONS_MODEL || 'gpt-6-luna',
    // Requests in flight at once, shared across everything a script runs.
    concurrency: Number(process.env.OPENER_LAB_CONCURRENCY) || 50
});

export const CONTEXT_DEV = Object.freeze({
    scrapeUrl: 'https://api.context.dev/v1/web/scrape',
    defaultRpm: 120
});
