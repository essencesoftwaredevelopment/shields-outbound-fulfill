#!/usr/bin/env node
/**
 * Opener lab: the prompt optimisation loop, judged by head-to-head comparisons.
 *
 * From server/:
 *   npm run opener-lab:optimise                 start a new run
 *   npm run opener-lab:optimise -- --run <id>   resume a run (lines and judgements are cached on disk)
 *   options: --accept 0.6  --max-iterations 12  --patience 5  --budget 25  --candidates 3
 *
 * Each prompt writes one line per optimisation brand (70). A challenger is compared
 * with the champion store by store: gpt-6.1-sol, given the labeller's preferences,
 * rubric and labelled lines (never lines from the store it is judging), picks the
 * line the labeller would rather send. Each store is judged once, with A/B order
 * randomised. A line that fails the code checks loses to one that passes; two
 * failures or two identical lines tie. Stores are judged in batches of 10 and a
 * challenger stops being judged once it can no longer reach the acceptance rate.
 * A challenger becomes champion if it wins at least --accept of the stores.
 *
 * Generation 0: the seed prompts each challenge the production prompt's instructions;
 * the best one that beats it becomes the first champion.
 * At the end, the champion and the real production baseline write lines for the 30
 * holdout brands: the judge's win rate is logged, and a blind sheet is written for
 * the labeller, who makes the final call.
 *
 * Outputs in tmp/opener-lab/runs/<id>/: state.json, leaderboard.json, final-prompt.md,
 * prompts/<id>/{prompt.md, lines.jsonl}, judgements.jsonl, final-review.csv (+ key).
 */
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { OpenAI } from 'openai';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { buildContext } from './context.js';
import { codeChecks, contentWords, normaliseForMatch, phraseCounts } from './checks.js';
import { baselineLine, costOf, generateLine, initOpenAI } from './generate.js';
import { buildPairPrompt, initJudge, isCompliment, judgePair } from './judge.js';
import { assignFolds, FOLDS, loadLabelledLines, seededShuffle } from './labels.js';
import { buildNewPrompt } from '../../services/personalization/strategies/ecom.js';

// Generation 0: prompts written from the labels (v2, v4) and the reference principles (v3).
// The *-examples prompts and v5 are left out: they quote example lines, and models copy the wording.
const SEEDS = [
    'v2-founder', 'v2-decision', 'v2-question', 'v2-casual',
    'v3-reason', 'v3-news', 'v3-curious', 'v3-shopper',
    'v4-customers', 'v4-roots', 'v4-gut', 'v4-surprise',
    // Champion of run-sol-1 (before the repeated-word rule).
    'r1-founder-team'
];
// Best in the judge tests (2026-12-10): 0.77 agreement on held-out same-store pairs.
const JUDGE = { model: 'gpt-6.1-sol', mode: 'direct' };
const BATCH = 10;
const MAX_PROMPT_WORDS = 450;
// The labeller is fine with a stock opening or word where it fits, not with a prompt that reaches for it every time.
// Beyond these shares of brands, lines that open with the same two words, or reuse a content word
// (anything but function words and store words), count as code-check failures. Words get more room (the
// labeller's call, 2026-12-10) because a plain compliment needs words like love or amazing.
const MAX_SHARED_OPENING = 0.1;
const MAX_SHARED_WORD = 0.25;
const FAMILIES = [
    'a believable reason this store caught your attention',
    'reacting to news, a milestone or the story behind the store',
    'a light, understated or humorous observation',
    'a specific compliment that lifts up the founders or team',
    'something else of your choosing'
];

const log = (...a) => console.log(`[opener-lab:optimise ${new Date().toISOString().slice(11, 19)}]`, ...a);
const limit = pLimit(OPENAI.concurrency);
const hashOf = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);
const readJsonl = (file) =>
    fs
        .readFile(file, 'utf8')
        .then((t) => t.split('\n').filter(Boolean).map((l) => JSON.parse(l)))
        .catch(() => null);

function parseArgs(argv) {
    const get = (flag, fallback) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : fallback);
    return {
        run: get('--run', null),
        accept: Number(get('--accept', 0.6)),
        maxIterations: Number(get('--max-iterations', 12)),
        patience: Number(get('--patience', 5)),
        budgetUsd: Number(get('--budget', 25)),
        candidates: Number(get('--candidates', 3))
    };
}

