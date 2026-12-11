#!/usr/bin/env node
/**
 * Opener lab, step 2: generate baseline and seed lines for the optimisation
 * brands, add deliberately poor lines, and write a blind labelling sheet.
 * Resumable: finished generations are kept and skipped on the next run.
 *
 * From server/:
 *   npm run opener-lab:calibration-set
 *
 * Outputs in tmp/opener-lab/:
 *   runs/step2/<source>.jsonl         one generation per brand per source
 *   runs/step2/summary.json           null rate, check failures and cost per source
 *   calibration/labels.csv            the sheet to label (pass = y/n, feedback optional)
 *   calibration/context/<domain>.md   exactly what the prompts saw, per brand
 *   calibration/key.json              where each line came from (don't open before labelling)
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { stringify } from 'csv-stringify/sync';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { buildContext } from './context.js';
import { codeChecks } from './checks.js';
import { baselineLine, costOf, generateLine, initOpenAI } from './generate.js';
import { OpenAI } from 'openai';

const STEP_DIR = path.join(PATHS.out, 'runs', 'step2');
const CAL_DIR = path.join(PATHS.out, 'calibration');
const SEEDS = ['seed-appreciation', 'seed-decision', 'seed-observation'];
const CAL_BRANDS = 25;
const TIER_QUOTA = { thin: 5, medium: 7, rich: 13 };

const FLAWS = {
    fabricated_experience:
        'It claims a personal experience the sender could not have had, such as buying or using the product, or a friend or partner who uses it.',
    generic_praise:
        "It is generic praise that would fit almost any store, such as 'love what you're building' or 'your products look amazing'.",
    copy_paraphrase: "It just restates the store's own marketing copy or tagline back to them.",
    overblown: 'It is gushing, over-the-top praise full of exaggerated adjectives.',
    wrong_fact: 'It states a specific fact about the store that the store information does not support.',
    pitch: 'It slides into a sales pitch for email marketing services within the same line.'
};

const log = (...a) => console.log('[opener-lab:calibration-set]', ...a);
// One limit shared by every source, so sources run side by side.
const openaiLimit = pLimit(OPENAI.concurrency);

async function readJsonl(file) {
    try {
        return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
        return [];
    }
}

function seededRandom(seed) {
    let a = [...seed].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 2654435761) >>> 0, 1779033703);
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const shuffle = (arr, rand) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
};

/** Runs one source over all brands, appending to its jsonl; skips brands already done. */
async function runSource(source, brands, fn) {
    const file = path.join(STEP_DIR, `${source}.jsonl`);
    const done = new Set((await readJsonl(file)).map((r) => r.domain));
    const todo = brands.filter((b) => !done.has(b.bundle.domain));
    if (todo.length) log(`${source}: generating ${todo.length} lines...`);
    await Promise.all(
        todo.map((b) =>
            openaiLimit(async () => {
                try {
                    const r = await fn(b);
                    const checks = codeChecks(r.output, b.context, { requireEvidence: source !== 'baseline' });
                    await fs.appendFile(
                        file,
                        `${JSON.stringify({ domain: b.bundle.domain, tier: b.tier, source, ...r, checks })}\n`
                    );
                } catch (err) {
                    log(`${source} failed for ${b.bundle.domain}: ${err.message}`);
                }
            })
        )
    );
    // Re-run the code checks on load, so cached lines follow the current checks.
    const contexts = new Map(brands.map((b) => [b.bundle.domain, b.context]));
    return new Map(
        (await readJsonl(file)).map((r) => [
            r.domain,
            { ...r, checks: codeChecks(r.output, contexts.get(r.domain), { requireEvidence: source !== 'baseline' }) }
        ])
    );
}

function summarise(results) {
    const rows = [...results.values()];
    const lines = rows.filter((r) => r.checks.status === 'line');
    const failures = {};
    for (const r of lines) for (const f of r.checks.failures) failures[f.replace(/:\d+$/, '')] = (failures[f.replace(/:\d+$/, '')] || 0) + 1;
    return {
        brands: rows.length,
        nullRate: +(rows.filter((r) => r.checks.status === 'null').length / Math.max(1, rows.length)).toFixed(3),
        invalid: rows.filter((r) => r.checks.status === 'invalid').length,
        passedCodeChecks: lines.filter((r) => !r.checks.failures.length).length,
        checkFailures: failures,
        costUsd: +rows.reduce((s, r) => s + (r.cost?.usd || 0), 0).toFixed(4)
    };
}

const usable = (r) => r && r.checks.status === 'line' && !r.checks.failures.length;
const nonNull = (r) => r && r.checks.status === 'line';

async function poorLine(client, b, flaw) {
    const completion = await client.chat.completions.create({
        model: OPENAI.generatorModel,
        messages: [
            {
                role: 'system',
                content:
                    'You help test an evaluator of cold-email opening lines. Write one opening line for a cold email to the founder of the store below. ' +
                    `The line must have this flaw: ${FLAWS[flaw]} Apart from that flaw it should read like a plausible opener. Return only the line.`
            },
            { role: 'user', content: b.context }
        ]
    });
    return {
        line: (completion.choices?.[0]?.message?.content || '').trim().replace(/^"|"$/g, ''),
        cost: costOf(completion.usage)
    };
}

