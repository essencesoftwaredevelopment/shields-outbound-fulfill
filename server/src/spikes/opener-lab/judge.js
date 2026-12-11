/**
 * LLM-as-a-judge: predicts whether the labeller would approve an opening line.
 *
 * The judge gets the labeller's writing preferences, their approved and rejected
 * lines with feedback (the examples), the store information and the line.
 * Two modes:
 *   direct:   returns grounded + verdict straight away
 *   reasoned: writes an analysis first, then grounded + verdict
 * A line passes only if it is grounded and the verdict is pass; grounding is
 * reported on its own so it stays an independent requirement.
 */
import { OpenAI } from 'openai';
import { costOf } from './generate.js';

const VERDICT = { type: 'string', enum: ['pass', 'fail'] };
const GROUNDED = { type: 'boolean', description: 'false if the line states or implies anything the store information does not support, including invented sender experiences' };

const SCHEMAS = {
    direct: {
        name: 'judgement',
        strict: true,
        schema: { type: 'object', additionalProperties: false, required: ['grounded', 'verdict'], properties: { grounded: GROUNDED, verdict: VERDICT } }
    },
    reasoned: {
        name: 'judgement',
        strict: true,
        schema: {
            type: 'object',
            additionalProperties: false,
            required: ['analysis', 'grounded', 'verdict'],
            properties: {
                analysis: { type: 'string', description: 'How the labeller would react to this line and why, compared with their approved and rejected lines.' },
                grounded: GROUNDED,
                verdict: VERDICT
            }
        }
    }
};

// Models without a price in generate.js still run; their cost is reported from token counts only.
function costFor(usage, model) {
    try {
        return costOf(usage, model);
    } catch {
        return { input: usage?.prompt_tokens || 0, output: usage?.completion_tokens || 0, reasoning: usage?.completion_tokens_details?.reasoning_tokens || 0, usd: 0, unpriced: true };
    }
}

let client = null;
export function initJudge(apiKey) {
    client = new OpenAI({ apiKey, maxRetries: 4 });
}

/** The labeller's current rubric; it wins over older notes on individual lines. */
function rubricBlock(reference) {
    if (!reference.rubric?.length) return '';
    return `
Their current rubric (written after their earlier labels; where an older note on a line below disagrees, the rubric wins):
${reference.rubric.map((p) => `- ${p}`).join('\n')}
`;
}

/** The system message: identical for every line judged with the same examples, so OpenAI can cache it. */
export function buildJudgePrompt({ reference, examples, passShare }) {
    const fmt = (e) => `- "${e.line}"${e.feedback ? ` (their note: ${e.feedback})` : ''}`;
    const approved = examples.filter((e) => e.label);
    const rejected = examples.filter((e) => !e.label);
    return `You predict whether one specific person would approve an opening line written for a cold email to a Shopify store founder. They are strict: they approved about ${Math.round(passShare * 100)}% of the lines they reviewed.

Their writing preferences:
${reference.principles.map((p) => `- ${p}`).join('\n')}
${rubricBlock(reference)}
Lines they wrote themselves as good examples (the personal anecdotes come from their real life; a generated line that invents an anecdote or experience is not grounded):
${reference.goodExamples.map((e) => `- "${e}"`).join('\n')}

Generated lines they approved:
${approved.map(fmt).join('\n')}

Generated lines they rejected:
${rejected.map(fmt).join('\n')}

The user message has the store information the line was written from, then the line. Judge it the way this person would. "grounded" is false if the line states or implies anything the store information doesn't support.`;
}

/**
 * @param {{ system: string, context: string, line: string, model: string, mode: 'direct'|'reasoned', reasoningEffort?: string }} p
 */
export async function judgeLine({ system, context, line, model, mode, reasoningEffort }) {
    const completion = await client.chat.completions.create({
        model,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: `Store information:\n${context}\n\nOpening line:\n${line}` }
        ],
        response_format: { type: 'json_schema', json_schema: SCHEMAS[mode] }
    });
    const out = JSON.parse(completion.choices[0].message.content);
    return {
        ...out,
        pass: out.grounded === true && out.verdict === 'pass',
        cost: costFor(completion.usage, model),
        cachedTokens: completion.usage?.prompt_tokens_details?.cached_tokens || 0
    };
}

// ── Pairwise: which of two lines for the same store would the labeller prefer? ──

