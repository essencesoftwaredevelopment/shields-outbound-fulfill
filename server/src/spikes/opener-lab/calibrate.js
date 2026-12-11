#!/usr/bin/env node
/**
 * Opener lab: discover an evaluator that agrees with your labels, then freeze it.
 *
 * From server/ (reads every labelled line in opener_calibration_labels.csv,
 * labels-edits.csv and labels-round*.csv):
 *   npm run opener-lab:calibrate               search, then freeze only if the targets hold on held-back labels
 *   npm run opener-lab:calibrate -- --freeze   freeze the best candidate even if held-back labels fall short
 *
 * Architecture search, each round:
 *   1. The optimiser model designs the predicates: wording, number (1–8 quality
 *      predicates), and framing (positive: "the line does X"; negative: "the line
 *      does Y wrong"). Factual grounding is a separate gate predicate it may reword
 *      but not merge or drop: a line that fails grounding fails, whatever else.
 *   2. The Decisions API scores every labelled line (cached per wording).
 *   3. Code fits three ways of combining the quality predicates, each with its own
 *      thresholds: all must clear, at least k must clear, or a learned weighted score.
 *      Each is judged by 5-fold cross-validation, so it is scored on labels it
 *      was not fitted to; the best is refitted on all tuning labels.
 *   4. Mistakes (cross-validated false passes and missed passes) go back to step 1.
 * Targets: precision >= 0.8 (ideally 0.9), recall >= 0.7, false-pass rate <= 0.1.
 * Lines that fail the code checks are left out: code rejects them before the evaluator.
 * 20% of labels (at least 2 passes) are held back and scored once, at the end.
 *
 * Writes tmp/opener-lab/calibration/{evaluator-candidate.json, report.json, notes.json}
 * and, when frozen, src/spikes/opener-lab/evaluator.json.
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { parse } from 'csv-parse/sync';
import { OpenAI } from 'openai';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { buildContext } from './context.js';
import { codeChecks } from './checks.js';
import { initDecisions, scoreLine } from './evaluator.js';
import { decide, describe, evaluatorHash, scoreOf } from './combine.js';

const CAL_DIR = path.join(PATHS.out, 'calibration');
const EVALUATOR_PATH = path.join(PATHS.spike, 'evaluator.json');
const MIN_PASSES = 10;
const MAX_QUALITY_PREDICATES = 8;
const MAX_PREDICATE_WORDS = 100;
const HOLDBACK_SHARE = 0.2;
const MIN_HELD_PASSES = 2;
const FOLDS = 5;
const TARGET = { minPrecision: 0.8, idealPrecision: 0.9, minRecall: 0.7, maxFalsePass: 0.1 };
const BUDGET = { rounds: 20, decisionsUsd: 15, patienceAfterTarget: 3 };
const GRID = Array.from({ length: 19 }, (_, i) => +(0.05 * (i + 1)).toFixed(2));
const COMBINERS = ['all', 'k_of_n', 'weighted'];

const log = (...a) => console.log(`[opener-lab:calibrate ${new Date().toISOString().slice(11, 19)}]`, ...a);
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

// ── Metrics ────────────────────────────────────────────────────────────────

function metricsOf(counts) {
    const { tp, fp, fn, tn } = counts;
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    const falsePassRate = fp + tn ? fp / (fp + tn) : 0;
    const f05 = precision + recall ? (1.25 * precision * recall) / (0.25 * precision + recall) : 0;
    const meets = precision >= TARGET.minPrecision && recall >= TARGET.minRecall && falsePassRate <= TARGET.maxFalsePass;
    const shortfall =
        Math.max(0, TARGET.minPrecision - precision) + Math.max(0, TARGET.minRecall - recall) + Math.max(0, falsePassRate - TARGET.maxFalsePass);
    const r = (x) => +x.toFixed(3);
    return { precision: r(precision), recall: r(recall), falsePassRate: r(falsePassRate), f05: r(f05), meets, shortfall: r(shortfall), confusion: counts };
}

function confusion(lines, predict) {
    const c = { tp: 0, fp: 0, fn: 0, tn: 0 };
    for (const l of lines) {
        const p = predict(l);
        if (p && l.label) c.tp++;
        else if (p) c.fp++;
        else if (l.label) c.fn++;
        else c.tn++;
    }
    return c;
}

/** Meets targets first, then closest to targets, then F0.5 (precision-weighted). */
const keyOf = (m) => [m.meets ? 1 : 0, -m.shortfall, m.f05];
function isBetter(a, b) {
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] > b[k];
    return false;
}