async function main() {
    const split = JSON.parse(await fs.readFile(path.join(PATHS.datasets, 'split.json'), 'utf8'));
    const keys = await resolveKeys({ client: DEFAULT_CLIENT_ID });
    await keys.close();
    if (!keys.openai) throw new Error('No OpenAI key resolved');
    initOpenAI(keys.openai);
    const client = new OpenAI({ apiKey: keys.openai, maxRetries: 4 });
    await fs.mkdir(path.join(CAL_DIR, 'context'), { recursive: true });
    await fs.mkdir(STEP_DIR, { recursive: true });

    const brands = [];
    for (const entry of split.optimisation) {
        const bundle = JSON.parse(await fs.readFile(path.join(PATHS.cache, `${entry.domain}.json`), 'utf8'));
        brands.push({ bundle, tier: entry.tier, context: buildContext(bundle) });
    }

    // 1. Generate: production baseline + each seed prompt, all 70 brands.
    const seedPrompts = await Promise.all(SEEDS.map((s) => fs.readFile(path.join(PATHS.prompts, `${s}.md`), 'utf8')));
    const [baseline, ...seedResults] = await Promise.all([
        runSource('baseline', brands, (b) => baselineLine(b.bundle)),
        ...SEEDS.map((seed, i) => runSource(seed, brands, (b) => generateLine(seedPrompts[i], b.context)))
    ]);
    const results = { baseline, ...Object.fromEntries(SEEDS.map((s, i) => [s, seedResults[i]])) };
    const summary = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, summarise(v)]));

    // 2. Pick calibration brands, stratified by tier.
    const rand = seededRandom('opener-lab-calibration-v1');
    const picked = [];
    for (const [tier, n] of Object.entries(TIER_QUOTA)) {
        picked.push(...shuffle(brands.filter((b) => b.tier === tier), rand).slice(0, n));
    }
    const ordered = shuffle(picked, rand).slice(0, CAL_BRANDS);

    // 3. Two lines per brand: one production line (historical or fresh baseline),
    //    one new line (a seed output or a deliberately poor line).
    const flawNames = Object.keys(FLAWS);
    const rows = [];
    let flawIndex = 0;
    let seedIndex = 0;
    let poorCost = 0;
    const pickSeed = (domain) => {
        for (let k = 0; k < SEEDS.length; k++) {
            const name = SEEDS[(seedIndex + k) % SEEDS.length];
            const r = results[name].get(domain);
            if (usable(r)) {
                seedIndex = (seedIndex + k + 1) % SEEDS.length;
                return { source: name, line: r.output.opening_line, evidence: r.output.evidence };
            }
        }
        return null;
    };
    const makePoor = async (b) => {
        const flaw = flawNames[flawIndex++ % flawNames.length];
        const r = await poorLine(client, b, flaw);
        poorCost += r.cost.usd;
        return { source: 'poor', flaw, line: r.line };
    };

    // Poor lines are independent of each other: generate them all at once.
    const poorFor = new Map();
    await Promise.all(
        ordered.map((b, i) =>
            i % 2 === 1 || !SEEDS.some((n) => usable(results[n].get(b.bundle.domain)))
                ? openaiLimit(async () => poorFor.set(b.bundle.domain, await makePoor(b)))
                : null
        )
    );

    for (const [i, b] of ordered.entries()) {
        const d = b.bundle.domain;
        const historical = b.bundle.lead?.historicalLine;
        const base = results.baseline.get(d);
        const lines = [];

        // Slot A: brands 0–11 historical, 12–23 fresh baseline, 24 a seed line.
        if (i < 12 && historical) lines.push({ source: 'historical', line: historical });
        else if (i < 24 && nonNull(base)) lines.push({ source: 'baseline', line: base.output.opening_line });
        else if (i < 24 && historical) lines.push({ source: 'historical', line: historical });
        else {
            const s = pickSeed(d);
            if (s) lines.push(s);
        }

        // Slot B: alternate seed and poor; fall back to poor when no seed line passed the checks.
        const wantSeed = i % 2 === 0;
        const s = wantSeed ? pickSeed(d) : null;
        lines.push(s || poorFor.get(d) || (await makePoor(b)));

        for (const l of shuffle(lines, rand)) rows.push({ domain: d, website: `https://${d}`, ...l });

        const ctx = `# ${d}\n\nWebsite: https://${d}\n\nThis is exactly the store information the prompts saw.\n\n---\n\n${b.context}\n`;
        await fs.writeFile(path.join(CAL_DIR, 'context', `${d}.md`), ctx);
    }

    // 4. Write the blind sheet and the key.
    rows.sort((a, b) => a.domain.localeCompare(b.domain));
    rows.forEach((r, i) => (r.id = `L${String(i + 1).padStart(2, '0')}`));
    await fs.writeFile(
        path.join(CAL_DIR, 'labels.csv'),
        stringify(
            rows.map((r) => ({
                id: r.id,
                domain: r.domain,
                website: r.website,
                context_file: `context/${r.domain}.md`,
                opening_line: r.line,
                pass: '',
                feedback: ''
            })),
            { header: true }
        )
    );
    await fs.writeFile(
        path.join(CAL_DIR, 'key.json'),
        JSON.stringify(rows.map(({ id, domain, source, flaw, evidence, line }) => ({ id, domain, source, flaw, evidence, line })), null, 2)
    );

    const mix = rows.reduce((m, r) => ((m[r.source] = (m[r.source] || 0) + 1), m), {});
    const report = { generation: summary, calibration: { lines: rows.length, brands: ordered.length, mix }, poorLinesCostUsd: +poorCost.toFixed(4) };
    await fs.writeFile(path.join(STEP_DIR, 'summary.json'), JSON.stringify(report, null, 2));
    log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
