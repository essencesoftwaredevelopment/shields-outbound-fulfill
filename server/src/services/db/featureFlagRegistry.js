/**
 * Registry of every per-agency feature flag stored in agency_settings.features.
 *
 * Single source of truth for the settings UI (labels, descriptions, types,
 * defaults) and for validating writes. Readers of the flags stay where they
 * are (agencySettings.js helpers, shopping-audit services, etc.) — this file
 * only describes them. Add a new flag here when you add a reader for it.
 *
 * Types:
 *   boolean  — true/false; absent means `default`
 *   enum     — one of `options`; absent means `default`
 *   number   — finite number; absent means `default`
 *   object   — flat object of `fields` (each number|string); absent = defaults
 */
import {
    FOUNDER_EXTRACT_MODELS,
    DEFAULT_FOUNDER_EXTRACT_MODEL,
    PERSONALIZATION_MODELS,
    DEFAULT_PERSONALIZATION_MODEL,
    modelOptions
} from '../aiModels.js';

export const FEATURE_FLAG_GROUPS = [
    { id: 'product', label: 'Product features' },
    { id: 'pipeline', label: 'Pipeline & rate limits' },
    { id: 'shoppingAudit', label: 'Shopping audit tuning' }
];

export const FEATURE_FLAGS = [
    {
        key: 'dealFlow',
        group: 'product',
        type: 'boolean',
        default: false,
        label: 'Deal Flow tab',
        description: 'Kanban board of interested leads in the client view (Interested → Follow Up → Meeting Booked → Won / Lost).'
    },
    {
        key: 'shoppingAudit',
        group: 'product',
        type: 'boolean',
        default: false,
        label: 'Shopping audit pipeline',
        description: 'Allows running the Shopping-ad audit enrichment for this agency\'s clients. Spends Serper + OpenAI per domain.',
        envOverride: 'SHOPPING_AUDIT_ENABLED'
    },
    {
        key: 'autoresponderShoppingAudit',
        group: 'product',
        type: 'boolean',
        default: false,
        label: 'Audit preview in interested replies',
        description: 'The interested-reply autoresponder builds the shopping-audit preview instead of the legacy list-growth popup. Independent of the pipeline flag above.'
    },
    {
        key: 'replyResearchAgent',
        group: 'product',
        type: 'boolean',
        default: false,
        label: 'Reply research agent',
        description: 'Runs the durable lead-research workflow (web research → brief → draft) before drafting interested replies. Spends Serper + OpenAI per interested lead.'
    },
    {
        key: 'closeLeads',
        group: 'product',
        type: 'boolean',
        default: false,
        label: 'Close.com leads on positive replies and bookings',
        description: 'When a lead replies interested, create a lead in Close (company, founder name, title, email, phone from the Enrow lookup, website) or link the existing one with that email, so it can be dialed from Close. The ntfy alert and review page link to it. When a prospect books on Calendly, the meeting, their booking form answers, phone number and Klaviyo assessment answers are added to the lead too, and its status becomes "Intro Call Booked" (unless it is "Client"). Needs a Close API key in the API Vault.'
    },
    {
        key: 'closeClients',
        group: 'product',
        type: 'object',
        label: 'Close clients',
        description: 'Limit Close leads to these client IDs (comma-separated). Leave blank for every client of this agency.',
        fields: [
            { key: 'ids', type: 'string', label: 'Client IDs', placeholder: 'all clients' }
        ]
    },
    {
        key: 'calendlyDomainMatch',
        group: 'product',
        type: 'object',
        label: 'Calendly same-domain bookings',
        description: 'What happens when a colleague of a lead books a Calendly call. "Interested leads": every lead at the booker\'s company domain who replied with interest counts as "Meeting Booked", which stops their follow-ups. "All leads": every lead at that domain does, but only when the booker is not a lead. Enter client IDs, comma-separated; blank is off. Personal email domains (gmail.com etc.) never match.',
        fields: [
            { key: 'interestedIds', type: 'string', label: 'Interested leads (client IDs)', placeholder: 'off' },
            { key: 'ids', type: 'string', label: 'All leads (client IDs)', placeholder: 'off' }
        ]
    },
    {
        key: 'callAnalysisInternalDomains',
        group: 'product',
        type: 'object',
        label: 'Call analysis: your own email domains',
        description: 'Email domains your team uses (comma-separated, e.g. essenceretention.com). Fathom recordings with only these attendees are treated as internal meetings and never analysed. The recorder\'s own domain is always included.',
        fields: [
            { key: 'domains', type: 'string', label: 'Domains', placeholder: 'yourcompany.com' }
        ]
    },
    {
        key: 'closeLeadStatus',
        group: 'product',
        type: 'object',
        label: 'Close lead status',
        description: 'Status new Close leads are created in, by its name in Close (default "Potential"). Leads that already exist in Close keep their status until they book a call.',
        fields: [
            { key: 'label', type: 'string', label: 'Status name', placeholder: 'Potential' }
        ]
    },
    {
        key: 'trykittPaidAccount',
        group: 'pipeline',
        type: 'boolean',
        default: true,
        label: 'TryKitt paid account',
        description: 'Off = the agency\'s TryKitt key is on the free tier: verification is capped at 20 requests/min and 2 concurrent calls, and pauses with TRYKITT_THROTTLED instead of failing.'
    },
    {
        key: 'enrowFallback',
        group: 'pipeline',
        type: 'boolean',
        default: false,
        label: 'Enrow email-finder fallback',
        description: 'Founders TryKitt finds no email for are retried with Enrow (1 credit per email found, misses are free). Enrow hits count as verified. Needs an Enrow key in the API Vault.'
    },
    {
        key: 'enrowVerifyRisky',
        group: 'pipeline',
        type: 'boolean',
        default: false,
        label: 'Enrow re-check of risky emails',
        description: 'Emails TryKitt verifies as risky / unknown (catch-all) are re-checked with Enrow\'s verifier and become valid or invalid (0.25 credits each). Needs an Enrow key in the API Vault.'
    },
    {
        key: 'enrowPhoneLookup',
        group: 'pipeline',
        type: 'boolean',
        default: false,
        label: 'Enrow phone lookup on positive replies',
        description: 'When a lead replies interested, look up the lead\'s mobile number with Enrow and show it in the ntfy alert and on the review page. A number in the lead\'s own reply is used first, with no search. Otherwise searches only when we find a confident LinkedIn profile for the lead (no name + domain guesses). Enrow charges 40 credits per search at launch, found or not; each contact is searched once. Needs an Enrow key in the API Vault and phone search on the Enrow plan.'
    },
    {
        key: 'enrowClients',
        group: 'pipeline',
        type: 'object',
        label: 'Enrow clients',
        description: 'Limit the Enrow options to these client IDs (comma-separated). Leave blank to use Enrow for every client of this agency.',
        fields: [
            { key: 'ids', type: 'string', label: 'Client IDs', placeholder: 'all clients' }
        ]
    },
    {
        key: 'founderDecisionsVerify',
        group: 'pipeline',
        type: 'boolean',
        default: true,
        label: 'Verify founders with OpenAI Decisions',
        description: 'After a founder name passes the search-evidence check, ask the OpenAI Decisions API (gpt-6-luna) whether that person really runs the store, and drop names below the threshold. ~$0.0001 per founder. If the API errors, the name is kept.'
    },
    {
        key: 'founderDecisionsThreshold',
        group: 'pipeline',
        type: 'number',
        default: 0.5,
        min: 0,
        max: 1,
        label: 'Founder Decisions threshold',
        description: 'Minimum Decisions probability (0–1) for a founder name to be kept. Higher = fewer wrong names, but more real founders dropped.'
    },
    {
        key: 'founderExtractModel',
        group: 'pipeline',
        type: 'enum',
        options: modelOptions(FOUNDER_EXTRACT_MODELS),
        default: DEFAULT_FOUNDER_EXTRACT_MODEL,
        label: 'Founder finder model',
        description: 'OpenAI model that reads the Google results and names the store founder. Applies to founder lookups that start after you save. Switch before a model\'s retirement date: a retired model makes every lookup come back Not Found.'
    },
    {
        key: 'personalizationModel',
        group: 'pipeline',
        type: 'enum',
        options: modelOptions(PERSONALIZATION_MODELS),
        default: DEFAULT_PERSONALIZATION_MODEL,
        label: 'First-line model',
        description: 'OpenAI model that writes e-commerce first lines (the product-prompt personalization). Applies to personalization batches that start after you save. Switch before a model\'s retirement date.'
    },
    {
        key: 'siteOpeners',
        group: 'pipeline',
        type: 'boolean',
        default: false,
        label: 'First lines from store websites',
        description: 'E-commerce first lines are written from the store\'s about page, then its homepage, then its products, using the first that gives a usable line; a store with none gets no first line. Replaces the product-prompt first line. Uses the first-line model above.'
    },
    {
        key: 'enrichmentRunner',
        group: 'pipeline',
        type: 'enum',
        options: [
            { value: 'pm2', label: 'PM2 worker (default)' },
            { value: 'vercel', label: 'Vercel Workflows' }
        ],
        default: 'pm2',
        label: 'Enrichment runner',
        description: 'Where enrichment jobs execute. "Vercel Workflows" is the durable runner validated in production; PM2 is the legacy server queue. The ENRICHMENT_RUNNER host env, when set to vercel, wins for every agency.',
        envOverride: 'ENRICHMENT_RUNNER',
        envOverrideValue: 'vercel'
    },
    {
        key: 'rateLimits',
        group: 'pipeline',
        type: 'object',
        label: 'API rate limit overrides',
        description: 'Per-agency caps that override the host defaults (and the free-tier TryKitt caps). Leave a field blank to keep the default.',
        fields: [
            { key: 'serper', type: 'number', label: 'Serper (req/min)', min: 1 },
            { key: 'openai', type: 'number', label: 'OpenAI (req/min)', min: 1 },
            { key: 'trykitt', type: 'number', label: 'TryKitt (req/min)', min: 1 },
            { key: 'trykittConcurrency', type: 'number', label: 'TryKitt concurrency', min: 1 }
        ]
    },
    {
        key: 'serperGeo',
        group: 'shoppingAudit',
        type: 'object',
        label: 'Serper geo',
        description: 'Country (gl) and language (hl) sent with Serper Shopping searches. Default us / en.',
        fields: [
            { key: 'gl', type: 'string', label: 'Country (gl)', placeholder: 'us' },
            { key: 'hl', type: 'string', label: 'Language (hl)', placeholder: 'en' }
        ]
    },
    {
        key: 'headlessMinPrice',
        group: 'shoppingAudit',
        type: 'number',
        default: 75,
        min: 0,
        label: 'Headless rescue min price (USD)',
        description: 'Only products priced at or above this run the headless Shopping rescue when Serper finds no match.'
    },
    {
        key: 'priceMismatchMinDeltaPct',
        group: 'shoppingAudit',
        type: 'number',
        default: 2.5,
        min: 0,
        label: 'Price mismatch min delta (%)',
        description: 'Minimum ad-vs-site price difference, in percent, before a price-mismatch signal is emitted.'
    },
    {
        key: 'priceMismatchMinDeltaUsd',
        group: 'shoppingAudit',
        type: 'number',
        default: 0.75,
        min: 0,
        label: 'Price mismatch min delta (USD)',
        description: 'Minimum ad-vs-site price difference, in dollars, before a price-mismatch signal is emitted.'
    },
    {
        key: 'titleQualityFallback',
        group: 'shoppingAudit',
        type: 'boolean',
        default: true,
        label: 'Title-quality fallback signal',
        description: 'Off = the signal waterfall skips the title-quality step when no stronger signal is found.'
    },
    {
        key: 'heroHeuristic',
        group: 'shoppingAudit',
        type: 'enum',
        options: [
            { value: 'price_reviews_age', label: 'Price → reviews → age (default)' }
        ],
        default: 'price_reviews_age',
        label: 'Hero product heuristic',
        description: 'How the hero product is picked from a catalog snapshot. Only one heuristic exists today; the key is reserved for alternatives.'
    }
];

