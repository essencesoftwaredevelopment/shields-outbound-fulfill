import { QUALIFY_STAT_KEYS } from '../services/db/storeQualification.js';

/**
 * jobs.options.storeQualify = { enabled }
 *   enabled  judge every store before founder lookup; stores that are not
 *            direct-to-consumer online stores skip every later stage
 */

/** Sanitize the client payload (string JSON, 'true', or object). Returns null when off. */
export function sanitizeStoreQualifyInput(raw) {
    let value = raw;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (value === true) return { enabled: true };
    if (!value || typeof value !== 'object' || value.enabled !== true) return null;
    return { enabled: true };
}

/** True when the job qualifies stores before founder lookup. */
export function storeQualifyEnabled(options = {}) {
    // Ads-only runs touch no lead stage, so there is nothing to protect.
    if (options?.metaAds?.only === true) return false;
    return !!sanitizeStoreQualifyInput(options?.storeQualify);
}

/**
 * Pipeline-card state: running tally (jobs.options.storeQualifyStats).
 * Mirrors lib/pipeline/realtimeRow.ts storeQualifyFromOptions. null when off.
 */
export function storeQualifyJobState(options = {}) {
    if (!sanitizeStoreQualifyInput(options?.storeQualify)) return null;
    const stats = options?.storeQualifyStats || {};
    const state = {};
    for (const key of QUALIFY_STAT_KEYS) {
        state[key] = Number.isFinite(Number(stats[key])) ? Number(stats[key]) : 0;
    }
    state.lastError = typeof stats.lastError === 'string' && stats.lastError ? stats.lastError : null;
    return state;
}
