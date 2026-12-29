import { pool } from '../../config/db.js';

export async function getAgencySettings(agencyId) {
    const result = await pool.query(
        `SELECT * FROM agency_settings WHERE agency_id = $1`,
        [agencyId]
    );
    return result.rows[0] || null;
}

/**
 * @param {object} patch
 * @param {object} [patch.features]      Replaces the whole features object.
 * @param {object} [patch.featuresPatch] Shallow-merges into existing features. Prefer
 *        this when toggling one flag — a full `features` write from a caller that only
 *        knows about one key silently drops the others (e.g. shoppingAudit).
 */
export async function upsertAgencySettings(agencyId, patch = {}) {
    const featuresJson = patch.features != null ? JSON.stringify(patch.features) : null;
    const featuresPatchJson = patch.featuresPatch != null ? JSON.stringify(patch.featuresPatch) : null;
    await pool.query(
        `INSERT INTO agency_settings (
            agency_id, openai_key, serper_key, trykitt_key, openai_founder_model,
            email_verification_provider, pricing_overrides, features, enrow_key, storeleads_key, close_key, fathom_key, context_dev_key, vault_updated_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb,
            COALESCE($8::jsonb, $9::jsonb, '{}'::jsonb), $10, $11, $12, $13, $14, NOW(), NOW())
        ON CONFLICT (agency_id) DO UPDATE SET
            openai_key = COALESCE(EXCLUDED.openai_key, agency_settings.openai_key),
            serper_key = COALESCE(EXCLUDED.serper_key, agency_settings.serper_key),
            trykitt_key = COALESCE(EXCLUDED.trykitt_key, agency_settings.trykitt_key),
            enrow_key = COALESCE(EXCLUDED.enrow_key, agency_settings.enrow_key),
            storeleads_key = COALESCE(EXCLUDED.storeleads_key, agency_settings.storeleads_key),
            close_key = COALESCE(EXCLUDED.close_key, agency_settings.close_key),
            fathom_key = COALESCE(EXCLUDED.fathom_key, agency_settings.fathom_key),
            context_dev_key = COALESCE(EXCLUDED.context_dev_key, agency_settings.context_dev_key),
            openai_founder_model = COALESCE(EXCLUDED.openai_founder_model, agency_settings.openai_founder_model),
            email_verification_provider = COALESCE(EXCLUDED.email_verification_provider, agency_settings.email_verification_provider),
            pricing_overrides = COALESCE(EXCLUDED.pricing_overrides, agency_settings.pricing_overrides),
            features = CASE
                WHEN $8::jsonb IS NOT NULL THEN EXCLUDED.features
                WHEN $9::jsonb IS NOT NULL
                    THEN COALESCE(agency_settings.features, '{}'::jsonb) || $9::jsonb
                ELSE agency_settings.features
            END,
            vault_updated_at = NOW(),
            updated_at = NOW()`,
        [
            agencyId,
            patch.openai_key ?? null,
            patch.serper_key ?? null,
            patch.trykitt_key ?? null,
            patch.openai_founder_model ?? null,
            patch.email_verification_provider ?? null,
            JSON.stringify(patch.pricing_overrides ?? {}),
            featuresJson,
            featuresPatchJson,
            patch.enrow_key ?? null,
            patch.storeleads_key ?? null,
            patch.close_key ?? null,
            patch.fathom_key ?? null,
            patch.context_dev_key ?? null
        ]
    );
}

/**
 * Shallow-merge `patch` into agency_settings.features. A `null` value removes
 * that key (so a flag can fall back to its default), which the `||`-only
 * merge in upsertAgencySettings cannot express. Returns the resulting features.
 */
export async function mergeAgencyFeatures(agencyId, patch) {
    const result = await pool.query(
        `INSERT INTO agency_settings (agency_id, features, updated_at)
         VALUES ($1, jsonb_strip_nulls($2::jsonb), NOW())
         ON CONFLICT (agency_id) DO UPDATE SET
            features = jsonb_strip_nulls(COALESCE(agency_settings.features, '{}'::jsonb) || $2::jsonb),
            updated_at = NOW()
         RETURNING features`,
        [agencyId, JSON.stringify(patch || {})]
    );
    return result.rows[0]?.features || {};
}