const FLAGS_BY_KEY = new Map(FEATURE_FLAGS.map((f) => [f.key, f]));

export function isKnownFeatureFlag(key) {
    return FLAGS_BY_KEY.has(key);
}

function invalid(key, message) {
    return `${key}: ${message}`;
}

/**
 * Validate a features patch coming from the UI. `null` means "unset this key".
 * Unknown keys are allowed only when `allowUnknown` is set (raw JSON editor);
 * their values must be JSON scalars/objects.
 *
 * @returns {{ ok: true, patch: object } | { ok: false, errors: string[] }}
 */
export function validateFeaturesPatch(input, { allowUnknown = true } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, errors: ['patch must be an object'] };
    }
    const errors = [];
    const patch = {};
    for (const [key, value] of Object.entries(input)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) {
            errors.push(invalid(key, 'invalid key'));
            continue;
        }
        if (value === null) {
            patch[key] = null;
            continue;
        }
        const def = FLAGS_BY_KEY.get(key);
        if (!def) {
            if (!allowUnknown) {
                errors.push(invalid(key, 'unknown flag'));
            } else if (typeof value === 'function' || typeof value === 'undefined') {
                errors.push(invalid(key, 'unsupported value'));
            } else {
                patch[key] = value;
            }
            continue;
        }
        switch (def.type) {
            case 'boolean':
                if (typeof value !== 'boolean') errors.push(invalid(key, 'must be true or false'));
                else patch[key] = value;
                break;
            case 'enum':
                if (!def.options.some((o) => o.value === value)) {
                    errors.push(invalid(key, `must be one of ${def.options.map((o) => o.value).join(', ')}`));
                } else {
                    patch[key] = value;
                }
                break;
            case 'number': {
                const n = typeof value === 'number' ? value : Number(value);
                if (!Number.isFinite(n)) errors.push(invalid(key, 'must be a number'));
                else if (def.min !== undefined && n < def.min) errors.push(invalid(key, `must be ≥ ${def.min}`));
                else if (def.max !== undefined && n > def.max) errors.push(invalid(key, `must be ≤ ${def.max}`));
                else patch[key] = n;
                break;
            }
            case 'object': {
                if (!value || typeof value !== 'object' || Array.isArray(value)) {
                    errors.push(invalid(key, 'must be an object'));
                    break;
                }
                const out = {};
                for (const field of def.fields) {
                    const raw = value[field.key];
                    if (raw === undefined || raw === null || raw === '') continue;
                    if (field.type === 'number') {
                        const n = typeof raw === 'number' ? raw : Number(raw);
                        if (!Number.isFinite(n)) { errors.push(invalid(`${key}.${field.key}`, 'must be a number')); continue; }
                        if (field.min !== undefined && n < field.min) { errors.push(invalid(`${key}.${field.key}`, `must be ≥ ${field.min}`)); continue; }
                        out[field.key] = n;
                    } else {
                        const s = String(raw).trim();
                        if (s.length > 64) { errors.push(invalid(`${key}.${field.key}`, 'too long')); continue; }
                        out[field.key] = s;
                    }
                }
                // Preserve unknown sub-keys rather than silently dropping them.
                for (const [subKey, subValue] of Object.entries(value)) {
                    if (!def.fields.some((f) => f.key === subKey) && subValue !== null && subValue !== '') out[subKey] = subValue;
                }
                patch[key] = Object.keys(out).length ? out : null;
                break;
            }
            default:
                errors.push(invalid(key, 'unsupported type'));
        }
    }
    return errors.length ? { ok: false, errors } : { ok: true, patch };
}

/** Registry as sent to the browser (no functions, stable shape). */
export function featureFlagRegistryForClient() {
    return {
        groups: FEATURE_FLAG_GROUPS,
        flags: FEATURE_FLAGS.map((f) => ({
            key: f.key,
            group: f.group,
            type: f.type,
            label: f.label,
            description: f.description,
            default: f.default ?? null,
            options: f.options ?? null,
            fields: f.fields ?? null,
            min: f.min ?? null,
            envOverride: f.envOverride ?? null,
            envOverrideActive: f.envOverride
                ? String(process.env[f.envOverride] || '').toLowerCase() === String(f.envOverrideValue || 'true')
                : false
        }))
    };
}
