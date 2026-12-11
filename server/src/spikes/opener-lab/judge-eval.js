#!/usr/bin/env node
/**
 * Opener lab: can an LLM judge predict the labeller's pass/fail on brands it has never seen?
 *
 * From server/:
 *   node src/spikes/opener-lab/judge-eval.js                 all four settings
 *   node src/spikes/opener-lab/judge-eval.js --only gpt-5/reasoned
 *
 * Lines are grouped by brand into 5 folds (a brand's lines, including the
 * labeller's edited variants, are always in the same fold). Each line is judged
 * with examples from the other 4 folds only, so the judge never sees an example
 * from the brand it is judging. The judge prompt is not tuned on these results,
 * so the pooled out-of-fold numbers are an honest estimate.
 * Lines failing the code checks are left out (code rejects them first).
 *
 * Writes tmp/opener-lab/judge/{<setting>.jsonl, report.json}; finished lines are reused on re-run.
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { assignFolds, FOLDS, loadLabelledLines, seededShuffle } from './labels.js';
import { buildJudgePrompt, initJudge, judgeLine } from './judge.js';

const SETTINGS = [
    { key: 'gpt-6.1-terra/direct', model: 'gpt-6.1-terra', mode: 'direct' },
    { key: 'gpt-6.1-terra/reasoned', model: 'gpt-6.1-terra', mode: 'reasoned', reasoningEffort: 'medium' },
    { key: 'gpt-5/direct', model: 'gpt-5', mode: 'direct', reasoningEffort: 'minimal' },
    { key: 'gpt-5/reasoned', model: 'gpt-5', mode: 'reasoned', reasoningEffort: 'medium' }
];
// --tag <name> writes to a subfolder, so a changed judge prompt doesn't reuse earlier judgements.
const TAG = process.argv.includes('--tag') ? process.argv[process.argv.indexOf('--tag') + 1] : '';
const OUT = path.join(PATHS.out, 'judge', TAG);

const log = (...a) => console.log(`[opener-lab:judge-eval ${new Date().toISOString().slice(11, 19)}]`, ...a);
const limit = pLimit(Math.min(OPENAI.concurrency, 40));

function metricsOf(rows) {
    const c = { tp: 0, fp: 0, fn: 0, tn: 0 };
    for (const r of rows) {
        if (r.pass && r.label) c.tp++;
        else if (r.pass) c.fp++;
        else if (r.label) c.fn++;
        else c.tn++;
    }
    const r3 = (x) => +x.toFixed(3);
    const precision = c.tp + c.fp ? c.tp / (c.tp + c.fp) : 0;
    const recall = c.tp + c.fn ? c.tp / (c.tp + c.fn) : 0;
    const falsePassRate = c.fp + c.tn ? c.fp / (c.fp + c.tn) : 0;
    return {
        precision: r3(precision),
        recall: r3(recall),
        falsePassRate: r3(falsePassRate),
        meets: precision >= 0.8 && recall >= 0.7 && falsePassRate <= 0.1,
        confusion: c
    };
}

async function main() {
    const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
    const settings = only ? SETTINGS.filter((s) => s.key === only) : SETTINGS;
    if (!settings.length) throw new Error(`Unknown setting ${only}; one of ${SETTINGS.map((s) => s.key).join(', ')}`);

    const lines = (await loadLabelledLines({ log })).filter((l) => l.codeOk);
    const folds = assignFolds(lines);
    log(`${lines.length} lines (${lines.filter((l) => l.label).length} pass) from ${new Set(lines.map((l) => l.domain)).size} brands; folds ${JSON.stringify(folds)}`);

    const reference = JSON.parse(await fs.readFile(path.join(PATHS.spike, 'reference.json'), 'utf8'));
    const systemByFold = Array.from({ length: FOLDS }, (_, f) => {
        const examples = seededShuffle(lines.filter((l) => l.fold !== f), `judge-examples-${f}`);
        const passShare = examples.filter((l) => l.label).length / examples.length;
        // Guard: no example may come from a brand in the fold being judged.
        const judged = new Set(lines.filter((l) => l.fold === f).map((l) => l.domain));
        if (examples.some((e) => judged.has(e.domain))) throw new Error(`fold ${f} leaks a judged brand into its examples`);
        return buildJudgePrompt({ reference, examples, passShare });
    });
    log(`judge prompt ~${Math.round(systemByFold[0].length / 4)} tokens`);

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
                    .map((r) => [r.id, r])
            );
            const rows = await Promise.all(
                lines.map((l) =>
                    limit(async () => {
                        if (done.has(l.id)) return done.get(l.id);
                        const t0 = Date.now();
                        try {
                            const j = await judgeLine({ system: systemByFold[l.fold], context: l.context, line: l.line, ...s });
                            const row = {
                                id: l.id,
                                domain: l.domain,
                                fold: l.fold,
                                line: l.line,
                                label: l.label,
                                feedback: l.feedback,
                                pass: j.pass,
                                grounded: j.grounded,
                                verdict: j.verdict,
                                analysis: j.analysis || null,
                                usd: j.cost.usd,
                                inputTokens: j.cost.input,
                                reasoningTokens: j.cost.reasoning,
                                cachedTokens: j.cachedTokens,
                                ms: Date.now() - t0
                            };
                            await fs.appendFile(file, JSON.stringify(row) + '\n');
                            return row;
                        } catch (err) {
                            log(`  ${s.key} ${l.id} failed: ${err.message}`);
                            return null;
                        }
                    })
                )
            );
            const ok = rows.filter(Boolean);
            const m = metricsOf(ok);
            const usd = ok.reduce((x, r) => x + r.usd, 0);
            report[s.key] = {
                ...m,
                judged: ok.length,
                failedCalls: rows.length - ok.length,
                groundingFlips: ok.filter((r) => r.verdict === 'pass' && !r.grounded).length,
                byFold: Object.fromEntries(Array.from({ length: FOLDS }, (_, f) => [f, metricsOf(ok.filter((r) => r.fold === f)).confusion])),
                usdUncached: +usd.toFixed(3),
                usdPer1000LinesUncached: +((usd / ok.length) * 1000).toFixed(2),
                cachedInputShare: +(ok.reduce((x, r) => x + r.cachedTokens, 0) / Math.max(1, ok.reduce((x, r) => x + r.inputTokens, 0))).toFixed(2),
                medianMs: ok.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(ok.length / 2)] || 0
            };
            log(
                `${s.key}: precision ${m.precision}, recall ${m.recall}, false-pass ${m.falsePassRate} ` +
                    `(tp ${m.confusion.tp} fp ${m.confusion.fp} fn ${m.confusion.fn} tn ${m.confusion.tn}); $${usd.toFixed(2)}${m.meets ? '  MEETS TARGETS' : ''}`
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
