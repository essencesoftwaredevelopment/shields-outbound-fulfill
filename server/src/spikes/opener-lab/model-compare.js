#!/usr/bin/env node
/**
 * Opener lab: compare generation models on identical inputs.
 *
 * Each round has 25 (prompt, brand) pairs, 5 prompts x 5 brands, with identical
 * store information for every setting:
 *   round 5: the round-4 pairs (prompts/v4-*.md)
 *   round 6: prompts/v5-*.md on brands not yet on a labelled sheet, then others
 * Each setting writes 2 lines per pair, first attempt only, for the automatic
 * measures: instruction adherence, repeated openings, formulaic structures,
 * cost per 1,000 lines and latency.
 *
 * Labelling: 10 of the pairs (2 per prompt) get one line per setting that
 * passes the code checks (extra tries if both samples failed), shuffled into
 * a blind sheet with the model hidden. The sheet is labels-round<N>.csv, so
 * calibrate.js reads its labels like any other round.
 *
 * From server/:
 *   node src/spikes/opener-lab/model-compare.js --round 6              generate, measure, write the sheet
 *   node src/spikes/opener-lab/model-compare.js --round 6 --report     after labelling: pass rate per setting, this round and all rounds
 *   node src/spikes/opener-lab/model-compare.js --round 5 --remeasure  recompute the measures after a change to checks.js
 *
 * Outputs: tmp/opener-lab/model-compare/round<N>/{samples.jsonl, report.json},
 * tmp/opener-lab/calibration/{labels-round<N>.csv, key-round<N>.json}.
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { buildContext } from './context.js';
import { codeChecks, wordCount } from './checks.js';
import { generateLine, initOpenAI } from './generate.js';

const SETTINGS = [
    { id: 'gpt-5-mini/minimal', model: 'gpt-5-mini', reasoningEffort: 'minimal' },
    { id: 'gpt-5-mini/low', model: 'gpt-5-mini', reasoningEffort: 'low' },
    { id: 'gpt-5/medium', model: 'gpt-5', reasoningEffort: 'medium' },
    { id: 'gpt-6.1-terra/medium', model: 'gpt-6.1-terra', reasoningEffort: 'medium' }
];
const SAMPLES = 2;
const LABEL_PAIRS_PER_PROMPT = 2;
const EXTRA_TRIES = 2;
const ROUNDS = {
    5: { firstId: 126 },
    6: { firstId: 165, prompts: ['v5-reaction', 'v5-story', 'v5-detail', 'v5-unexpected', 'v5-examples'] }
};
const ROUND = Number(process.argv[process.argv.indexOf('--round') + 1]);
if (!process.argv.includes('--round') || !ROUNDS[ROUND]) {
    console.error(`Usage: model-compare.js --round <${Object.keys(ROUNDS).join('|')}> [--report | --remeasure]`);
    process.exit(2);
}
const FIRST_ID = ROUNDS[ROUND].firstId;
const BRANDS_PER_PROMPT = 5;
const PROMPT_WORD_LIMIT = 25; // the v4 prompts ask for under 25 words

const OUT_DIR = path.join(PATHS.out, 'model-compare', `round${ROUND}`);
const CAL_DIR = path.join(PATHS.out, 'calibration');
const log = (...a) => console.log('[opener-lab:model-compare]', ...a);
const limit = pLimit(OPENAI.concurrency);

// What the v4 prompts tell the model not to do, plus patterns the labeller called formulaic.
const STOCK_OPENER = /^(i\s+)?(really\s+|just\s+)?(love|loved|like|liked|appreciate|admire)\b/i;
const STATEMENT_THEN_QUESTION = /,\s*[^,?]*\?+\s*$/;
const EVALUATIVE_TAIL = /,\s*(that'?s|that is|it'?s|it|feels|makes|sounds|which|such|so)\b/i;
const AI_WORDS = /\b(genuinely|purposeful|purposefully|curated|curation|quietly|truly|resonates?|game[- ]changer|elevate[sd]?|seamless(ly)?|testament|thoughtful(ly)?|intentional(ly)?)\b/i;

function seededShuffle(arr, seed) {
    let a = [...seed].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 2654435761) >>> 0, 1779033703);
    const rand = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

const pct = (n, d) => +(n / Math.max(1, d)).toFixed(3);
const opener = (line) => line.toLowerCase().replace(/[^a-z' ]/g, ' ').trim().split(/\s+/).slice(0, 2).join(' ');
const quantile = (xs, q) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null;
};

async function generate(setting, prompt, context) {
    const started = Date.now();
    try {
        const r = await limit(() => generateLine(prompt, context, { model: setting.model, reasoningEffort: setting.reasoningEffort }));
        const checks = codeChecks(r.output);
        return { line: r.output?.opening_line?.trim() || null, checks, cost: r.cost, ms: Date.now() - started };
    } catch (err) {
        return { line: null, checks: { status: 'invalid', failures: ['error'] }, error: err.message, cost: { usd: 0 }, ms: Date.now() - started };
    }
}

function measure(samples) {
    const lines = samples.filter((s) => s.line);
    const openers = {};
    for (const s of lines) openers[opener(s.line)] = (openers[opener(s.line)] || 0) + 1;
    const failures = {};
    for (const s of samples) for (const f of s.checks.failures) failures[f.replace(/:\d+$/, '')] = (failures[f.replace(/:\d+$/, '')] || 0) + 1;
    const followsInstructions = (s) =>
        s.line && !s.checks.failures.length && wordCount(s.line) < PROMPT_WORD_LIMIT && !STOCK_OPENER.test(s.line);
    const usd = samples.reduce((t, s) => t + s.cost.usd, 0);
    const usable = samples.filter((s) => s.checks.status === 'line' && !s.checks.failures.length).length;
    return {
        samples: samples.length,
        errors: samples.filter((s) => s.error).length,
        nullRate: pct(samples.filter((s) => s.checks.status === 'null').length, samples.length),
        adherence: {
            passesCodeChecks: pct(usable, samples.length),
            followsAllInstructions: pct(samples.filter(followsInstructions).length, samples.length),
            emDash: pct(failures.em_dash || 0, samples.length),
            overPromptWordLimit: pct(lines.filter((s) => wordCount(s.line) >= PROMPT_WORD_LIMIT).length, lines.length),
            codeCheckFailures: failures
        },
        phrasing: {
            stockOpener: pct(lines.filter((s) => STOCK_OPENER.test(s.line)).length, lines.length),
            statementThenQuestion: pct(lines.filter((s) => STATEMENT_THEN_QUESTION.test(s.line)).length, lines.length),
            commaThenVerdict: pct(lines.filter((s) => EVALUATIVE_TAIL.test(s.line)).length, lines.length),
            aiWords: pct(lines.filter((s) => AI_WORDS.test(s.line)).length, lines.length),
            repeatedOpenerShare: pct(lines.filter((s) => openers[opener(s.line)] >= 3).length, lines.length),
            topOpeners: Object.entries(openers).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([o, n]) => `${o} (${n})`),
            meanWords: +(lines.reduce((t, s) => t + wordCount(s.line), 0) / Math.max(1, lines.length)).toFixed(1)
        },
        cost: {
            per1000LinesUsd: +((usd / samples.length) * 1000).toFixed(2),
            per1000UsableLinesUsd: +((usd / Math.max(1, usable)) * 1000).toFixed(2),
            meanReasoningTokens: Math.round(samples.reduce((t, s) => t + (s.cost.reasoning || 0), 0) / samples.length)
        },
        latencyMs: { p50: quantile(samples.map((s) => s.ms), 0.5), p90: quantile(samples.map((s) => s.ms), 0.9) }
    };
}

async function labelledRows(round) {
    const key = JSON.parse(await fs.readFile(path.join(CAL_DIR, `key-round${round}.json`), 'utf8'));
    const labels = parse(await fs.readFile(path.join(CAL_DIR, `labels-round${round}.csv`)), { columns: true, trim: true });
    const byId = new Map(labels.map((r) => [r.id, r]));
    return key.rows
        .map((r) => ({ ...r, pass: byId.get(r.id)?.pass }))
        .filter((r) => /^(y|n|yes|no|pass|fail)$/i.test(r.pass || ''));
}

function passRates(rows) {
    return Object.fromEntries(
        SETTINGS.map((s) => {
            const mine = rows.filter((r) => r.setting === s.id);
            const passed = mine.filter((r) => /^(y|yes|pass)$/i.test(r.pass));
            return [s.id, { labelled: mine.length, passed: passed.length, passRate: pct(passed.length, mine.length), passedIds: passed.map((r) => r.id) }];
        })
    );
}

async function report() {
    const out = passRates(await labelledRows(ROUND));
    const all = [];
    for (const r of Object.keys(ROUNDS)) all.push(...(await labelledRows(r).catch(() => [])));
    const combined = passRates(all);
    const prior = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'report.json'), 'utf8'));
    await fs.writeFile(path.join(OUT_DIR, 'report.json'), JSON.stringify({ ...prior, labels: out, labelsAllRounds: combined }, null, 2));
    log(`round ${ROUND}: ${JSON.stringify(out, null, 2)}`);
    log(`all rounds: ${JSON.stringify(combined, null, 2)}`);
}

/** Round 6+: 5 brands per prompt, brands with no labelled line first, tiers interleaved. */
async function freshPairs(prompts) {
    const split = JSON.parse(await fs.readFile(path.join(PATHS.datasets, 'split.json'), 'utf8'));
    const labelled = new Set();
    for (const f of await fs.readdir(CAL_DIR)) {
        if (f !== 'opener_calibration_labels.csv' && !/^labels-round\d+\.csv$/.test(f)) continue;
        for (const r of parse(await fs.readFile(path.join(CAL_DIR, f)), { columns: true, trim: true })) if (r.pass) labelled.add(r.domain);
    }
    const interleave = (entries, seed) => {
        const byTier = Object.fromEntries(['rich', 'medium', 'thin'].map((t) => [t, seededShuffle(entries.filter((e) => e.tier === t), `${seed}-${t}`)]));
        const out = [];
        while (Object.values(byTier).some((l) => l.length)) for (const t of ['rich', 'medium', 'thin', 'rich']) if (byTier[t].length) out.push(byTier[t].shift());
        return out;
    };
    const queue = [
        ...interleave(split.optimisation.filter((e) => !labelled.has(e.domain)), `model-compare-round${ROUND}`),
        ...interleave(split.optimisation.filter((e) => labelled.has(e.domain)), `model-compare-round${ROUND}-reuse`)
    ];
    log(`${split.optimisation.filter((e) => !labelled.has(e.domain)).length} optimisation brands have no labelled line yet`);
    return queue.slice(0, prompts.length * BRANDS_PER_PROMPT).map((e, i) => ({ prompt: prompts[i % prompts.length], domain: e.domain }));
}