function addSpend(ctx, usd) {
    ctx.state.spendUsd = +(ctx.state.spendUsd + usd).toFixed(4);
}

// ── Lines ──────────────────────────────────────────────────────────────────

const inFlight = new Map();

/** One line per brand for a prompt, with code checks and the batch rule applied. Cached per prompt. */
function linesFor(ctx, prompt, brands = ctx.brands, tag = '') {
    const key = `${hashOf(prompt)}${tag}`;
    if (!inFlight.has(key)) inFlight.set(key, writeLines(ctx, prompt, brands, tag));
    return inFlight.get(key);
}

async function writeLines(ctx, prompt, brands, tag) {
    const id = hashOf(prompt);
    const dir = path.join(ctx.runDir, 'prompts', id);
    const file = path.join(dir, `lines${tag}.jsonl`);
    const cached = await readJsonl(file);
    if (cached) return { id, lines: cached };
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'prompt.md'), prompt);
    const lines = await Promise.all(
        brands.map((b) =>
            // An API failure (after the client's retries) stops the run instead of being saved as a lost line.
            limit(async () => toLine(b, await generateLine(prompt, b.context)))
        )
    );
    await checkCompliments(lines);
    applyBatchRule(lines);
    addSpend(ctx, lines.reduce((s, l) => s + l.usd, 0));
    await fs.writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n'));
    return { id, lines };
}

function toLine(brand, gen) {
    const checks = codeChecks(gen.output);
    const failures = checks.status === 'null' ? ['null'] : checks.failures;
    return { domain: brand.domain, tier: brand.tier, line: gen.output?.opening_line?.trim() || null, ok: failures.length === 0, failures, usd: gen.cost.usd };
}

/** Lines that only describe what the store does, with no personal reaction, fail. Its cost is added to the line's. */
async function checkCompliments(lines) {
    await Promise.all(
        lines
            .filter((l) => l.ok)
            .map((l) =>
                limit(async () => {
                    const r = await isCompliment(l.line);
                    l.usd += r.cost.usd;
                    if (!r.compliment) {
                        l.ok = false;
                        l.failures.push('not_a_compliment');
                    }
                })
            )
    );
}

function failureCounts(lines) {
    const counts = {};
    for (const l of lines) for (const f of l.failures) counts[f.replace(/:.*/, '')] = (counts[f.replace(/:.*/, '')] || 0) + 1;
    return counts;
}

function applyBatchRule(lines) {
    const openingCap = Math.max(1, Math.floor(MAX_SHARED_OPENING * lines.length));
    const wordCap = Math.max(1, Math.floor(MAX_SHARED_WORD * lines.length));
    const openings = {};
    const words = {};
    for (const l of lines) {
        if (!l.ok) continue;
        const opening = normaliseForMatch(l.line).split(' ').slice(0, 2).join(' ');
        const own = contentWords(l.line);
        const overused = [...own].find((w) => (words[w] || 0) >= wordCap);
        if ((openings[opening] || 0) >= openingCap) {
            l.ok = false;
            l.failures.push(`repeated_opening:${opening}`);
        } else if (overused) {
            l.ok = false;
            l.failures.push(`repeated_word:${overused}`);
        } else {
            openings[opening] = (openings[opening] || 0) + 1;
            for (const w of own) words[w] = (words[w] || 0) + 1;
        }
    }
}

/** Phrases a prompt's lines lean on, before any are rejected: what the proposer needs to see. */
function overusedPhrases(lines) {
    const written = lines.filter((l) => l.line).map((l) => l.line);
    const cap = Math.max(1, Math.floor(MAX_SHARED_WORD * written.length));
    return Object.entries(phraseCounts(written))
        .filter(([, n]) => n > cap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([phrase, n]) => `${phrase} (${n} of ${written.length})`);
}

// ── Judging ────────────────────────────────────────────────────────────────