export function apiKeysFromSettings(settings) {
    if (!settings) return { openai: '', serper: '', trykitt: '', enrow: '', contextDev: '' };
    return {
        openai: settings.openai_key || '',
        serper: settings.serper_key || '',
        trykitt: settings.trykitt_key || '',
        enrow: settings.enrow_key || '',
        contextDev: settings.context_dev_key || ''
    };
}

export function agencyFeaturesFromSettings(settings) {
    const raw = settings?.features;
    if (!raw || typeof raw !== 'object') return {};
    return raw;
}

/**
 * Founder-finder verification options from agency features (see
 * founderDecisionsVerify / founderDecisionsThreshold in featureFlagRegistry.js).
 * Decisions verification is on unless an agency switches it off.
 *
 * @param {object | null | undefined} features agency_settings.features
 * @returns {{ decisions: boolean, minProbability: number }}
 */
export function founderVerifyOptionsFromFeatures(features) {
    const threshold = Number(features?.founderDecisionsThreshold);
    return {
        decisions: features?.founderDecisionsVerify !== false,
        minProbability: Number.isFinite(threshold) ? Math.min(1, Math.max(0, threshold)) : 0.5
    };
}

export function hasShoppingAuditFeature(settings) {
    if (String(process.env.SHOPPING_AUDIT_ENABLED || '').toLowerCase() === 'true') {
        return true;
    }
    return agencyFeaturesFromSettings(settings).shoppingAudit === true;
}

/**
 * Whether the interested autoresponder builds the Vulcan shopping-audit
 * preview for this agency's replies. Deliberately per-agency ONLY:
 * - independent of `features.shoppingAudit` (which gates running the audit
 *   PIPELINE and is enabled for several agencies) — reply behavior must not
 *   piggyback on pipeline access;
 * - never overridden by the global SHOPPING_AUDIT_ENABLED env, which would
 *   silently flip every agency's replies to audit previews (the bug that sent
 *   audit previews for Essence/Active Fungi leads). Agencies without this
 *   flag get the legacy Essence list-growth popup preview.
 */
export function hasInterestedReplyShoppingAuditFeature(settings) {
    return agencyFeaturesFromSettings(settings).autoresponderShoppingAudit === true;
}

/**
 * Whether interested replies run the durable lead-research workflow (Vercel
 * Workflows) before drafting: web research → structured brief → popup → draft.
 * Per-agency opt-in only — research spends Serper + OpenAI per interested lead,
 * so it must never default on. Without the flag the inline draft path runs
 * exactly as before.
 */
export function hasReplyResearchAgentFeature(settings) {
    return agencyFeaturesFromSettings(settings).replyResearchAgent === true;
}

/**
 * Caps applied to an agency whose TryKitt key is on the free tier. Free keys throttle
 * far below the paid ~15-concurrent allowance; without these the pipeline hammers
 * TryKitt, every request retries through its backoff, and the stage crawls.
 * Deliberately conservative — raise per agency via `features.rateLimits` if a given
 * free key tolerates more.
 */
export const TRYKITT_FREE_TIER_LIMITS = Object.freeze({
    trykitt: 20,            // requests/minute
    trykittConcurrency: 2   // simultaneous calls
});

/**
 * Whether the agency's TryKitt key is on a paid plan. Absent flag = paid, which
 * preserves the behavior every existing agency already had (concurrency-only gating
 * at 15, no RPM window). A mislabeled free key is no longer silently destructive:
 * the stage now pauses with TRYKITT_THROTTLED instead of writing 'unknown' verdicts.
 */
export function isTryKittPaidAccount(settings) {
    return agencyFeaturesFromSettings(settings).trykittPaidAccount !== false;
}

/**
 * Per-agency API rate limits. TryKitt limits follow the agency's own key/plan, so
 * they live per tenant rather than in host env. Free-tier agencies get
 * TRYKITT_FREE_TIER_LIMITS; an explicit `features.rateLimits` entry overrides either
 * way, for hand-tuning a specific key. Keys mirror what createRateLimitHooks reads:
 * serper/openai/trykitt are RPM, trykittConcurrency is max simultaneous calls.
 * When nothing applies the env defaults in postgresRateLimit.js take over.
 */
