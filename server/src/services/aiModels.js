/**
 * OpenAI models an agency can pick for the founder finder and for ecom first
 * lines (featureFlagRegistry: founderExtractModel / personalizationModel).
 *
 * OpenAI retires models on a schedule (developers.openai.com/api/docs/deprecations):
 * gpt-5-mini went on 2026-12-11 and broke both stages. Keep `retires` current so
 * the settings page shows it, and drop a model from its list once it is gone.
 * Every model here must accept `reasoning effort: low`. `price` is USD per 1M
 * input / output tokens, standard tier, for the stage's cost estimate.
 */

export const FOUNDER_EXTRACT_MODELS = [
    // Matched gpt-5-mini's founder on 54/60 replayed searches (Dec 2026).
    { value: 'gpt-5.4-nano', label: 'gpt-5.4-nano (default)', retires: '2027-04-01' },
    // 51/60, ~2.5x cheaper per lookup than nano, fastest, no retirement date.
    { value: 'gpt-6-luna', label: 'gpt-6-luna (cheapest)' },
    { value: 'gpt-5.4-mini', label: 'gpt-5.4-mini' }
];
export const DEFAULT_FOUNDER_EXTRACT_MODEL = 'gpt-5.4-nano';

export const PERSONALIZATION_MODELS = [
    // Same cost as nano at low effort (~$0.20 / 1k lines), and like terra it
    // answers "invalid" for stores with nothing to compliment (Dec 2026 compare).
    { value: 'gpt-6-luna', label: 'gpt-6-luna (default)', price: [0.10, 0.50] },
    { value: 'gpt-5.4-nano', label: 'gpt-5.4-nano', retires: '2027-04-01', price: [0.20, 1.25] },
    { value: 'gpt-5.4-mini', label: 'gpt-5.4-mini', price: [0.75, 4.50] },
    // OpenAI's named replacement for gpt-5-mini; ~7x the cost of luna.
    { value: 'gpt-6.1-terra', label: 'gpt-6.1-terra (highest quality)', price: [1.00, 5.00] }
];
export const DEFAULT_PERSONALIZATION_MODEL = 'gpt-6-luna';

/** Registry options with the retirement date in the label. */
export function modelOptions(models) {
    return models.map(({ value, label, retires }) => ({
        value,
        label: retires ? `${label}, retires ${retires}` : label
    }));
}

function pick(value, models) {
    return models.some((m) => m.value === value) ? value : null;
}

/** Agency-picked founder model, or null to use the host/default model. */
export function founderExtractModelFromFeatures(features) {
    return pick(features?.founderExtractModel, FOUNDER_EXTRACT_MODELS);
}

/** USD estimate for a personalization run; unknown models use the default's price. */
export function personalizationCostUsd(model, inputTokens, outputTokens) {
    const entry = PERSONALIZATION_MODELS.find((m) => m.value === model)
        || PERSONALIZATION_MODELS.find((m) => m.value === DEFAULT_PERSONALIZATION_MODEL);
    const [inRate, outRate] = entry.price;
    return (inputTokens * inRate + outputTokens * outRate) / 1_000_000;
}

/** Agency-picked first-line model, or null to use the default. */
export function personalizationModelFromFeatures(features) {
    return pick(features?.personalizationModel, PERSONALIZATION_MODELS);
}