/** Re-runs the code checks and measures on saved samples, after a change to checks.js. */
async function remeasure() {
    const samples = (await fs.readFile(path.join(OUT_DIR, 'samples.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const s of samples) if (!s.error) s.checks = codeChecks({ opening_line: s.line });
    const prior = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'report.json'), 'utf8'));
    prior.metrics = Object.fromEntries(SETTINGS.map((s) => [s.id, measure(samples.filter((x) => x.setting === s.id))]));
    await fs.writeFile(path.join(OUT_DIR, 'report.json'), JSON.stringify(prior, null, 2));
    return prior.metrics;
}

async function main() {
    if (process.argv.includes('--report')) return report();
    if (process.argv.includes('--remeasure')) return log(JSON.stringify(await remeasure(), null, 2));
    const keys = await resolveKeys({ client: DEFAULT_CLIENT_ID });
    await keys.close();
    if (!keys.openai) throw new Error('No OpenAI key resolved');
    initOpenAI(keys.openai);
    await fs.mkdir(OUT_DIR, { recursive: true });

    const pairs = ROUNDS[ROUND].prompts
        ? await freshPairs(ROUNDS[ROUND].prompts)
        : JSON.parse(await fs.readFile(path.join(CAL_DIR, 'key-round4.json'), 'utf8')).rows.map((r) => ({ prompt: r.prompt, domain: r.domain }));
    const prompts = {};
    const contexts = {};
    for (const p of pairs) {
        prompts[p.prompt] ??= await fs.readFile(path.join(PATHS.prompts, `${p.prompt}.md`), 'utf8');
        contexts[p.domain] ??= buildContext(JSON.parse(await fs.readFile(path.join(PATHS.cache, `${p.domain}.json`), 'utf8')));
    }

    // 1. Every setting, every pair, SAMPLES first attempts.
    log(`${SETTINGS.length} settings × ${pairs.length} pairs × ${SAMPLES} samples = ${SETTINGS.length * pairs.length * SAMPLES} generations`);
    const samples = await Promise.all(
        SETTINGS.flatMap((setting) =>
            pairs.flatMap((pair) =>
                Array.from({ length: SAMPLES }, async (_, sample) => ({
                    setting: setting.id,
                    ...pair,
                    sample,
                    ...(await generate(setting, prompts[pair.prompt], contexts[pair.domain]))
                }))
            )
        )
    );
    await fs.writeFile(path.join(OUT_DIR, 'samples.jsonl'), samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
    const metrics = Object.fromEntries(SETTINGS.map((s) => [s.id, measure(samples.filter((x) => x.setting === s.id))]));

    // 2. Blind sheet: 2 pairs per prompt, one usable line per setting.
    const promptNames = [...new Set(pairs.map((p) => p.prompt))];
    const labelPairs = promptNames.flatMap((name) => seededShuffle(pairs.filter((p) => p.prompt === name), `model-compare-${name}`).slice(0, LABEL_PAIRS_PER_PROMPT));
    if (await fs.stat(path.join(CAL_DIR, `labels-round${ROUND}.csv`)).then(() => true).catch(() => false)) {
        throw new Error(`labels-round${ROUND}.csv already exists; move it aside before regenerating`);
    }
    const missing = [];
    const rows = (
        await Promise.all(
            labelPairs.flatMap((pair) =>
                SETTINGS.map(async (setting) => {
                    const usable = (s) => s.checks.status === 'line' && !s.checks.failures.length;
                    let pick = samples.find((s) => s.setting === setting.id && s.prompt === pair.prompt && s.domain === pair.domain && usable(s));
                    for (let i = 0; !pick && i < EXTRA_TRIES; i++) {
                        const r = await generate(setting, prompts[pair.prompt], contexts[pair.domain]);
                        if (usable(r)) pick = r;
                    }
                    if (!pick) {
                        missing.push({ setting: setting.id, ...pair });
                        return null;
                    }
                    return { setting: setting.id, prompt: pair.prompt, domain: pair.domain, line: pick.line };
                })
            )
        )
    ).filter(Boolean);
    const shuffled = seededShuffle(rows, ROUND === 5 ? 'model-compare-order' : `model-compare-order-${ROUND}`);
    shuffled.forEach((r, i) => (r.id = `L${FIRST_ID + i}`));
    for (const r of shuffled) {
        const ctx = `# ${r.domain}\n\nWebsite: https://${r.domain}\n\nThis is exactly the store information the prompts saw.\n\n---\n\n${contexts[r.domain]}\n`;
        await fs.writeFile(path.join(CAL_DIR, 'context', `${r.domain}.md`), ctx);
    }
    await fs.writeFile(
        path.join(CAL_DIR, `labels-round${ROUND}.csv`),
        stringify(
            shuffled.map((r) => ({ id: r.id, domain: r.domain, website: `https://${r.domain}`, context_file: `context/${r.domain}.md`, opening_line: r.line, pass: '', feedback: '' })),
            { header: true }
        )
    );
    await fs.writeFile(path.join(CAL_DIR, `key-round${ROUND}.json`), JSON.stringify({ rows: shuffled, missing }, null, 2));

    const totalUsd = samples.reduce((t, s) => t + s.cost.usd, 0);
    await fs.writeFile(path.join(OUT_DIR, 'report.json'), JSON.stringify({ settings: SETTINGS, pairs: pairs.length, samplesPerPair: SAMPLES, metrics, sheet: { lines: shuffled.length, missing }, totalUsd: +totalUsd.toFixed(3) }, null, 2));
    log(JSON.stringify(metrics, null, 2));
    log(`Sheet: ${shuffled.length} lines (${missing.length} setting/pair slots had no usable line); spend $${totalUsd.toFixed(3)}`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