// ── Fitting combiners ──────────────────────────────────────────────────────

function evaluatorFor(arch, gateThreshold, combiner) {
    return { predicates: arch.predicates, gate: { predicate: arch.gate, threshold: gateThreshold }, combiner };
}
const predictor = (ev) => (l) => decide(l.probs, ev).pass;

/** Coordinate descent over the gate and per-predicate thresholds, for 'all' or 'k_of_n' with a fixed k. */
function fitThresholdRule(train, arch, type, k) {
    const names = arch.quality;
    let gate = 0.5;
    let thresholds = Object.fromEntries(names.map((n) => [n, 0.5]));
    const build = (g, t) => evaluatorFor(arch, g, type === 'k_of_n' ? { type, thresholds: t, k } : { type, thresholds: t });
    let best = metricsOf(confusion(train, predictor(build(gate, thresholds))));
    for (let sweep = 0; sweep < 4; sweep++) {
        let changed = false;
        for (const param of ['__gate', ...names]) {
            for (const v of GRID) {
                const g = param === '__gate' ? v : gate;
                const t = param === '__gate' ? thresholds : { ...thresholds, [param]: v };
                const m = metricsOf(confusion(train, predictor(build(g, t))));
                if (isBetter(keyOf(m), keyOf(best))) {
                    best = m;
                    gate = g;
                    thresholds = t;
                    changed = true;
                }
            }
        }
        if (!changed) break;
    }
    return { ev: build(gate, thresholds), metrics: best };
}

/** L2-regularised, class-balanced logistic regression on the quality scores, then a gate and score threshold search. */
function fitWeighted(train, arch) {
    const names = arch.quality;
    const rows = train.filter((l) => names.every((n) => l.scores[n] != null));
    const pos = rows.filter((l) => l.label).length;
    const neg = rows.length - pos;
    const w = Object.fromEntries(names.map((n) => [n, 0]));
    let bias = 0;
    const lambda = 0.05;
    const lr = 0.5;
    for (let it = 0; it < 800 && pos && neg; it++) {
        const grad = Object.fromEntries(names.map((n) => [n, lambda * w[n]]));
        let gb = 0;
        for (const l of rows) {
            let z = bias;
            for (const n of names) z += w[n] * l.scores[n];
            const err = 1 / (1 + Math.exp(-z)) - (l.label ? 1 : 0);
            const weight = l.label ? rows.length / (2 * pos) : rows.length / (2 * neg);
            for (const n of names) grad[n] += (weight * err * l.scores[n]) / rows.length;
            gb += (weight * err) / rows.length;
        }
        for (const n of names) w[n] -= lr * grad[n];
        bias -= lr * gb;
    }
    let best = null;
    for (const g of GRID) {
        for (const t of GRID) {
            const ev = evaluatorFor(arch, g, { type: 'weighted', weights: { ...w }, bias, threshold: t });
            const m = metricsOf(confusion(train, predictor(ev)));
            if (!best || isBetter(keyOf(m), keyOf(best.metrics))) best = { ev, metrics: m };
        }
    }
    return best;
}

function fitCombiner(train, arch, type) {
    if (type === 'weighted') return fitWeighted(train, arch);
    if (type === 'all') return fitThresholdRule(train, arch, 'all');
    let best = null;
    for (let k = 1; k < arch.quality.length; k++) {
        const r = fitThresholdRule(train, arch, 'k_of_n', k);
        if (!best || isBetter(keyOf(r.metrics), keyOf(best.metrics))) best = r;
    }
    return best;
}

