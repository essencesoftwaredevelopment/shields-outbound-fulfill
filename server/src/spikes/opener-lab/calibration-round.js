#!/usr/bin/env node
/**
 * Opener lab, extra calibration rounds. The first 50 labels were all fails, so
 * each round writes 25 more lines from five new prompts: 5 brands per prompt,
 * drawn from optimisation brands that no other sheet uses (stratified by tier),
 * then reusing earlier brands only if those run out. A line that fails the code
 * checks is regenerated (up to 3 tries); a brand with no usable line is
 * replaced by the next one.
 *
 *   round 2: prompts/v2-*.md, from the feedback on the first 50 labels
 *   round 3: prompts/v3-*.md, from the reference examples in reference.json
 *   round 4: prompts/v4-*.md, from the round-3 labels (stock openers, restated facts, forced questions)
 *
 * From server/:
 *   npm run opener-lab:calibration-round -- 3
 *
 * Outputs in tmp/opener-lab/calibration/: labels-round<N>.csv,
 * key-round<N>.json (which prompt wrote each line), context/<domain>.md.
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { buildContext } from './context.js';
import { codeChecks } from './checks.js';
import { generateLine, initOpenAI } from './generate.js';

const CAL_DIR = path.join(PATHS.out, 'calibration');
const ROUNDS = {
    2: { prompts: ['v2-founder', 'v2-decision', 'v2-question', 'v2-casual', 'v2-examples'], firstId: 51 },
    3: { prompts: ['v3-reason', 'v3-news', 'v3-curious', 'v3-shopper', 'v3-examples'], firstId: 76 },
    4: { prompts: ['v4-customers', 'v4-roots', 'v4-gut', 'v4-surprise', 'v4-examples'], firstId: 101 }
};
const ROUND = Number(process.argv[2]);
if (!ROUNDS[ROUND]) {
    console.error(`Usage: calibration-round.js <${Object.keys(ROUNDS).join('|')}>`);
    process.exit(2);
}
const { prompts: PROMPTS, firstId: FIRST_ID } = ROUNDS[ROUND];
const PER_PROMPT = 5;
const TRIES = 3;

const log = (...a) => console.log(`[opener-lab:calibration-round ${ROUND}]`, ...a);
const limit = pLimit(OPENAI.concurrency);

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

/** Up to TRIES generations; returns the first line that passes the code checks, or null. */
async function usableLine(prompt, context) {
    const attempts = [];
    for (let i = 0; i < TRIES; i++) {
        const r = await limit(() => generateLine(prompt, context));
        const checks = codeChecks(r.output);
        attempts.push({ line: r.output?.opening_line ?? null, failures: checks.failures, status: checks.status });
        if (checks.status === 'line' && !checks.failures.length) return { line: r.output.opening_line.trim(), attempts };
        if (checks.status === 'null') break;
    }
    return { line: null, attempts };
}

async function main() {
    const split = JSON.parse(await fs.readFile(path.join(PATHS.datasets, 'split.json'), 'utf8'));
    const otherSheets = (await fs.readdir(CAL_DIR)).filter(
        (f) => f === 'opener_calibration_labels.csv' || (/^labels-round\d+\.csv$/.test(f) && f !== `labels-round${ROUND}.csv`)
    );
    const used = new Set();
    for (const f of otherSheets) for (const r of parse(await fs.readFile(path.join(CAL_DIR, f)), { columns: true, trim: true })) used.add(r.domain);
    const keys = await resolveKeys({ client: DEFAULT_CLIENT_ID });
    await keys.close();
    if (!keys.openai) throw new Error('No OpenAI key resolved');
    initOpenAI(keys.openai);

    // Interleave tiers so each prompt gets a similar mix.
    const interleave = (entries, seed) => {
        const byTier = Object.fromEntries(['rich', 'medium', 'thin'].map((t) => [t, seededShuffle(entries.filter((e) => e.tier === t), `${seed}-${t}`)]));
        const out = [];
        while (Object.values(byTier).some((l) => l.length)) for (const t of ['rich', 'medium', 'thin', 'rich']) if (byTier[t].length) out.push(byTier[t].shift());
        return out;
    };
    // Brands no sheet has used come first; earlier sheets' brands are the fallback.
    const queue = [
        ...interleave(split.optimisation.filter((e) => !used.has(e.domain)), `opener-lab-round${ROUND}`),
        ...interleave(split.optimisation.filter((e) => used.has(e.domain)), `opener-lab-round${ROUND}-reuse`)
    ];
    log(`${split.optimisation.filter((e) => !used.has(e.domain)).length} brands not on ${otherSheets.join(', ')}`);

    const prompts = Object.fromEntries(await Promise.all(PROMPTS.map(async (p) => [p, await fs.readFile(path.join(PATHS.prompts, `${p}.md`), 'utf8')])));
    const contexts = new Map();
    for (const e of queue) contexts.set(e.domain, buildContext(JSON.parse(await fs.readFile(path.join(PATHS.cache, `${e.domain}.json`), 'utf8'))));

    // Deal brands to prompts round-robin; each prompt works through its own list until it has 5 lines.
    const lists = Object.fromEntries(PROMPTS.map((p) => [p, []]));
    queue.forEach((e, i) => lists[PROMPTS[i % PROMPTS.length]].push(e));
    const rejected = [];
    const results = await Promise.all(
        PROMPTS.map(async (p) => {
            const got = [];
            const list = [...lists[p]];
            while (got.length < PER_PROMPT && list.length) {
                const batch = list.splice(0, PER_PROMPT - got.length);
                const out = await Promise.all(batch.map(async (e) => ({ e, ...(await usableLine(prompts[p], contexts.get(e.domain))) })));
                for (const o of out) {
                    if (o.line) got.push({ prompt: p, domain: o.e.domain, tier: o.e.tier, line: o.line, attempts: o.attempts });
                    else rejected.push({ prompt: p, domain: o.e.domain, attempts: o.attempts });
                }
            }
            return got;
        })
    );

    const rows = seededShuffle(results.flat(), `opener-lab-round${ROUND}-order`);
    rows.forEach((r, i) => (r.id = `L${FIRST_ID + i}`));
    for (const r of rows) {
        const ctx = `# ${r.domain}\n\nWebsite: https://${r.domain}\n\nThis is exactly the store information the prompts saw.\n\n---\n\n${contexts.get(r.domain)}\n`;
        await fs.writeFile(path.join(CAL_DIR, 'context', `${r.domain}.md`), ctx);
    }
    await fs.writeFile(
        path.join(CAL_DIR, `labels-round${ROUND}.csv`),
        stringify(
            rows.map((r) => ({ id: r.id, domain: r.domain, website: `https://${r.domain}`, context_file: `context/${r.domain}.md`, opening_line: r.line, pass: '', feedback: '' })),
            { header: true }
        )
    );
    await fs.writeFile(path.join(CAL_DIR, `key-round${ROUND}.json`), JSON.stringify({ rows, rejected }, null, 2));

    const retried = rows.filter((r) => r.attempts.length > 1).length;
    log(`${rows.length} lines written (${retried} needed a retry); ${rejected.length} brands had no usable line`);
    for (const p of PROMPTS) log(`  ${p}: ${rows.filter((r) => r.prompt === p).length} lines`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