/** Which of two lines for the same store the labeller would prefer; returns the winning prompt id. Cached. */
async function judge(ctx, brand, x, y) {
    const key = `${brand.domain}|${[x.id, y.id].sort().join('|')}`;
    if (ctx.judgements.has(key)) return ctx.judgements.get(key).winner;
    const xFirst = parseInt(hashOf(key).slice(0, 2), 16) % 2 === 0;
    const [a, b] = xFirst ? [x.line, y.line] : [y.line, x.line];
    const j = await limit(() => judgePair({ system: ctx.systemFor(brand.domain), context: brand.context, a, b, ...JUDGE }));
    const winner = (j.preferred === 'A') === xFirst ? x.id : y.id;
    addSpend(ctx, j.cost.usd);
    const row = { key, domain: brand.domain, winner, [x.id]: x.line, [y.id]: y.line, usd: j.cost.usd };
    ctx.judgements.set(key, row);
    await fs.appendFile(path.join(ctx.runDir, 'judgements.jsonl'), JSON.stringify(row) + '\n');
    return winner;
}

/**
 * Challenger vs champion, store by store. Stops once the challenger can no longer
 * reach `threshold` (ties count half).
 */
async function compare(ctx, challenger, champion, threshold, brands = ctx.brands, tag = '') {
    const [c, k] = await Promise.all([linesFor(ctx, challenger.prompt, brands, tag), linesFor(ctx, champion.prompt, brands, tag)]);
    const championBy = new Map(k.lines.map((l) => [l.domain, l]));
    const brandBy = new Map(brands.map((b) => [b.domain, b]));
    const order = seededShuffle(c.lines, `order-${c.id}-${k.id}`);
    const n = order.length;
    const outcomes = [];
    let score = 0;
    let complete = true;
    for (let i = 0; i < n; i += BATCH) {
        const batch = await Promise.all(
            order.slice(i, i + BATCH).map(async (x) => {
                const y = championBy.get(x.domain);
                let result;
                if (x.ok && y.ok) {
                    if (normaliseForMatch(x.line) === normaliseForMatch(y.line)) result = 'tie';
                    else result = (await judge(ctx, brandBy.get(x.domain), { id: c.id, line: x.line }, { id: k.id, line: y.line })) === c.id ? 'win' : 'loss';
                } else result = x.ok ? 'win' : y.ok ? 'loss' : 'tie';
                return { domain: x.domain, tier: x.tier, result, challenger: x.line, champion: y.line, challengerFailures: x.failures, championFailures: y.failures };
            })
        );
        outcomes.push(...batch);
        score += batch.reduce((s, o) => s + (o.result === 'win' ? 1 : o.result === 'tie' ? 0.5 : 0), 0);
        const remaining = n - outcomes.length;
        if (remaining && (score + remaining) / n < threshold) {
            complete = false;
            break;
        }
    }
    const count = (r) => outcomes.filter((o) => o.result === r).length;
    return {
        challengerId: c.id,
        championId: k.id,
        complete,
        judgedStores: outcomes.length,
        winRate: complete ? +(score / n).toFixed(3) : null,
        winRateSoFar: +(score / outcomes.length).toFixed(3),
        wins: count('win'),
        losses: count('loss'),
        ties: count('tie'),
        challengerCodeOk: +(c.lines.filter((l) => l.ok).length / n).toFixed(3),
        challengerFailureCounts: failureCounts(c.lines),
        challengerOverusedPhrases: overusedPhrases(c.lines),
        outcomes
    };
}

// ── Proposals ──────────────────────────────────────────────────────────────

const PROPOSAL_SCHEMA = {
    name: 'proposals',
    strict: true,
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['weaknesses', 'candidates'],
        properties: {
            weaknesses: { type: 'string' },
            candidates: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['approach', 'hypothesis', 'prompt'],
                    properties: { approach: { type: 'string' }, hypothesis: { type: 'string' }, prompt: { type: 'string' } }
                }
            }
        }
    }
};

