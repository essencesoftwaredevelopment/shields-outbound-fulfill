/**
 * Generation for the opener lab.
 *
 * - generateLine: a candidate system prompt + the brand context → { opening_line }.
 *   The output contract lives here in code, not in the prompt.
 * - baselineLine: the production prompt, called exactly as production calls it.
 */
import { OpenAI } from 'openai';
import {
    buildNewPrompt,
    formatProductsForNewPrompt,
    isB2B,
    parseNewPromptResponse,
    stripHtml
} from '../../services/personalization/strategies/ecom.js';
import { OPENAI } from './config.js';

// USD per million tokens; reasoning tokens bill as output. gpt-5-mini is from
// src/utils/pricing.js; gpt-5 and gpt-6.1-terra are public list prices (Dec 2026).
export const PRICES = {
    'gpt-5-mini': { input: 0.25, output: 2.0 },
    'gpt-5': { input: 1.25, output: 10.0 },
    'gpt-6.1-terra': { input: 1.0, output: 5.0 },
    'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
    // Given by the user 2026-12-10.
    'gpt-6.1-sol': { input: 2.0, cachedInput: 0.1, output: 10.0 }
};

export const OUTPUT_SCHEMA = {
    name: 'opening_line',
    strict: true,
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['opening_line'],
        properties: {
            opening_line: {
                type: ['string', 'null'],
                description: 'The opening line, or null if nothing about this store is worth writing about.'
            }
        }
    }
};

let client = null;
export function initOpenAI(apiKey) {
    client = new OpenAI({ apiKey, maxRetries: 4 });
}

export function costOf(usage, model = OPENAI.generatorModel) {
    const price = PRICES[model];
    if (!price) throw new Error(`No price for ${model}; add it to PRICES in generate.js`);
    const input = usage?.prompt_tokens || 0;
    const output = usage?.completion_tokens || 0;
    const reasoning = usage?.completion_tokens_details?.reasoning_tokens || 0;
    const cached = price.cachedInput != null ? usage?.prompt_tokens_details?.cached_tokens || 0 : 0;
    const usd = ((input - cached) * price.input + cached * (price.cachedInput ?? price.input) + output * price.output) / 1e6;
    return { input, output, reasoning, usd };
}

/**
 * @param {string} systemPrompt
 * @param {string} contextText
 * @param {{ model?: string }} [opts]
 */
export async function generateLine(
    systemPrompt,
    contextText,
    { model = OPENAI.generatorModel, reasoningEffort = OPENAI.generatorReasoningEffort } = {}
) {
    const completion = await client.chat.completions.create({
        model,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: contextText }
        ],
        response_format: { type: 'json_schema', json_schema: OUTPUT_SCHEMA }
    });
    const raw = completion.choices?.[0]?.message?.content || '';
    let output = null;
    try {
        output = JSON.parse(raw);
    } catch {
        output = null;
    }
    return { output, raw, cost: costOf(completion.usage, model) };
}

/** Production's product prep: first 3 products, B2B items removed. */
export function productionProducts(bundle) {
    return (bundle.products?.items || []).slice(0, 3).filter((p) => {
        const combined = `${p.title || ''} ${stripHtml(p.body_html || '')} ${(p.tags || []).join(', ')}`;
        return !isB2B(combined);
    });
}

/** The production prompt as production runs it. 'invalid' maps to a null line. */
export async function baselineLine(bundle) {
    const products = productionProducts(bundle);
    if (!products.length) return { output: { opening_line: null }, raw: 'no products', cost: costOf() };
    const prompt = buildNewPrompt({ domain: bundle.domain, productList: formatProductsForNewPrompt(products) });
    const completion = await client.chat.completions.create({
        model: 'gpt-5-mini',
        messages: [{ role: 'user', content: prompt }]
    });
    const raw = completion.choices?.[0]?.message?.content?.trim() || '';
    const parsed = parseNewPromptResponse(raw);
    const output = !parsed || parsed.invalid
        ? { opening_line: null }
        : { opening_line: parsed.firstLine, product_title: parsed.productTitle };
    return { output, raw, cost: costOf(completion.usage, 'gpt-5-mini') };
}
