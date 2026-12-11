import test from 'node:test';
import assert from 'node:assert/strict';
import {
    FOUNDER_EXTRACT_MODELS,
    PERSONALIZATION_MODELS,
    DEFAULT_FOUNDER_EXTRACT_MODEL,
    DEFAULT_PERSONALIZATION_MODEL,
    founderExtractModelFromFeatures,
    personalizationModelFromFeatures,
    personalizationCostUsd
} from '../aiModels.js';
import { validateFeaturesPatch } from '../db/featureFlagRegistry.js';

test('model settings fall back to the default when unset or unknown', () => {
    assert.equal(founderExtractModelFromFeatures({}), null);
    assert.equal(founderExtractModelFromFeatures({ founderExtractModel: 'gpt-5-mini' }), null);
    assert.equal(founderExtractModelFromFeatures({ founderExtractModel: 'gpt-6-luna' }), 'gpt-6-luna');
    assert.equal(personalizationModelFromFeatures(null), null);
    assert.equal(personalizationModelFromFeatures({ personalizationModel: 'gpt-6.1-terra' }), 'gpt-6.1-terra');
});

test('defaults are offered and every first-line model has a price', () => {
    assert.ok(FOUNDER_EXTRACT_MODELS.some((m) => m.value === DEFAULT_FOUNDER_EXTRACT_MODEL));
    assert.ok(PERSONALIZATION_MODELS.some((m) => m.value === DEFAULT_PERSONALIZATION_MODEL));
    for (const m of PERSONALIZATION_MODELS) assert.equal(m.price.length, 2, m.value);
});

test('first-line cost uses the picked model, else the default price', () => {
    assert.equal(personalizationCostUsd('gpt-6-luna', 1_000_000, 1_000_000), 0.6);
    assert.equal(personalizationCostUsd('gpt-6.1-terra', 1_000_000, 0), 1);
    assert.equal(personalizationCostUsd('retired-model', 1_000_000, 1_000_000), 0.6);
});

test('the settings form accepts listed models and rejects others', () => {
    assert.equal(validateFeaturesPatch({ personalizationModel: 'gpt-5.4-mini' }).ok, true);
    assert.equal(validateFeaturesPatch({ founderExtractModel: 'gpt-5-mini' }).ok, false);
});
