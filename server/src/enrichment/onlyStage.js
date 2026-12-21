/**
 * jobs.options.onlyStage: run exactly one step and leave everything else alone.
 *
 * The upload (or lead filter) only picks WHICH stores to run on: no other CSV
 * column is read into the lead data, setup does not create or re-stamp leads,
 * and only the chosen step writes. The step runs on every lead asked for: the
 * filters earlier steps normally feed it (founder name, email status, Shopify
 * check) are off. What's left is what the step can't work without: an email to
 * verify, a founder name to search an email for. The Meta ad count has its own version of
 * this (options.metaAds.only).
 */
export const ONLY_STAGES = ['storeCheck', 'founders', 'emails', 'verification', 'personalization'];

/** @returns {string | null} null when absent or not a known step */
export function sanitizeOnlyStage(raw) {
    const value = String(raw ?? '').trim();
    return ONLY_STAGES.includes(value) ? value : null;
}

/**
 * Job options for a one-step run. Overrides whatever stage toggles the client
 * sent, so a stale or odd request can't switch a second step on.
 */
export function onlyStageJobOptions(stage, { domainColumn = 'domain' } = {}) {
    return {
        onlyStage: stage,
        pipelineMode: 'standard',
        findFounder: stage === 'founders',
        skipFounderFinder: stage !== 'founders',
        skipEmailFinder: stage !== 'emails',
        skipVerification: stage !== 'verification',
        personalizeFirstLine: stage === 'personalization',
        storeQualify: stage === 'storeCheck' ? { enabled: true } : null,
        metaAds: null,
        autoInstantly: null,
        skipDomainCheck: true,
        // Unmapped on purpose: a mapped founder/email column is imported.
        columnMapping: { domain: domainColumn, founder: '', email: '', emailStatus: '' }
    };
}

/**
 * Whether the skipped emails stage should write the job's own email values.
 *  - one-step runs: never
 *  - a mapped email column: yes, that is the "upload included email" import
 *  - lead-filter jobs: yes, they re-supply the same email, which is what puts
 *    the lead in this job's results
 *  - a CSV with no email column mapped: no, even if it has an `email` header
 */
export function shouldImportJobEmails(options = {}) {
    if (sanitizeOnlyStage(options.onlyStage)) return false;
    if (String(options.columnMapping?.email || '').trim()) return true;
    return options.jobSource === 'lead_filter';
}