export function rateLimitsFromSettings(settings) {
    const base = isTryKittPaidAccount(settings) ? {} : { ...TRYKITT_FREE_TIER_LIMITS };

    const raw = agencyFeaturesFromSettings(settings).rateLimits;
    if (!raw || typeof raw !== 'object') return base;

    const out = { ...base };
    for (const key of ['serper', 'openai', 'trykitt', 'trykittConcurrency']) {
        const parsed = Number.parseInt(String(raw[key] ?? ''), 10);
        if (Number.isFinite(parsed) && parsed > 0) out[key] = parsed;
    }
    return out;
}

/**
 * Enrow as a secondary provider behind TryKitt. Per-agency opt-in only, and only
 * with the agency's OWN key (agency_settings.enrow_key): flags are editable by
 * any agency user, so there is deliberately no host-env key fallback that a
 * tenant could spend.
 *   find   — TryKitt email-finder misses are retried with Enrow's finder
 *   verify — TryKitt risky/unknown verdicts are re-checked with Enrow's verifier
 * `features.enrowClients.ids` (comma-separated client ids) limits both to those
 * clients; blank = every client of the agency.
 *
 * @param {object | null} settings
 * @param {number | string | null} [clientId]
 * @returns {{ find: boolean, verify: boolean }}
 */
export function enrowOptionsFromSettings(settings, clientId = null) {
    const hasKey = !!String(settings?.enrow_key || '').trim();
    const features = agencyFeaturesFromSettings(settings);
    const clientAllowed = enrowClientAllowed(features, clientId);
    return {
        find: hasKey && clientAllowed && features.enrowFallback === true,
        verify: hasKey && clientAllowed && features.enrowVerifyRisky === true
    };
}

/**
 * Enrow Phone Finder on positive replies (features.enrowPhoneLookup). Same rules
 * as the email options above: the agency's OWN key only, and the
 * `features.enrowClients.ids` list scopes it to those clients.
 *
 * @param {object | null} settings
 * @param {number | string | null} [clientId]
 */
export function enrowPhoneLookupEnabled(settings, clientId = null) {
    const hasKey = !!String(settings?.enrow_key || '').trim();
    const features = agencyFeaturesFromSettings(settings);
    return hasKey && features.enrowPhoneLookup === true && enrowClientAllowed(features, clientId);
}

/**
 * Close.com lead on positive replies (features.closeLeads), with the agency's
 * own Close key. `features.closeClients.ids` scopes it to those clients.
 *
 * @param {object | null} settings
 * @param {number | string | null} [clientId]
 */
export function closeLeadsEnabled(settings, clientId = null) {
    const hasKey = !!String(settings?.close_key || '').trim();
    const features = agencyFeaturesFromSettings(settings);
    return hasKey && features.closeLeads === true && clientIdAllowed(features.closeClients?.ids, clientId);
}

/**
 * Calendly same-domain matching (features.calendlyDomainMatch): which leads at
 * the booker's company domain get "Meeting Booked" and stop follow-ups.
 *   'interested' (client in `interestedIds`): leads who replied with interest,
 *       whether or not the booker is a lead too.
 *   'all' (client in `ids`): every lead, only when the booker matches no lead.
 *   null: off. Both are explicit client allowlists; blank = nobody.
 *
 * @param {object | null} settings
 * @param {number | string | null} clientId
 * @returns {'interested' | 'all' | null}
 */
export function calendlyDomainMatchMode(settings, clientId) {
    const { ids, interestedIds } = agencyFeaturesFromSettings(settings).calendlyDomainMatch || {};
    const listed = (value) => !!String(value ?? '').trim() && clientIdAllowed(value, clientId);
    if (listed(interestedIds)) return 'interested';
    return listed(ids) ? 'all' : null;
}

function enrowClientAllowed(features, clientId) {
    return clientIdAllowed(features.enrowClients?.ids, clientId);
}

/** Comma-separated client-id allowlist; blank = every client. */
function clientIdAllowed(ids, clientId) {
    const allowed = String(ids ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
    return !allowed.length || (clientId != null && allowed.includes(String(clientId)));
}

export function hasVercelEnrichmentRunner(settings) {
    return agencyFeaturesFromSettings(settings).enrichmentRunner === 'vercel';
}

export async function getPricingDefaults() {
    const result = await pool.query(`SELECT data FROM pricing_defaults WHERE id = 'global'`);
    return result.rows[0]?.data || {};
}