async function propose(ctx) {
    const champion = ctx.state.champion;
    const byDomain = new Map(ctx.brands.map((b) => [b.domain, b]));
    // What the champion's lines lost and won against in the latest comparisons it took part in.
    const recent = ctx.state.comparisons.filter((c) => c.championId === champion.id || c.challengerId === champion.id).slice(-6);
    const asChampion = (c, o) => (c.championId === champion.id ? { mine: o.champion, other: o.challenger, myFailures: o.championFailures, won: o.result === 'loss' } : { mine: o.challenger, other: o.champion, myFailures: o.challengerFailures, won: o.result === 'win' });
    const decided = recent.flatMap((c) => c.outcomes.filter((o) => o.result !== 'tie').map((o) => ({ ...asChampion(c, o), domain: o.domain })));
    const lost = decided.filter((d) => !d.won).slice(0, 15);
    const won = decided.filter((d) => d.won).slice(0, 6);
    const championLines = (await linesFor(ctx, champion.prompt)).lines;

    const ref = ctx.reference;
    const system = `You improve the system prompt that writes the first line of cold emails to Shopify store founders.

The goal: a genuine, natural, individually personalised opening line that makes the founder feel someone actually looked at their store and found something worth noticing, without it reading like a sales tactic.

How a prompt is used: it is the system message for ${OPENAI.generatorModel} (reasoning effort ${OPENAI.generatorReasoningEffort}) in a single call; the user message is the store information (up to 12 products with short descriptions, homepage text, about page text). The model returns JSON {"opening_line": string or null}; code enforces that format.
Code rejects a line that is not English, is outside 8-30 words, has more than two sentences, has a greeting or sign-off, contains an em dash, or uses one of the labeller's banned AI-sounding words (genuinely, truly, seamless, showcase, journey and similar). A separate check rejects any line with no personal reaction: one that describes what the store does and leaves the compliment implied ("shows care", "builds trust", "makes ordering easy") fails; a warm compliment, delight, believable surprise, light humour or relating it to oneself passes. Across the 70 stores, at most ${MAX_SHARED_OPENING * 100}% of lines may open with the same two words and at most ${MAX_SHARED_WORD * 100}% may use the same content word (any word but function words and words like store, brand, product, sell); the rest are rejected. The generator writes each line alone, so a prompt that steers every line toward the same structure, verdict word or compliment fails most stores: a prompt has to produce variety in wording and sentence shape on its own. A null or rejected line loses its comparison, so a prompt cannot win by skipping hard stores.
The generator sees only your prompt, never these checks: every prompt must itself tell it to write in English whatever the store's language, to join clauses with commas and never a dash, to avoid inflated AI-sounding words, and to vary how lines open. Left out, the generator breaks them on most stores (the history shows each challenger's code failures).

How prompts are compared: for each of 70 stores, a judge that has studied the labeller's approved and rejected lines picks which of two lines (the champion's and a challenger's, same store) the labeller would rather send. A challenger replaces the champion if it wins at least ${ctx.args.accept * 100}% of stores.

The labeller's principles:
${ref.principles.map((p) => `- ${p}`).join('\n')}
Their current rubric:
${(ref.rubric || []).map((p) => `- ${p}`).join('\n')}

Your job: study where the champion's lines lose, name the systematic weaknesses, and propose ${ctx.args.candidates} complete new system prompts. They may differ completely from the champion. At least one candidate must use a different approach from the champion. Approach families to explore: ${FAMILIES.join('; ')}.
Rules: describe principles, never example lines or phrases to use (the generator copies given wording instead of understanding why it works); never list words to avoid (code already limits how often any word repeats, and the labeller is happy with everyday words used where they fit; a ban list just moves the repetition to new words); never mention specific stores, brands or products; keep each prompt under ${MAX_PROMPT_WORDS - 50} words; write each prompt as a complete system message.`;

    const user = JSON.stringify(
        {
            champion: { prompt: champion.prompt, approach: champion.approach },
            championLostTo: lost.map((d) => ({ championLine: d.mine, preferredLine: d.other, championCodeFailures: d.myFailures, storeInformation: byDomain.get(d.domain).context.slice(0, 1200) })),
            championBeat: won.map((d) => ({ championLine: d.mine, otherLine: d.other })),
            championCodeFailures: championLines.filter((l) => !l.ok).map((l) => ({ line: l.line, failures: l.failures })).slice(0, 10),
            championOverusedPhrases: overusedPhrases(championLines),
            history: ctx.state.history.map((h) => ({ iteration: h.iteration, approach: h.approach, hypothesis: h.hypothesis, winRateVsChampion: h.winRate ?? `stopped early at ${h.winRateSoFar}`, linesPassingCodeChecks: h.challengerCodeOk, codeFailures: h.challengerFailureCounts, overusedPhrases: h.challengerOverusedPhrases, becameChampion: h.accepted }))
        },
        null,
        2
    );
    const completion = await ctx.client.chat.completions.create({
        model: OPENAI.optimizerModel,
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
        ],
        response_format: { type: 'json_schema', json_schema: PROPOSAL_SCHEMA }
    });
    addSpend(ctx, costOf(completion.usage, OPENAI.optimizerModel).usd);
    const out = JSON.parse(completion.choices[0].message.content);
    const leak = (text) => ctx.brandNames.find((b) => text.toLowerCase().includes(b));
    const accepted = [];
    for (const c of out.candidates || []) {
        const words = c.prompt.split(/\s+/).length;
        const leaked = leak(c.prompt);
        if (words > MAX_PROMPT_WORDS) log(`  rejected candidate (${words} words)`);
        else if (leaked) log(`  rejected candidate (mentions "${leaked}")`);
        else accepted.push(c);
    }
    return { weaknesses: out.weaknesses, candidates: accepted.slice(0, ctx.args.candidates) };
}