/** Pooled out-of-fold predictions for one combiner type. */
function crossValidate(tuning, arch, type) {
    const outOfFold = new Map();
    for (let f = 0; f < FOLDS; f++) {
        const train = tuning.filter((l) => l.fold !== f);
        const test = tuning.filter((l) => l.fold === f);
        const { ev } = fitCombiner(train, arch, type);
        for (const l of test) outOfFold.set(l.id, decide(l.probs, ev).pass);
    }
    return { metrics: metricsOf(confusion(tuning, (l) => outOfFold.get(l.id))), outOfFold };
}

// ── Architecture proposals ─────────────────────────────────────────────────

function validArchitecture(out, brandNames) {
    const gate = out?.gate;
    const quality = Object.entries(out?.predicates || {});
    if (!gate?.name || !gate?.instructions) return 'missing gate';
    if (quality.length < 1 || quality.length > MAX_QUALITY_PREDICATES) return `needs 1-${MAX_QUALITY_PREDICATES} quality predicates, got ${quality.length}`;
    const all = [[gate.name, { sees: 'context', polarity: gate.polarity, instructions: gate.instructions }], ...quality];
    const names = new Set();
    for (const [name, p] of all) {
        if (!/^[a-z_]{3,40}$/.test(name)) return `bad name ${name}`;
        if (names.has(name)) return `duplicate name ${name}`;
        names.add(name);
        if (!['line', 'context'].includes(p?.sees)) return `${name}: sees must be line or context`;
        if (!['positive', 'negative'].includes(p?.polarity)) return `${name}: polarity must be positive or negative`;
        const text = String(p.instructions || '').trim();
        if (!text || text.split(/\s+/).length > MAX_PREDICATE_WORDS) return `${name}: instructions empty or over ${MAX_PREDICATE_WORDS} words`;
        const leak = brandNames.find((b) => text.toLowerCase().includes(b));
        if (leak) return `${name}: mentions ${leak}`;
    }
    return null;
}

function toArch(out) {
    const predicates = {
        [out.gate.name]: { sees: 'context', polarity: out.gate.polarity, instructions: String(out.gate.instructions).trim() },
        ...Object.fromEntries(
            Object.entries(out.predicates).map(([n, p]) => [n, { sees: p.sees, polarity: p.polarity, instructions: String(p.instructions).trim() }])
        )
    };
    return { gate: out.gate.name, quality: Object.keys(out.predicates), predicates };
}

