/**
 * "Run one step only" in the enrichment wizard. The server enforces it
 * (server/src/enrichment/onlyStage.js); the flags here say the same thing, so
 * an API that doesn't know `onlyStage` yet still can't run a second step.
 * 'metaAds' uses the ads-only mode that already existed.
 */
export type OnlyStage = 'storeCheck' | 'founders' | 'emails' | 'verification' | 'personalization';
export type SingleStep = OnlyStage | 'metaAds';

export const SINGLE_STEPS: Array<{ value: SingleStep; label: string; hint: string }> = [
    {
        value: 'storeCheck',
        label: 'Store check',
        hint: 'Checks whether each site is an English-language, direct-to-consumer online store. Results from the last 90 days are reused. No lead data changes.',
    },
    {
        value: 'metaAds',
        label: 'Meta ad count',
        hint: 'Counts each store’s active Meta ads. Counts from the last 7 days are reused. No lead data changes.',
    },
    {
        value: 'founders',
        label: 'Founder names',
        hint: 'Searches for the founder of every store. A new name replaces the old one; a miss keeps it. Stores that aren’t in your leads yet are added.',
    },
    {
        value: 'emails',
        label: 'Emails',
        hint: 'Looks up an email for every lead with a founder name. A new email replaces the old one and is unverified until you run verification; a miss keeps the old one.',
    },
    {
        value: 'verification',
        label: 'Email verification',
        hint: 'Verifies the email saved on each lead, not the one in your file. Leads without an email are left alone.',
    },
    {
        value: 'personalization',
        label: 'First lines',
        hint: 'Writes a new first line for every lead, whatever its name, email or email status. Leads that get no new line keep their old one; this job’s results list only the leads that got a new line.',
    },
];

/** Steps that only work on leads the client already has. */
export function needsExistingLead(step: SingleStep): boolean {
    return step === 'emails' || step === 'verification' || step === 'personalization';
}

/** Stage flags for a one-step run, in the shape the create-job calls take. */
export function singleStepJobFlags(step: SingleStep) {
    return {
        onlyStage: step === 'metaAds' ? undefined : step,
        metaAds: step === 'metaAds' ? { enabled: true as const, only: true, minActiveAds: null } : undefined,
        storeQualify: step === 'storeCheck',
        findFounder: step === 'founders',
        skipFounderFinder: step !== 'founders',
        findEmail: step === 'emails',
        skipEmailFinder: step !== 'emails',
        verifyEmail: step === 'verification',
        skipVerification: step !== 'verification',
        personalizeFirstLine: step === 'personalization',
        skipDomainCheck: true,
        pipelineMode: 'standard' as const,
        autoInstantly: undefined,
        campaignId: undefined,
    };
}
