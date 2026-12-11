#!/usr/bin/env node
/**
 * Opener lab: can an LLM judge pick the line the labeller preferred, on brands it has never seen?
 *
 * From server/:
 *   node src/spikes/opener-lab/pairwise-eval.js                    all four settings
 *   node src/spikes/opener-lab/pairwise-eval.js --only gpt-5/reasoned
 *
 * Pairs: every (approved line, rejected line) from the same brand. Each pair is
 * judged twice, once in each order, to expose position bias. Brands are split
 * into the same 5 folds as judge-eval.js; a pair is judged with examples from
 * the other 4 folds only, so the judge never sees a line from the brand it is
 * comparing. The judge prompt is not tuned on these results.
 *
 * Writes tmp/opener-lab/pairwise/{<setting>.jsonl, report.json}; finished pairs are reused on re-run.
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { assignFolds, FOLDS, loadLabelledLines, seededShuffle } from './labels.js';
import { buildPairPrompt, initJudge, judgePair } from './judge.js';

const SETTINGS = [
    { key: 'gpt-6.1-terra/direct', model: 'gpt-6.1-terra', mode: 'direct' },
    { key: 'gpt-6.1-terra/reasoned', model: 'gpt-6.1-terra', mode: 'reasoned', reasoningEffort: 'medium' },
    { key: 'gpt-5/direct', model: 'gpt-5', mode: 'direct', reasoningEffort: 'minimal' },
    { key: 'gpt-5/reasoned', model: 'gpt-5', mode: 'reasoned', reasoningEffort: 'medium' }
];
const TARGET_ACCURACY = 0.85;
// --tag <name> writes to a subfolder, so a changed judge prompt doesn't reuse earlier judgements.
const TAG = process.argv.includes('--tag') ? process.argv[process.argv.indexOf('--tag') + 1] : '';
const OUT = path.join(PATHS.out, 'pairwise', TAG);

const log = (...a) => console.log(`[opener-lab:pairwise-eval ${new Date().toISOString().slice(11, 19)}]`, ...a);
const limit = pLimit(OPENAI.concurrency);
const r3 = (x) => +x.toFixed(3);

function summarise(rows, pairs) {
    const correct = rows.filter((r) => r.correct).length;
    const byPair = new Map();
    for (const r of rows) byPair.set(r.pairId, [...(byPair.get(r.pairId) || []), r]);
    const complete = [...byPair.values()].filter((rs) => rs.length === 2);
    const bothRight = complete.filter((rs) => rs.every((r) => r.correct)).length;
    const consistent = complete.filter((rs) => rs[0].correct === rs[1].correct);
    const byBrand = {};
    for (const r of rows) {
        byBrand[r.domain] = byBrand[r.domain] || { n: 0, correct: 0 };
        byBrand[r.domain].n++;
        if (r.correct) byBrand[r.domain].correct++;
    }
    const brandAcc = Object.values(byBrand).map((b) => b.correct / b.n);
    return {
        judgements: rows.length,
        pairs: pairs.length,
        accuracy: r3(correct / Math.max(1, rows.length)),
        brandMacroAccuracy: r3(brandAcc.reduce((s, x) => s + x, 0) / Math.max(1, brandAcc.length)),
        rightInBothOrders: r3(bothRight / Math.max(1, complete.length)),
        orderConsistent: r3(consistent.length / Math.max(1, complete.length)),
        accuracyWhenConsistent: r3(consistent.filter((rs) => rs[0].correct).length / Math.max(1, consistent.length)),
        choseA: r3(rows.filter((r) => r.preferred === 'A').length / Math.max(1, rows.length)),
        byBrand,
        meets: correct / Math.max(1, rows.length) >= TARGET_ACCURACY
    };
}

async function main() {
    const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
    // --models a,b,c runs each model in direct mode at its default reasoning effort; --effort sets one.
    const extra = process.argv.includes('--models') ? process.argv[process.argv.indexOf('--models') + 1].split(',') : null;
    const effort = process.argv.includes('--effort') ? process.argv[process.argv.indexOf('--effort') + 1] : undefined;
    const pool = extra ? extra.map((m) => ({ key: `${m}/direct${effort ? `-${effort}` : ''}`, model: m, mode: 'direct', reasoningEffort: effort })) : SETTINGS;
    const settings = only ? pool.filter((s) => s.key === only) : pool;
    if (!settings.length) throw new Error(`Unknown setting ${only}; one of ${pool.map((s) => s.key).join(', ')}`);

    const lines = (await loadLabelledLines({ log })).filter((l) => l.codeOk);
    assignFolds(lines);
    const pairs = [];
    for (const domain of new Set(lines.map((l) => l.domain))) {
        const ls = lines.filter((l) => l.domain === domain);
        for (const good of ls.filter((l) => l.label)) for (const bad of ls.filter((l) => !l.label)) pairs.push({ id: `${good.id}>${bad.id}`, domain, fold: good.fold, context: good.context, good, bad });
    }
    log(`${pairs.length} pairs from ${new Set(pairs.map((p) => p.domain)).size} brands; each judged in both orders`);

    const reference = JSON.parse(await fs.readFile(path.join(PATHS.spike, 'reference.json'), 'utf8'));
    const systemByFold = Array.from({ length: FOLDS }, (_, f) => {
        const examples = seededShuffle(lines.filter((l) => l.fold !== f), `pair-examples-${f}`);
        const judged = new Set(lines.filter((l) => l.fold === f).map((l) => l.domain));
        if (examples.some((e) => judged.has(e.domain))) throw new Error(`fold ${f} leaks a judged brand into its examples`);
        return buildPairPrompt({ reference, examples });
    });

    const keys = await resolveKeys({ client: DEFAULT_CLIENT_ID });
    await keys.close();
    initJudge(keys.openai);
    await fs.mkdir(OUT, { recursive: true });

    const report = await fs.readFile(path.join(OUT, 'report.json'), 'utf8').then(JSON.parse).catch(() => ({}));
    await Promise.all(
        settings.map(async (s) => {
            const file = path.join(OUT, `${s.key.replace('/', '__')}.jsonl`);
            const done = new Map(
                (await fs.readFile(file, 'utf8').catch(() => ''))
                    .split('\n')
                    .filter(Boolean)
                    .map((t) => JSON.parse(t))
                    .map((r) => [`${r.pairId}|${r.goodFirst}`, r])
            );
            const jobs = pairs.flatMap((p) => [true, false].map((goodFirst) => ({ p, goodFirst })));
            const rows = await Promise.all(
                jobs.map(({ p, goodFirst }) =>
                    limit(async () => {
                        const key = `${p.id}|${goodFirst}`;
                        if (done.has(key)) return done.get(key);
                        const [a, b] = goodFirst ? [p.good.line, p.bad.line] : [p.bad.line, p.good.line];
                        try {
                            const j = await judgePair({ system: systemByFold[p.fold], context: p.context, a, b, ...s });
                            const row = {
                                pairId: p.id,
                                domain: p.domain,
                                fold: p.fold,
                                goodFirst,
                                good: p.good.line,
                                bad: p.bad.line,
                                badFeedback: p.bad.feedback,
                                preferred: j.preferred,
                                correct: j.preferred === (goodFirst ? 'A' : 'B'),
                                analysis: j.analysis || null,
                                usd: j.cost.usd,
                                inputTokens: j.cost.input,
                                outputTokens: j.cost.output,
                                cachedTokens: j.cachedTokens
                            };
                            await fs.appendFile(file, JSON.stringify(row) + '\n');
                            return row;
                        } catch (err) {
                            log(`  ${s.key} ${key} failed: ${err.message}`);
                            return null;
                        }
                    })
                )
            );
            const ok = rows.filter(Boolean);
            const usd = ok.reduce((x, r) => x + r.usd, 0);
            const m = summarise(ok, pairs);
            const tokens = { input: ok.reduce((x, r) => x + r.inputTokens, 0), cached: ok.reduce((x, r) => x + r.cachedTokens, 0), output: ok.reduce((x, r) => x + (r.outputTokens || 0), 0) };
            report[s.key] = { ...m, tokens, failedCalls: rows.length - ok.length, usdUncached: r3(usd), usdPer1000ComparisonsUncached: +((usd / Math.max(1, ok.length)) * 1000).toFixed(2) };
            log(
                `${s.key}: accuracy ${m.accuracy} (per-brand ${m.brandMacroAccuracy}), right in both orders ${m.rightInBothOrders}, ` +
                    `order-consistent ${m.orderConsistent}, chose A ${m.choseA}; $${usd.toFixed(2)}${m.meets ? '  MEETS 0.85' : ''}`
            );
        })
    );
    await fs.writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    log(`Report: ${path.join(OUT, 'report.json')}`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
