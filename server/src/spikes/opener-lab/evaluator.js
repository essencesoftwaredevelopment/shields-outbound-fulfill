/**
 * Decisions API scoring: each predicate gets a probability for an opening line.
 * Predicates with sees='line' get only the line; sees='context' also get the
 * store information. How probabilities become pass/fail lives in combine.js.
 */
import { OPENAI } from './config.js';

const PRICE_PER_M_INPUT = 0.1; // gpt-6-luna Decisions, src/utils/pricing.js
const MAX_ATTEMPTS = 5;
const QUESTIONS_PER_REQUEST = 5;

let apiKey = null;
export function initDecisions(key) {
    apiKey = key;
}

async function decide(input, questions) {
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const res = await fetch(OPENAI.decisionsUrl, {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: OPENAI.decisionsModel, input, questions }),
                signal: AbortSignal.timeout(60_000)
            });
            const text = await res.text();
            if (res.ok) {
                const body = JSON.parse(text);
                const out = {};
                for (const a of body.answers || []) {
                    const p = Number(a.probability);
                    out[a.name] = a.type === 'refusal' || !Number.isFinite(p) ? null : p;
                }
                return { answers: out, inputTokens: Number(body?.usage?.input_tokens) || 0 };
            }
            lastError = `HTTP ${res.status} ${text.slice(0, 200)}`;
            if (res.status !== 429 && res.status < 500) break;
        } catch (err) {
            lastError = err?.message || String(err);
        }
        await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1) + Math.random() * 500));
    }
    throw new Error(`Decisions failed: ${lastError}`);
}

/**
 * @param {string} line
 * @param {{ domain: string, context: string }} brand
 * @param {Record<string, { sees: 'line'|'context', instructions: string }>} predicates
 * @returns {Promise<{ probs: Record<string, number|null>, usd: number }>}
 */
export async function scoreLine(line, brand, predicates) {
    const groups = { line: [], context: [] };
    for (const [name, p] of Object.entries(predicates)) groups[p.sees].push({ type: 'predicate', name, instructions: p.instructions });

    const inputs = {
        line: `Opening line of a cold email to the founder of ${brand.domain}:\n"${line}"`,
        context: `Store information:\n${brand.context}\n\n---\n\nOpening line of a cold email to the founder of this store:\n"${line}"`
    };
    const requests = [];
    for (const [k, qs] of Object.entries(groups)) {
        for (let i = 0; i < qs.length; i += QUESTIONS_PER_REQUEST) requests.push(decide(inputs[k], qs.slice(i, i + QUESTIONS_PER_REQUEST)));
    }
    const results = await Promise.all(requests);
    const probs = Object.assign({}, ...results.map((r) => r.answers));
    const tokens = results.reduce((s, r) => s + r.inputTokens, 0);
    return { probs, usd: (tokens * PRICE_PER_M_INPUT) / 1e6 };
}
