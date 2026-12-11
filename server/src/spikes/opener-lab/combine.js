/**
 * How a frozen evaluator turns predicate probabilities into pass/fail.
 *
 * evaluator = {
 *   predicates: { name: { sees: 'line'|'context', polarity: 'positive'|'negative', instructions } },
 *   gate:     { predicate, threshold }        factual grounding, applied on its own
 *   combiner: { type: 'all',      thresholds: { name: t } }              every quality predicate clears its threshold
 *           | { type: 'k_of_n',   thresholds: { name: t }, k }           at least k of them clear
 *           | { type: 'weighted', weights: { name: w }, bias, threshold } logistic score clears the threshold
 * }
 * A predicate's score is its probability, or 1 - probability when it is negatively
 * framed ("the line does X wrong"), so a higher score is always better.
 * A missing probability (refusal) counts as a fail.
 */
import crypto from 'crypto';

export const scoreOf = (prob, polarity) => (prob == null ? null : polarity === 'negative' ? 1 - prob : prob);

export function qualityNames(ev) {
    return Object.keys(ev.predicates).filter((n) => n !== ev.gate.predicate);
}

export function weightedScore(scores, combiner) {
    let z = combiner.bias;
    for (const [n, w] of Object.entries(combiner.weights)) z += w * scores[n];
    return 1 / (1 + Math.exp(-z));
}

/** @returns {{ pass: boolean, failed: string[] }} */
export function decide(probs, ev) {
    if (!probs) return { pass: false, failed: ['no_scores'] };
    const scores = Object.fromEntries(Object.entries(ev.predicates).map(([n, p]) => [n, scoreOf(probs[n], p.polarity)]));
    const failed = [];
    const g = scores[ev.gate.predicate];
    if (g == null || g < ev.gate.threshold) failed.push(ev.gate.predicate);
    const names = qualityNames(ev);
    if (names.some((n) => scores[n] == null)) return { pass: false, failed: [...failed, ...names.filter((n) => scores[n] == null)] };

    const c = ev.combiner;
    if (c.type === 'weighted') {
        if (weightedScore(scores, c) < c.threshold) failed.push('weighted_score');
    } else {
        const below = names.filter((n) => scores[n] < c.thresholds[n]);
        const need = c.type === 'k_of_n' ? c.k : names.length;
        if (names.length - below.length < need) failed.push(...below);
    }
    return { pass: failed.length === 0, failed };
}

export function evaluatorHash(ev) {
    const { model, predicates, gate, combiner } = ev;
    return crypto.createHash('sha256').update(JSON.stringify({ model, predicates, gate, combiner })).digest('hex').slice(0, 12);
}

export function describe(ev) {
    const c = ev.combiner;
    const fmt = (n) => `${n} (${ev.predicates[n].polarity}, sees ${ev.predicates[n].sees})`;
    const head = `Gate: ${fmt(ev.gate.predicate)} score >= ${ev.gate.threshold}.`;
    if (c.type === 'weighted') {
        return `${head} Then a weighted score: sigmoid(${c.bias.toFixed(2)} + ${Object.entries(c.weights).map(([n, w]) => `${w.toFixed(2)}*${n}`).join(' + ')}) >= ${c.threshold}.`;
    }
    const rule = c.type === 'k_of_n' ? `at least ${c.k} of these clear their thresholds` : 'all of these clear their thresholds';
    return `${head} Then ${rule}: ${qualityNames(ev).map((n) => `${fmt(n)} >= ${c.thresholds[n]}`).join(', ')}.`;
}