const CHOICE = { type: 'string', enum: ['A', 'B'] };
const PAIR_SCHEMAS = {
    direct: {
        name: 'preference',
        strict: true,
        schema: { type: 'object', additionalProperties: false, required: ['preferred'], properties: { preferred: CHOICE } }
    },
    reasoned: {
        name: 'preference',
        strict: true,
        schema: {
            type: 'object',
            additionalProperties: false,
            required: ['analysis', 'preferred'],
            properties: {
                analysis: { type: 'string', description: 'How the labeller would react to each line and why one would win, compared with their approved and rejected lines.' },
                preferred: CHOICE
            }
        }
    }
};

/** The system message for comparing two lines; identical for every pair judged with the same examples. */
export function buildPairPrompt({ reference, examples }) {
    const fmt = (e) => `- [${e.domain}] "${e.line}"${e.feedback ? ` (their note: ${e.feedback})` : ''}`;
    return `You predict which of two opening lines one specific person would prefer. Both lines were written for a cold email to the same Shopify store founder, from the same store information. They are strict and approve few lines.

Their writing preferences:
${reference.principles.map((p) => `- ${p}`).join('\n')}
${rubricBlock(reference)}
Lines they wrote themselves as good examples (the personal anecdotes come from their real life; a generated line that invents an anecdote or experience is worse for it):
${reference.goodExamples.map((e) => `- "${e}"`).join('\n')}

Generated lines they approved, with the store each was written for:
${examples.filter((e) => e.label).map(fmt).join('\n')}

Generated lines they rejected:
${examples.filter((e) => !e.label).map(fmt).join('\n')}

The user message has the store information, then line A and line B. Pick the one this person would rather send. A line that invents an experience or states facts the store information doesn't support loses.`;
}

/**
 * @param {{ system: string, context: string, a: string, b: string, model: string, mode: 'direct'|'reasoned', reasoningEffort?: string }} p
 */
export async function judgePair({ system, context, a, b, model, mode, reasoningEffort }) {
    const completion = await client.chat.completions.create({
        model,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: `Store information:\n${context}\n\nLine A:\n${a}\n\nLine B:\n${b}` }
        ],
        response_format: { type: 'json_schema', json_schema: PAIR_SCHEMAS[mode] }
    });
    const out = JSON.parse(completion.choices[0].message.content);
    return { ...out, cost: costFor(completion.usage, model), cachedTokens: completion.usage?.prompt_tokens_details?.cached_tokens || 0 };
}

// ── Compliment check ───────────────────────────────────────────────────────
// One narrow question per line, asked without the store information: does the writer react personally
// (compliment, delight, surprise, humour), or only describe what the store does?

const COMPLIMENT_SCHEMA = {
    name: 'compliment',
    strict: true,
    schema: { type: 'object', additionalProperties: false, required: ['compliment'], properties: { compliment: { type: 'boolean' } } }
};

const COMPLIMENT_SYSTEM = `You check the opening line of a cold email to the founder of an online store.

Answer true if the line gives a human reaction to something about the store, in a conversational voice: a compliment, delight, admiration, believable surprise, light humour, relating it to oneself, a casual take on why it's good, or warmly saying what it does for the people it serves.
Answer false only if the line is a report: it tells the founder what they do or what they care about, and at most adds an abstract verdict such as "shows real care", "builds trust" or "brings producers to one place", with no reaction of its own.

The labeller's own example of the difference:
- A report, so false: "You curate coffees from multiple Indian roasters, bringing small regional producers to one accessible place."
- A reaction, so true: "It's amazing that you curate coffees from multiple Indian roasters and that you can bring small regional producers to one accessible place."

Judge only whether there is a reaction, not whether the line is well written or true.`;

export const COMPLIMENT_MODEL = process.env.OPENER_LAB_COMPLIMENT_MODEL || 'gpt-6.1-sol';

/** Whether a line says its compliment out loud. */
export async function isCompliment(line) {
    const completion = await client.chat.completions.create({
        model: COMPLIMENT_MODEL,
        messages: [
            { role: 'system', content: COMPLIMENT_SYSTEM },
            { role: 'user', content: line }
        ],
        response_format: { type: 'json_schema', json_schema: COMPLIMENT_SCHEMA }
    });
    return { compliment: JSON.parse(completion.choices[0].message.content).compliment, cost: costFor(completion.usage, COMPLIMENT_MODEL) };
}