async function propose(client, ctx, current, result, history) {
    const show = (l) => ({
        line: l.line,
        human: l.label ? 'pass' : 'fail',
        humanFeedback: l.feedback || null,
        scores: Object.fromEntries(Object.entries(l.scores).map(([n, v]) => [n, v == null ? null : +v.toFixed(2)]))
    });
    const oof = result.cv.outOfFold;
    const falsePasses = ctx.tuning.filter((l) => oof.get(l.id) && !l.label).map(show);
    const missedPasses = ctx.tuning.filter((l) => !oof.get(l.id) && l.label).map(show);
    const correctPasses = ctx.tuning.filter((l) => oof.get(l.id) && l.label).slice(0, 8).map(show);
    const correctFails = seededShuffle(ctx.tuning.filter((l) => !oof.get(l.id) && !l.label), `cf-${history.length}`).slice(0, 12).map(show);

    const system = `You design an automated evaluator of cold-email opening lines written to Shopify founders. A human labelled lines pass (they would send it) or fail. Most lines fail.

Architecture you control:
- A grounding gate: one predicate that sees the store information and checks factual grounding only: claims supported by the store information, no invented sender experiences, relationships, purchases, visits or circumstances. A line that fails it fails regardless of anything else. You may reword it and choose its framing, but keep it about grounding and nothing else.
- 1 to ${MAX_QUALITY_PREDICATES} quality predicates: any concerns, any wording, each sees either the line only ('line') or the store information plus the line ('context'). Each is 'positive' (yes means good: "the line does X") or 'negative' (yes means bad: "the line does Y wrong"; its score is 1 - probability).
Each predicate is a yes/no question answered with a probability by the OpenAI Decisions API (a small judging model): clear, concrete, single-concern questions work best. Wording is reused across rounds when unchanged, so you can keep good predicates and change only the weak ones.

Code then fits three ways to combine the quality predicates (all must clear their thresholds; at least k of n clear; a learned weighted score) plus the gate threshold, and picks the one with the best 5-fold cross-validated result. You don't set thresholds.
Targets on cross-validation: precision >= 0.8 (ideally 0.9), recall >= 0.7, false-pass rate <= 0.1.

Study the cross-validated mistakes and the human's feedback, find what separates passes from fails, and design the next architecture. You may change anything: split a vague predicate into sharper ones, add a negatively framed predicate for a failure the human keeps naming, drop predicates that don't separate passes from fails, or start over. Look at the history so you don't repeat designs that already failed. Describe concerns in general terms; never mention specific brands, products or lines. Under ${MAX_PREDICATE_WORDS} words per predicate.
The human's reference examples have no store information attached, and their personal anecdotes come from the sender's real life; an anecdote in a generated line is invented.

Return JSON: {"analysis": string, "gate": {"name": snake_case, "polarity": "positive"|"negative", "instructions": string}, "predicates": {"<snake_case_name>": {"sees": "line"|"context", "polarity": "positive"|"negative", "instructions": string}, ...}}`;

    const user = JSON.stringify(
        {
            humanPrinciples: ctx.reference.principles,
            humanReferenceExamples: ctx.reference.goodExamples,
            current: { predicates: current.predicates, gate: current.gate, chosenCombiner: describe(result.ev), crossValidated: result.cvByType },
            history: history.map((h) => ({
                round: h.round,
                predicates: Object.fromEntries(Object.entries(h.arch.predicates).map(([n, p]) => [n, `${p.polarity}, ${p.sees}: ${p.instructions}`])),
                gate: h.arch.gate,
                best: h.combiner,
                cv: h.cv
            })),
            falsePasses,
            missedPasses,
            correctPasses,
            correctFails
        },
        null,
        2
    );
    const completion = await client.chat.completions.create({
        model: OPENAI.optimizerModel,
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
        ],
        response_format: { type: 'json_object' }
    });
    const out = JSON.parse(completion.choices[0].message.content);
    const problem = validArchitecture(out, ctx.brandNames);
    if (problem) return { problem, analysis: out.analysis };
    return { arch: toArch(out), analysis: out.analysis };
}

// ── Main ───────────────────────────────────────────────────────────────────

async function loadLines() {
    const sheets = (await fs.readdir(CAL_DIR))
        .filter((f) => f === 'opener_calibration_labels.csv' || f === 'labels-edits.csv' || /^labels-round\d+\.csv$/.test(f))
        .sort();
    const rows = [];
    for (const f of sheets) rows.push(...parse(await fs.readFile(path.join(CAL_DIR, f)), { columns: true, trim: true }));
    log(`Sheets: ${sheets.join(', ')}`);
    const labelled = rows.filter((r) => /^(y|n|yes|no|pass|fail)$/i.test(r.pass));
    if (labelled.length < rows.length) log(`Skipping ${rows.length - labelled.length} unlabelled lines`);
    const lines = [];
    for (const r of labelled) {
        const bundle = JSON.parse(await fs.readFile(path.join(PATHS.cache, `${r.domain}.json`), 'utf8'));
        lines.push({
            id: r.id,
            domain: r.domain,
            line: r.opening_line,
            label: /^(y|yes|pass)$/i.test(r.pass),
            feedback: r.feedback || '',
            codeOk: !codeChecks({ opening_line: r.opening_line }).failures.length,
            context: buildContext(bundle)
        });
    }
    return lines;
}