// ── State ──────────────────────────────────────────────────────────────────

function record(ctx, iteration, cand, result, accepted) {
    const { outcomes, ...summary } = result;
    ctx.state.history.push({ iteration, approach: cand.approach, hypothesis: cand.hypothesis, id: result.challengerId, vs: result.championId, ...summary, accepted });
    ctx.state.comparisons.push({ challengerId: result.challengerId, championId: result.championId, outcomes });
    ctx.state.comparisons = ctx.state.comparisons.slice(-12);
}

async function saveState(ctx) {
    await fs.writeFile(path.join(ctx.runDir, 'state.json'), JSON.stringify(ctx.state, null, 2));
    const board = ctx.state.history.map(({ iteration, approach, id, vs, winRate, winRateSoFar, judgedStores, challengerCodeOk, accepted }) => ({ iteration, approach, id, vs, winRate, winRateSoFar, judgedStores, challengerCodeOk, accepted }));
    await fs.writeFile(path.join(ctx.runDir, 'leaderboard.json'), JSON.stringify(board, null, 2));
    if (ctx.state.champion) await fs.writeFile(path.join(ctx.runDir, 'final-prompt.md'), ctx.state.champion.prompt);
}

function productionPromptAsSystem() {
    const text = buildNewPrompt({ domain: 'the store', productList: '' });
    return text.slice(0, text.indexOf('Products to choose from:')).trim();
}

const overBudget = (ctx) => ctx.state.spendUsd >= ctx.args.budgetUsd;

// ── Holdout ────────────────────────────────────────────────────────────────