async function main() {
    const forceFreeze = process.argv.includes('--freeze');
    const all = await loadLines();
    await fs.writeFile(
        path.join(CAL_DIR, 'notes.json'),
        JSON.stringify(all.filter((l) => l.feedback).map((l) => ({ line: l.line, human: l.label ? 'pass' : 'fail', feedback: l.feedback })), null, 2)
    );
    const lines = all.filter((l) => l.codeOk);
    const passCount = lines.filter((l) => l.label).length;
    log(`${all.length} labels; ${all.length - lines.length} fail the code checks and are left out; ${passCount} pass, ${lines.length - passCount} fail`);
    if (passCount < MIN_PASSES) {
        log(`Only ${passCount} pass labels; need at least ${MIN_PASSES}.`);
        process.exit(2);
    }

    // Hold back 20% of each class (at least MIN_HELD_PASSES passes); fold the rest, stratified.
    const held = new Set();
    for (const group of [lines.filter((l) => l.label), lines.filter((l) => !l.label)]) {
        const n = Math.max(group[0]?.label ? MIN_HELD_PASSES : 0, Math.round(group.length * HOLDBACK_SHARE));
        seededShuffle(group, 'opener-lab-holdback-v2').slice(0, n).forEach((l) => held.add(l.id));
    }
    const tuning = lines.filter((l) => !held.has(l.id));
    const holdback = lines.filter((l) => held.has(l.id));
    for (const group of [tuning.filter((l) => l.label), tuning.filter((l) => !l.label)]) {
        seededShuffle(group, 'opener-lab-folds-v1').forEach((l, i) => (l.fold = i % FOLDS));
    }
    log(`tuning ${tuning.length} (${tuning.filter((l) => l.label).length} pass), held back ${holdback.length} (${holdback.filter((l) => l.label).length} pass)`);

    const reference = JSON.parse(await fs.readFile(path.join(PATHS.spike, 'reference.json'), 'utf8'));
    const keys = await resolveKeys({ client: DEFAULT_CLIENT_ID });
    await keys.close();
    initDecisions(keys.openai);
    const client = new OpenAI({ apiKey: keys.openai, maxRetries: 4 });
    const brandNames = [...new Set(all.map((l) => l.domain.split('.')[0].toLowerCase()))].filter((b) => b.length >= 5);
    const ctx = { tuning, reference, brandNames };

    let arch = toArch(JSON.parse(await fs.readFile(path.join(PATHS.spike, 'predicates.json'), 'utf8')));
    const cache = new Map(); // `${lineId}|${sees}|${instructions}` -> probability
    let spend = 0;
    const history = [];
    let sinceTarget = null;

    for (let round = 0; round < BUDGET.rounds && spend < BUDGET.decisionsUsd; round++) {
        // Score every line on any predicate wording not seen before (held-back lines too, for the end).
        await Promise.all(
            lines.map((l) =>
                limit(async () => {
                    const missing = Object.fromEntries(Object.entries(arch.predicates).filter(([, p]) => !cache.has(`${l.id}|${p.sees}|${p.instructions}`)));
                    if (Object.keys(missing).length) {
                        const r = await scoreLine(l.line, { domain: l.domain, context: l.context }, missing);
                        spend += r.usd;
                        for (const [n, p] of Object.entries(missing)) cache.set(`${l.id}|${p.sees}|${p.instructions}`, r.probs[n] ?? null);
                    }
                    l.probs = Object.fromEntries(Object.entries(arch.predicates).map(([n, p]) => [n, cache.get(`${l.id}|${p.sees}|${p.instructions}`)]));
                    l.scores = Object.fromEntries(Object.entries(arch.predicates).map(([n, p]) => [n, scoreOf(l.probs[n], p.polarity)]));
                })
            )
        );

        const cvByType = {};
        let bestType = null;
        let bestCv = null;
        for (const type of arch.quality.length > 1 ? COMBINERS : ['all', 'weighted']) {
            const cv = crossValidate(tuning, arch, type);
            cvByType[type] = cv.metrics;
            if (!bestCv || isBetter(keyOf(cv.metrics), keyOf(bestCv.metrics))) {
                bestCv = cv;
                bestType = type;
            }
        }
        const fit = fitCombiner(tuning, arch, bestType);
        const result = { ev: fit.ev, cv: bestCv, cvByType };
        const m = bestCv.metrics;
        history.push({ round, arch: structuredClone(arch), combiner: bestType, cv: m, inSample: fit.metrics, ev: fit.ev });
        log(
            `round ${round}: ${arch.quality.length} quality predicates [${arch.quality.join(', ')}], best ${bestType}; CV precision ${m.precision}, recall ${m.recall}, false-pass ${m.falsePassRate} ` +
                `(tp ${m.confusion.tp} fp ${m.confusion.fp} fn ${m.confusion.fn} tn ${m.confusion.tn}); Decisions $${spend.toFixed(3)}`
        );

        if (m.meets && m.precision >= TARGET.idealPrecision) break;
        if (m.meets && sinceTarget === null) sinceTarget = 0;
        if (sinceTarget !== null && sinceTarget++ >= BUDGET.patienceAfterTarget) break;
        if (round + 1 >= BUDGET.rounds) break;

        let next = null;
        for (let attempt = 0; attempt < 3 && !next; attempt++) {
            const p = await propose(client, ctx, arch, result, history);
            if (p.problem) log(`  proposal rejected (${p.problem})`);
            else {
                next = p.arch;
                history.at(-1).analysis = p.analysis;
            }
        }
        if (!next) {
            log('  three proposals in a row were invalid; stopping');
            break;
        }
        arch = next;
    }

    // Best round by cross-validation, then held-back labels once.
    const best = [...history].sort((a, b) => (isBetter(keyOf(a.cv), keyOf(b.cv)) ? -1 : isBetter(keyOf(b.cv), keyOf(a.cv)) ? 1 : 0))[0];
    for (const l of lines) {
        l.probs = Object.fromEntries(Object.entries(best.arch.predicates).map(([n, p]) => [n, cache.get(`${l.id}|${p.sees}|${p.instructions}`)]));
    }
    const evaluator = { model: OPENAI.decisionsModel, ...best.ev };
    evaluator.hash = evaluatorHash(evaluator);
    const heldMetrics = metricsOf(confusion(holdback, predictor(evaluator)));
    const candidate = {
        ...evaluator,
        description: describe(evaluator),
        crossValidated: best.cv,
        inSample: best.inSample,
        holdback: heldMetrics,
        round: best.round,
        rounds: history.length,
        decisionsSpendUsd: +spend.toFixed(4),
        frozenAt: new Date().toISOString()
    };
    await fs.writeFile(path.join(CAL_DIR, 'evaluator-candidate.json'), JSON.stringify(candidate, null, 2));
    await fs.writeFile(
        path.join(CAL_DIR, 'report.json'),
        JSON.stringify(
            {
                targets: TARGET,
                rounds: history.map(({ round, arch: a, combiner, cv, inSample, analysis }) => ({ round, predicates: a.predicates, gate: a.gate, combiner, cv, inSample, analysis })),
                best: best.round,
                holdback: heldMetrics,
                lines: lines.map((l) => ({
                    id: l.id,
                    line: l.line,
                    human: l.label,
                    evaluator: decide(l.probs, evaluator).pass,
                    heldBack: held.has(l.id),
                    feedback: l.feedback,
                    probs: l.probs
                }))
            },
            null,
            2
        )
    );

    log(`Best: round ${best.round}. ${candidate.description}`);
    for (const [n, p] of Object.entries(evaluator.predicates)) log(`  ${n} (${p.polarity}, ${p.sees}): ${p.instructions}`);
    log(`cross-validated: ${JSON.stringify(best.cv)}`);
    log(`held back:       ${JSON.stringify(heldMetrics)}`);
    if ((best.cv.meets && heldMetrics.meets) || forceFreeze) {
        await fs.writeFile(EVALUATOR_PATH, JSON.stringify(candidate, null, 2));
        log(`Frozen ${EVALUATOR_PATH} (hash ${evaluator.hash})${forceFreeze && !(best.cv.meets && heldMetrics.meets) ? ' (forced)' : ''}`);
    } else {
        log(`Not frozen: targets not met on ${best.cv.meets ? 'held-back labels' : 'cross-validation'}. Candidate in ${path.join(CAL_DIR, 'evaluator-candidate.json')}`);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