/** Champion vs the real production baseline on the holdout brands: the judge's read plus a blind sheet for the labeller. */
async function holdoutReview(ctx, split) {
    const bundles = await Promise.all(split.holdout.map(async (e) => ({ e, bundle: JSON.parse(await fs.readFile(path.join(PATHS.cache, `${e.domain}.json`), 'utf8')) })));
    const brands = bundles.map(({ e, bundle }) => ({ domain: e.domain, tier: e.tier, context: buildContext(bundle), bundle }));
    const championLines = await linesFor(ctx, ctx.state.champion.prompt, brands, '-holdout');
    const baselineFile = path.join(ctx.runDir, 'baseline-holdout.jsonl');
    let baseline = await readJsonl(baselineFile);
    if (!baseline) {
        baseline = await Promise.all(
            brands.map((b) =>
                limit(async () => toLine(b, await baselineLine(b.bundle)))
            )
        );
        await checkCompliments(baseline);
        applyBatchRule(baseline);
        addSpend(ctx, baseline.reduce((s, l) => s + l.usd, 0));
        await fs.writeFile(baselineFile, baseline.map((l) => JSON.stringify(l)).join('\n'));
    }
    const baselineBy = new Map(baseline.map((l) => [l.domain, l]));
    const points = await Promise.all(
        championLines.lines.map(async (x) => {
            const y = baselineBy.get(x.domain);
            const b = brands.find((br) => br.domain === x.domain);
            if (x.ok && y.ok) return (await judge(ctx, b, { id: championLines.id, line: x.line }, { id: 'baseline', line: y.line })) === championLines.id ? 1 : 0;
            return x.ok ? 1 : y.ok ? 0 : 0.5;
        })
    );
    const score = points.reduce((s, p) => s + p, 0);
    const winRate = +(score / brands.length).toFixed(3);

    // Blind sheet: A/B randomised, the key kept separately.
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const rows = ['pair,store,website,line_a,line_b,preferred,note'];
    const key = {};
    seededShuffle(championLines.lines, 'final-review').forEach((x, i) => {
        const id = `F${String(i + 1).padStart(2, '0')}`;
        const championA = parseInt(hashOf(`${id}|${x.domain}`).slice(0, 2), 16) % 2 === 0;
        const y = baselineBy.get(x.domain);
        const [a, b] = championA ? [x, y] : [y, x];
        key[id] = { domain: x.domain, champion: championA ? 'A' : 'B', championFailures: x.failures, baselineFailures: y.failures };
        rows.push([id, x.domain, `https://${x.domain}`, q(a.line ?? '(no line)'), q(b.line ?? '(no line)'), '', ''].join(','));
    });
    await fs.writeFile(path.join(ctx.runDir, 'final-review.csv'), rows.join('\n') + '\n');
    await fs.writeFile(path.join(ctx.runDir, 'final-review-key.json'), JSON.stringify(key, null, 2));
    return { judgeWinRateVsBaseline: winRate, stores: brands.length, championCodeOk: championLines.lines.filter((l) => l.ok).length, baselineCodeOk: baseline.filter((l) => l.ok).length };
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const keys = await resolveKeys({ client: DEFAULT_CLIENT_ID });
    await keys.close();
    initOpenAI(keys.openai);
    initJudge(keys.openai);

    const split = JSON.parse(await fs.readFile(path.join(PATHS.datasets, 'split.json'), 'utf8'));
    const brands = [];
    for (const e of split.optimisation) {
        const bundle = JSON.parse(await fs.readFile(path.join(PATHS.cache, `${e.domain}.json`), 'utf8'));
        brands.push({ domain: e.domain, tier: e.tier, context: buildContext(bundle) });
    }
    const allDomains = [...split.optimisation, ...split.holdout].map((e) => e.domain.split('.')[0].toLowerCase());
    const reference = JSON.parse(await fs.readFile(path.join(PATHS.spike, 'reference.json'), 'utf8'));

    // Judge prompts: a store with labelled lines is judged without its own fold's examples.
    const labelled = (await loadLabelledLines()).filter((l) => l.codeOk);
    assignFolds(labelled);
    const foldOf = new Map(labelled.map((l) => [l.domain, l.fold]));
    const prompts = Array.from({ length: FOLDS }, (_, f) => buildPairPrompt({ reference, examples: seededShuffle(labelled.filter((l) => l.fold !== f), `pair-examples-${f}`) }));
    const allExamples = buildPairPrompt({ reference, examples: seededShuffle(labelled, 'pair-examples-all') });
    const systemFor = (domain) => (foldOf.has(domain) ? prompts[foldOf.get(domain)] : allExamples);

    const runId = args.run || `run-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}`;
    const runDir = path.join(PATHS.out, 'runs', runId);
    await fs.mkdir(runDir, { recursive: true });
    const state = await fs.readFile(path.join(runDir, 'state.json'), 'utf8').then(JSON.parse).catch(() => ({
        runId,
        judge: JUDGE.model,
        generator: `${OPENAI.generatorModel}/${OPENAI.generatorReasoningEffort}`,
        args,
        spendUsd: 0,
        champion: null,
        history: [],
        comparisons: [],
        iteration: 0,
        sinceImprovement: 0,
        stopped: null,
        holdout: null
    }));
    const judgements = new Map(((await readJsonl(path.join(runDir, 'judgements.jsonl'))) || []).map((r) => [r.key, r]));
    const ctx = { args, brands, reference, brandNames: allDomains.filter((b) => b.length >= 5), runDir, state, judgements, systemFor, client: new OpenAI({ apiKey: keys.openai, maxRetries: 4 }) };
    log(`Run ${runId}: ${brands.length} brands, judge ${JUDGE.model}, generator ${state.generator}, accept ${args.accept}, budget $${args.budgetUsd}`);

    // Generation 0: each seed challenges the production prompt's instructions.
    if (!state.champion) {
        const production = { approach: 'production-prompt', hypothesis: 'production instructions as a system prompt', prompt: productionPromptAsSystem() };
        production.id = hashOf(production.prompt);
        const seeds = await Promise.all(SEEDS.map(async (s) => ({ approach: s, hypothesis: 'seed', prompt: await fs.readFile(path.join(PATHS.prompts, `${s}.md`), 'utf8') })));
        const results = await Promise.all(seeds.map(async (s) => ({ s, r: await compare(ctx, s, production, 0.5) })));
        let best = null;
        for (const { s, r } of results) {
            record(ctx, 0, s, r, false);
            log(`  gen 0 ${s.approach}: ${r.complete ? `wins ${r.winRate}` : `stopped after ${r.judgedStores} stores (${r.winRateSoFar})`} vs production, code ok ${r.challengerCodeOk}`);
            if (r.complete && r.winRate > 0.5 && (!best || r.winRate > best.r.winRate)) best = { s, r };
        }
        state.champion = best ? { prompt: best.s.prompt, approach: best.s.approach, id: best.r.challengerId, iteration: 0, winRateWhenCrowned: best.r.winRate } : { ...production, iteration: 0 };
        if (best) state.history.find((h) => h.iteration === 0 && h.id === best.r.challengerId).accepted = true;
        log(`Champion: ${state.champion.approach}${best ? ` (won ${best.r.winRate} vs production)` : ' (no seed beat production)'}; spend $${state.spendUsd}`);
        await saveState(ctx);
    }

    while (!state.stopped) {
        if (state.sinceImprovement >= args.patience) state.stopped = `plateau: ${args.patience} iterations without a challenger winning ${args.accept}`;
        else if (state.iteration >= args.maxIterations) state.stopped = `max iterations (${args.maxIterations})`;
        else if (overBudget(ctx)) state.stopped = `budget reached ($${state.spendUsd})`;
        if (state.stopped) break;

        state.iteration += 1;
        log(`Iteration ${state.iteration}: champion ${state.champion.approach}`);
        const { weaknesses, candidates } = await propose(ctx);
        log(`  weaknesses: ${weaknesses.slice(0, 300)}`);
        const results = await Promise.all(candidates.map(async (c) => ({ c, r: await compare(ctx, c, state.champion, args.accept) })));
        let best = null;
        for (const { c, r } of results) {
            if (r.complete && r.winRate >= args.accept && (!best || r.winRate > best.r.winRate)) best = { c, r };
        }
        for (const { c, r } of results) {
            const won = best?.c === c;
            record(ctx, state.iteration, { ...c, weaknesses }, r, won);
            log(`  ${won ? '★' : ' '} ${c.approach}: ${r.complete ? `wins ${r.winRate}` : `stopped after ${r.judgedStores} stores (${r.winRateSoFar})`}, code ok ${r.challengerCodeOk}`);
        }
        if (best) state.champion = { prompt: best.c.prompt, approach: best.c.approach, id: best.r.challengerId, iteration: state.iteration, winRateWhenCrowned: best.r.winRate };
        state.sinceImprovement = best ? 0 : state.sinceImprovement + 1;
        log(`  spend $${state.spendUsd}`);
        await saveState(ctx);
    }

    if (!state.holdout) {
        log('Holdout: champion vs the production baseline on the 30 holdout brands');
        state.holdout = await holdoutReview(ctx, split);
    }
    await saveState(ctx);
    log(`Stopped: ${state.stopped}. Champion ${state.champion.approach} (iteration ${state.champion.iteration}); spend $${state.spendUsd}`);
    log(`Holdout: judge prefers the champion on ${state.holdout.judgeWinRateVsBaseline} of ${state.holdout.stores} stores; code ok ${state.holdout.championCodeOk} vs baseline ${state.holdout.baselineCodeOk}`);
    log(`Prompt: ${path.join(runDir, 'final-prompt.md')}`);
    log(`Blind review for you: ${path.join(runDir, 'final-review.csv')}`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
