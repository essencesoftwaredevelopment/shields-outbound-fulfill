import crypto from 'crypto';
import { isContactDoNotEmail } from './doNotEmail.js';
import OpenAI from 'openai';
import { splitUrlAndTrailingPunctuation } from './warmFollowUpGeneration/prompt.js';
import { pool } from '../config/db.js';
import {
    closeLeadsEnabled,
    getAgencySettings,
    hasInterestedReplyShoppingAuditFeature,
    hasReplyResearchAgentFeature
} from './db/agencySettings.js';
import { formatResearchBriefForPrompt, serializeResearchBriefForReview } from './interestedResearch/briefUtils.js';
import { buildThreadMessages, THREAD_MESSAGE_LIMIT } from '../utils/threadMessages.js';
import {
    isInterestedResearchWorkflowConfigured,
    triggerInterestedResearchWorkflow
} from './interestedResearch/trigger.js';
import { attachWorkflowRunId, stampResearchStep } from './interestedResearch/progress.js';
import { findPhoneForContact } from './phoneFinder.js';
import { fixContactNameFromReply } from './contactNameFix.js';
import { syncCloseLeadForContact } from './closeLeadSync.js';
import { closeLeadUrl } from './close.js';
import {
    buildAgentLeadProfile,
    REPLY_AGENT_GUIDANCE,
    runReplyAgent,
    serializeAgentTraceForReview
} from './interestedReplyAgent.js';
import { getClientRowById, resolveClientRow } from './db/queries.js';
import {
    fetchThreadReplyMetadata,
    persistWarmFollowUpAnchorFromAutoresponder,
    removeContactFromWarmFollowUps,
    resolveTemplateVars,
    renderTemplate
} from './followUpSender.js';
import {
    applyWarmFollowUpStatusAfterAutoresponderSend,
    resolveWarmFollowUpStatusConfig
} from './warmFollowUpStatus.js';
import { backfillLatestInboundThread } from './instantlyPollReconcile.js';
import { buildInstantlyForwardPayload, listInstantlyLeadLabels, sendInstantlyForward } from './instantlyState.js';
import { badFitStatusesFromLabels } from './instantlyCleanup.js';
import { setLeadInterestStatus } from './leadInterestStatus.js';
import {
    decideDraftDelivery,
    deliveryPromptBlock,
    serializeDelivery
} from './draftDelivery.js';
import { pinAssessmentLinks, unsignAssessmentLinks } from './assessmentLinks.js';

const DEFAULT_MODEL = String(process.env.INTERESTED_AUTORESPONDER_MODEL || 'gpt-5.5').trim() || 'gpt-5.5';
export const REVIEW_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How long the inline review alert waits on a still-running phone lookup. */
const PHONE_NTFY_GRACE_MS = 15_000;
/** Extra wait for the Close lead once the phone lookup has settled. */
const CLOSE_NTFY_GRACE_MS = 8_000;
const POPUP_FORM_GENERATE_URL = 'https://essence-retention-ai-popup-demo.vercel.app/api/popup-form/generate';
const POPUP_FORM_API_KEY = 'CNl6iVR6YwmlPU9iw6gOW1LAF4roUxxPNB9YrI2kdIeMmbcfUKh4Rgdl0gdmZBQo';
const POPUP_FORM_GENERATE_TIMEOUT_MS = Math.max(
    Number(process.env.INTERESTED_AUTORESPONDER_POPUP_TIMEOUT_MS || 90_000) || 90_000,
    1
);
const POPUP_FORM_GENERATE_MAX_ATTEMPTS = 2;
/** Active Fungi only — story-page personalization; never run Essence popup generate. */
const ACTIVE_FUNGI_CLIENT_SLUG = 'active-fungi';
const ACTIVE_FUNGI_STORY_BASE_URL = String(
    process.env.ACTIVE_FUNGI_STORY_BASE_URL || 'https://active-fungi.vercel.app'
).trim().replace(/\/$/, '');
const ACTIVE_FUNGI_STORY_GOALS = new Set(['focus', 'calm', 'creativity', 'energy']);
const POPUP_PREVIEW_SKIP_CLIENT_SLUGS = new Set([ACTIVE_FUNGI_CLIENT_SLUG]);

/** Vulcan shopping-ad profit audit (POST /api/audits → page /?domain=). */
const VULCAN_SHOPPING_AUDIT_BASE_URL = String(
    process.env.VULCAN_SHOPPING_AUDIT_BASE_URL || 'https://vulcan-shopping-audit.vercel.app'
).trim().replace(/\/$/, '');
const VULCAN_AUDITS_TRIGGER_SECRET = String(
    process.env.VULCAN_AUDITS_TRIGGER_SECRET || process.env.AUDITS_TRIGGER_SECRET || ''
).trim();
const VULCAN_AUDIT_TRIGGER_TIMEOUT_MS = Math.max(
    Number(process.env.VULCAN_AUDIT_TRIGGER_TIMEOUT_MS || 30_000) || 30_000,
    1
);
const VULCAN_AUDIT_READY_WAIT_MS = Math.max(
    Number(process.env.VULCAN_AUDIT_READY_WAIT_MS || 90_000) || 90_000,
    0
);
const VULCAN_AUDIT_POLL_INTERVAL_MS = Math.max(
    Number(process.env.VULCAN_AUDIT_POLL_INTERVAL_MS || 3_000) || 3_000,
    500
);

const OPEN_DRAFT_STATUSES = ['pending_review', 'blocked_missing_thread', 'researching'];
/** Open, or waiting to come back: replaced by a newer draft, dropped when the lead is no longer interested. */
const REPLACEABLE_DRAFT_STATUSES = [...OPEN_DRAFT_STATUSES, 'snoozed'];
const MAX_REGENERATE_INSTRUCTIONS_LENGTH = 4000;
const INSTANTLY_API_BASE_URL = 'https://api.instantly.ai';
const INSTANTLY_REQUEST_TIMEOUT_MS = 30_000;

/** last_event_type values where a pending-review draft is still valid (lead still at "interested"). */
export const INTERESTED_PENDING_REVIEW_LAST_EVENT_TYPES = [
    'lead_interested',
    'interested',
    'reply_received',
    // Instantly requests human review without changing the lead's interest status.
    'reply_agent_needs_action',
    'interested_reply_sent',
    'email_sent',
    'email_opened',
    'email_link_clicked',
    'state_sync'
];

/** last_event_type values written when a lead gets the client's warm follow-up label. */
const WARM_LABEL_LAST_EVENT_TYPES = ['interest_status_set', 'warm follow up'];

/** The client's own warm follow-up status. Our sends set it, so a lead at it is still in conversation. */
export function isWarmFollowUpStatus(interestStatus, warmFollowUpValue) {
    const status = asNullableInt(interestStatus);
    return status !== null && status === asNullableInt(warmFollowUpValue);
}

/** Interested (1), or the client's configured warm follow-up status. */
export function isInConversationStatus(interestStatus, warmFollowUpValue = null) {
    return asNullableInt(interestStatus) === 1 || isWarmFollowUpStatus(interestStatus, warmFollowUpValue);
}

/**
 * SQL twin of isInConversationStatus for an open draft. Always true or false.
 * Expects aliases d (draft), cic (contact_instantly_campaigns) and cl (clients).
 *
 * A warm follow-up status set after the draft was created means someone already
 * answered the lead, so that draft is no longer wanted. A draft snoozed for later
 * only needs the lead to still be interested: other events pile up while it waits.
 */
export function draftStillWantedSql(lastEventTypesParam) {
    const warmTypes = WARM_LABEL_LAST_EVENT_TYPES.map((type) => `'${type}'`).join(', ');
    return `(
        (
            COALESCE(cic.interest_status, -999) = 1
            AND (
                COALESCE(cic.last_event_type, '') = ''
                OR LOWER(cic.last_event_type) = ANY(${lastEventTypesParam}::text[])
            )
        )
        OR (d.resurface_at IS NOT NULL AND COALESCE(cic.interest_status, -999) = 1)
        OR (
            COALESCE(cic.interest_status = cl.warm_follow_up_interest_value, FALSE)
            AND COALESCE(cic.timestamp_last_interest_change <= d.created_at, TRUE)
            AND (
                COALESCE(cic.last_event_type, '') = ''
                OR LOWER(cic.last_event_type) = ANY(${lastEventTypesParam}::text[])
                OR LOWER(cic.last_event_type) IN (${warmTypes}, LOWER(COALESCE(cl.warm_follow_up_interest_label, '')))
            )
        )
    )`;
}

function isPopupFormGenerateRetryableError(error) {
    return error?.name === 'AbortError' || error instanceof TypeError;
}

/** Normalize to bare host (matches vulcan-shopping-audit `normalizeDomain`). */
export function normalizeAuditDomain(raw) {
    if (!raw) return null;
    let s = String(raw).trim().toLowerCase();
    if (!s) return null;
    if (s.includes('://')) {
        try {
            s = new URL(s).hostname;
        } catch {
            // fall through
        }
    }
    s = s.replace(/^www\./, '').split('/')[0].split('?')[0].split('#')[0].split(':')[0];
    if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(s)) return null;
    return s;
}

export function domainFromLeadEmail(leadEmail) {
    const atIndex = String(leadEmail || '').indexOf('@');
    if (atIndex === -1) return null;
    return normalizeAuditDomain(String(leadEmail).slice(atIndex + 1));
}

/** Lead website: company domain, else the domain in the lead email. */
export function resolveLeadWebsite(companyDomain, leadEmail) {
    const domain = normalizeAuditDomain(companyDomain) || domainFromLeadEmail(leadEmail);
    if (!domain) return { domain: null, url: null };
    return { domain, url: `https://${domain}` };
}

/** Turn `wildorchard.com` → `Wildorchard` when no company display name exists. */
export function humanizeDomainAsCompanyName(domain) {
    const normalized = normalizeAuditDomain(domain);
    if (!normalized) return '';
    const label = normalized.split('.')[0] || '';
    if (!label) return '';
    return label
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * Active Fungi story page URL (`?name=&company=&logo=&cta=&goal=`).
 * Only used for the active-fungi client — see `useActiveFungiStoryUrl`.
 */
export function buildActiveFungiStoryUrl({
    name = '',
    company = '',
    domain = '',
    goal = '',
    cta = ''
} = {}) {
    const params = new URLSearchParams();
    const trimmedName = String(name || '').trim();
    const normalizedDomain = normalizeAuditDomain(domain);
    const trimmedCompany = String(company || '').trim()
        || humanizeDomainAsCompanyName(normalizedDomain);
    const trimmedGoal = String(goal || '').trim().toLowerCase();
    const trimmedCta = String(cta || '').trim();

    if (trimmedName) params.set('name', trimmedName);
    if (trimmedCompany) params.set('company', trimmedCompany);
    if (normalizedDomain) {
        params.set(
            'logo',
            `https://www.google.com/s2/favicons?domain=${normalizedDomain}&sz=128`
        );
    }
    if (ACTIVE_FUNGI_STORY_GOALS.has(trimmedGoal)) params.set('goal', trimmedGoal);
    if (trimmedCta) params.set('cta', trimmedCta);

    const qs = params.toString();
    return qs ? `${ACTIVE_FUNGI_STORY_BASE_URL}/?${qs}` : `${ACTIVE_FUNGI_STORY_BASE_URL}/`;
}

/** Attach `story_url` for Active Fungi templates (`{{story_url}}`). No-op otherwise. */
export function applyActiveFungiStoryUrlToTemplateVars(templateVars = {}, options = {}) {
    const pick = (...values) => {
        for (const value of values) {
            const text = value === null || value === undefined ? '' : String(value).trim();
            if (text) return text;
        }
        return '';
    };
    const name = pick(templateVars.first_name, templateVars.firstName);
    const company = pick(templateVars.companyName, templateVars.company_name);
    const domain = pick(options.domain, templateVars.company_domain);
    return {
        ...templateVars,
        story_url: buildActiveFungiStoryUrl({
            name,
            company,
            domain,
            goal: options.goal,
            cta: options.cta
        })
    };
}

export function buildVulcanShoppingAuditUrl(domain) {
    const normalized = normalizeAuditDomain(domain);
    if (!normalized) return null;
    return `${VULCAN_SHOPPING_AUDIT_BASE_URL}/?domain=${encodeURIComponent(normalized)}`;
}

/**
 * Trigger Vulcan shopping-ad profit audit generation for a domain.
 * POST /api/audits { domain } with Bearer AUDITS_TRIGGER_SECRET.
 * Always returns the public page URL once the domain is valid — trigger/wait
 * failures must not strip the CTA from the interested reply. Waiting for ready
 * is opt-in (`waitForReady: true`); review is human-gated so the page can finish
 * generating after the draft is already in the inbox.
 */
export async function triggerVulcanShoppingAudit(domain, options = {}) {
    const normalized = normalizeAuditDomain(domain);
    if (!normalized) {
        console.log('[vulcan-audit] skipped — invalid domain:', domain);
        return null;
    }

    const publicUrl = buildVulcanShoppingAuditUrl(normalized);
    const waitForReady = options.waitForReady === true;

    if (!VULCAN_AUDITS_TRIGGER_SECRET) {
        console.warn(
            `[vulcan-audit] trigger skipped — VULCAN_AUDITS_TRIGGER_SECRET / AUDITS_TRIGGER_SECRET not set; still returning page URL domain=${normalized}`
        );
        return publicUrl;
    }

    const start = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), VULCAN_AUDIT_TRIGGER_TIMEOUT_MS);

    try {
        console.log(`[vulcan-audit] POST /api/audits domain=${normalized}`);
        const response = await fetch(`${VULCAN_SHOPPING_AUDIT_BASE_URL}/api/audits`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${VULCAN_AUDITS_TRIGGER_SECRET}`
            },
            body: JSON.stringify({ domain: normalized }),
            signal: controller.signal
        });
        const elapsed = Date.now() - start;
        if (response.status !== 202 && !response.ok) {
            const bodyText = await response.text().catch(() => '');
            console.warn(
                `[vulcan-audit] trigger failed status=${response.status} domain=${normalized} elapsed=${elapsed}ms body=${bodyText.slice(0, 200)} — still returning page URL`
            );
        } else {
            let payload = null;
            try {
                payload = await response.json();
            } catch {
                payload = null;
            }
            console.log(
                `[vulcan-audit] triggered status=${response.status} domain=${normalized} runId=${payload?.runId || 'n/a'} elapsed=${elapsed}ms`
            );
        }
    } catch (err) {
        const reason = err?.name === 'AbortError' ? 'timeout' : err.message;
        console.error(
            `[vulcan-audit] trigger error domain=${normalized}: ${reason} — still returning page URL`
        );
    } finally {
        clearTimeout(timeoutId);
    }

    if (waitForReady && VULCAN_AUDIT_READY_WAIT_MS > 0) {
        const ready = await waitForVulcanAuditReady(normalized, VULCAN_AUDIT_READY_WAIT_MS);
        if (!ready) {
            console.warn(
                `[vulcan-audit] not ready within ${VULCAN_AUDIT_READY_WAIT_MS}ms domain=${normalized} — still returning page URL for review`
            );
        }
    }

    return publicUrl;
}

async function waitForVulcanAuditReady(domain, maxWaitMs) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(
                `${VULCAN_SHOPPING_AUDIT_BASE_URL}/api/audit?domain=${encodeURIComponent(domain)}`,
                { method: 'GET', cache: 'no-store' }
            );
            if (response.ok) {
                console.log(`[vulcan-audit] ready domain=${domain}`);
                return true;
            }
        } catch (err) {
            console.warn(`[vulcan-audit] poll error domain=${domain}: ${err?.message || err}`);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(VULCAN_AUDIT_POLL_INTERVAL_MS, remaining)));
    }
    return false;
}

export async function callPopupFormGenerate(leadEmail, options = {}) {
    const domain = normalizeAuditDomain(options.domain) || domainFromLeadEmail(leadEmail);
    if (!domain) {
        console.log('[popup-form/generate] skipped — no domain extractable from leadEmail:', leadEmail);
        return null;
    }

    const signalEmissionId = options.signalEmissionId || null;
    const signalType = options.signalType || null;
    const previewBase = signalEmissionId
        ? `https://essence-ai.app/shopping-preview?domain=${encodeURIComponent(domain)}&signalId=${encodeURIComponent(String(signalEmissionId))}`
        : `https://essence-ai.app/preview-popup?domain=${encodeURIComponent(domain)}`;
    const previewUrl = signalType
        ? `${previewBase}&signalType=${encodeURIComponent(String(signalType))}`
        : previewBase;
    const start = Date.now();

    for (let attempt = 0; attempt < POPUP_FORM_GENERATE_MAX_ATTEMPTS; attempt += 1) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), POPUP_FORM_GENERATE_TIMEOUT_MS);
        try {
            console.log(
                `[popup-form/generate] calling for domain=${domain} attempt=${attempt + 1}/${POPUP_FORM_GENERATE_MAX_ATTEMPTS} timeoutMs=${POPUP_FORM_GENERATE_TIMEOUT_MS}`
            );
            const siteTrafficRaw = options.siteTraffic ?? options.estimatedVisitors;
            const siteTraffic = Number.isFinite(Number(siteTrafficRaw)) && Number(siteTrafficRaw) > 0
                ? Math.round(Number(siteTrafficRaw))
                : null;
            const bodyPayload = {
                domain,
                // Research-brief context (interested-research workflow only —
                // inline drafts have none). Additive: the generate API ignores
                // unknown keys until it branches on them.
                ...(options.industry ? { industry: options.industry } : {}),
                ...(options.companyName ? { companyName: options.companyName } : {}),
                ...(options.researchSummary ? { summary: options.researchSummary } : {}),
                ...(Array.isArray(options.talkingPoints) && options.talkingPoints.length
                    ? { talkingPoints: options.talkingPoints }
                    : {}),
                // Popup API key is siteTraffic → popup_leads.site_traffic.
                // Research brief keeps estimatedVisitors internally; map here.
                ...(siteTraffic ? { siteTraffic } : {}),
                ...(Number.isFinite(Number(options.reviewCount))
                    && Number(options.reviewCount) > 0
                    ? { reviewCount: Math.round(Number(options.reviewCount)) }
                    : {}),
                ...(options.signalEmissionId ? { signalEmissionId: options.signalEmissionId } : {}),
                ...(options.signalType ? { signalType: options.signalType } : {}),
                ...(options.observed ? { observed: options.observed } : {}),
                ...(options.expected ? { expected: options.expected } : {})
            };
            const response = await fetch(POPUP_FORM_GENERATE_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-API-Key': POPUP_FORM_API_KEY
                },
                body: JSON.stringify(bodyPayload),
                signal: controller.signal
            });
            const elapsed = Date.now() - start;
            if (!response.ok) {
                const retryable = response.status === 429 || response.status >= 500;
                console.warn(
                    `[popup-form/generate] non-200 response status=${response.status} domain=${domain} elapsed=${elapsed}ms attempt=${attempt + 1}/${POPUP_FORM_GENERATE_MAX_ATTEMPTS}`
                );
                if (retryable && attempt < POPUP_FORM_GENERATE_MAX_ATTEMPTS - 1) {
                    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
                    continue;
                }
                return null;
            }
            console.log(`[popup-form/generate] success domain=${domain} elapsed=${elapsed}ms previewUrl=${previewUrl}`);
            return previewUrl;
        } catch (err) {
            const elapsed = Date.now() - start;
            const reason = err?.name === 'AbortError' ? 'timeout' : err.message;
            console.error(
                `[popup-form/generate] fetch error domain=${domain} elapsed=${elapsed}ms attempt=${attempt + 1}/${POPUP_FORM_GENERATE_MAX_ATTEMPTS}: ${reason}`
            );
            if (isPopupFormGenerateRetryableError(err) && attempt < POPUP_FORM_GENERATE_MAX_ATTEMPTS - 1) {
                await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
                continue;
            }
            return null;
        } finally {
            clearTimeout(timeoutId);
        }
    }

    return null;
}

/**
 * Essence list-growth store preview (`preview-popup`) is campaign-opt-in.
 * "ESSENCE AI Email Generation" uses a `PREVIEW_URL` placeholder. Other
 * Essence Retention campaigns (e.g. Cut Klaviyo Bill) own their own Calendly
 * CTA and must not generate or inject a store preview.
 */
export function campaignUsesEssenceStorePreview({ campaignName, systemPrompt } = {}) {
    const prompt = String(systemPrompt || '');
    if (/\bPREVIEW_URL\b/.test(prompt)) return true;
    if (/essence-ai\.app\/(?:preview-popup|shopping-preview|preview)\b/i.test(prompt)) return true;
    return /essence\s*ai\s*email\s*generation/i.test(String(campaignName || ''));
}

export const ESSENCE_STORE_PREVIEW_TOOL_NAME = 'generate_store_preview';

export function essenceStorePreviewToolDefinition() {
    return {
        type: 'function',
        function: {
            name: ESSENCE_STORE_PREVIEW_TOOL_NAME,
            description: [
                'Generate a live, on-brand list-growth popup preview for this prospect\'s store and return its URL.',
                'Call this ONLY when the campaign system prompt says the preview is the right CTA:',
                'the prospect explicitly asked to see a demo/preview before booking, or clearly prefers not to book a call yet.',
                'Do NOT call this for a normal positive reply — those get the Calendly booking link from the system prompt.',
                'Never invent a preview URL. If you do not call this tool, do not include a store preview link or output PREVIEW_URL.'
            ].join(' '),
            parameters: {
                type: 'object',
                properties: {
                    reason: {
                        type: 'string',
                        description: 'Why this reply needs the live store preview instead of the Calendly booking link.'
                    }
                },
                additionalProperties: false
            }
        }
    };
}

/**
 * Decide whether this reply generates a store/audit preview up front, whether
 * the draft model may call generate_store_preview, and whether the campaign
 * prompt already owns the CTA.
 */
export function resolveReplyPreviewBehavior({ settings, campaignName, systemPrompt } = {}) {
    const useShoppingAuditReply = Boolean(settings?.shoppingAuditReply);
    const useActiveFungiStoryUrl = Boolean(settings?.useActiveFungiStoryUrl);
    const usesEssenceStorePreview = campaignUsesEssenceStorePreview({ campaignName, systemPrompt });
    const canGenerateEssenceStorePreview = usesEssenceStorePreview
        && !useShoppingAuditReply
        && !useActiveFungiStoryUrl
        && !Boolean(settings?.skipPopupPreview);
    // Never build the Essence popup up front — Essence AI Email Generation
    // may request it via generate_store_preview during draft generation.
    const skipPopupPreview = Boolean(settings?.skipPopupPreview)
        || useActiveFungiStoryUrl
        || !useShoppingAuditReply;
    const systemPromptOwnsCta = useActiveFungiStoryUrl || !useShoppingAuditReply;
    return {
        useShoppingAuditReply,
        useActiveFungiStoryUrl,
        usesEssenceStorePreview,
        canGenerateEssenceStorePreview,
        skipPopupPreview,
        systemPromptOwnsCta
    };
}

export function popupOptionsFromResearchBrief(researchBrief, domain) {
    const brief = researchBrief && typeof researchBrief === 'object' ? researchBrief : null;
    const estimatedVisitors = Number(brief?.estimatedVisitors);
    const reviewCount = Number(brief?.reviewCount);
    return {
        domain: domain || null,
        ...(brief?.industry ? { industry: brief.industry } : {}),
        ...(brief?.company ? { companyName: brief.company } : {}),
        ...(brief?.companyName && !brief?.company ? { companyName: brief.companyName } : {}),
        ...(brief?.summary ? { researchSummary: brief.summary } : {}),
        ...(Array.isArray(brief?.talkingPoints) && brief.talkingPoints.length
            ? { talkingPoints: brief.talkingPoints }
            : {}),
        ...(Number.isFinite(estimatedVisitors) && estimatedVisitors > 0
            ? { estimatedVisitors: Math.round(estimatedVisitors) }
            : {}),
        ...(Number.isFinite(reviewCount) && reviewCount > 0
            ? { reviewCount: Math.round(reviewCount) }
            : {})
    };
}

function parseStorePreviewToolReason(rawArguments) {
    if (!rawArguments) return null;
    try {
        const parsed = JSON.parse(rawArguments);
        return asTrimmedText(parsed?.reason);
    } catch {
        return null;
    }
}

/**
 * Build the lead-magnet / audit preview URL for an interested reply.
 * Shopping-audit agencies (Vulcan) → POST vulcan-shopping-audit /api/audits.
 * Essence AI Email Generation → not here; the draft model may call
 * generate_store_preview. Everyone else → skip.
 */
export async function generateAuditPreviewUrl(leadEmail, options = {}) {
    const domain = normalizeAuditDomain(options.domain) || domainFromLeadEmail(leadEmail);
    if (!domain) return null;

    if (options.useVulcanShoppingAudit) {
        const triggered = await triggerVulcanShoppingAudit(domain, { waitForReady: options.waitForReady });
        return triggered || buildVulcanShoppingAuditUrl(domain);
    }

    if (options.skipPopupPreview) {
        console.log(
            `[popup-form/generate] skipped — no up-front Essence AI store preview domain=${domain}`
        );
        return null;
    }

    return callPopupFormGenerate(leadEmail, { ...options, domain });
}

function asTrimmedText(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    return text || null;
}

export function getPublicAppBaseUrl() {
    const baseUrl = String(
        process.env.NEXT_PUBLIC_APP_URL
        || process.env.APP_BASE_URL
        || process.env.PUBLIC_APP_URL
        || 'https://shields-outbound-fulfill.vercel.app'
    ).trim();
    return baseUrl.replace(/\/$/, '');
}

export function buildReviewUrl(token) {
    return `${getPublicAppBaseUrl()}/interested-autoresponder/${encodeURIComponent(token)}`;
}

/** Client analytics tab — where failed drafts surface with a Retry action. */
export function buildClientAutoresponderUrl(clientId) {
    return `${getPublicAppBaseUrl()}/clients/${encodeURIComponent(String(clientId))}?tab=analytics`;
}

/** Statuses a human must act on: no review link exists and nothing retries them automatically. */
export const FAILED_DRAFT_STATUSES = ['generation_failed', 'blocked_missing_thread'];

/**
 * Vulcan campaign prompts use a bare `AUDIT_URL` token (and sometimes `[AUDIT_URL]`)
 * as the audit href. If generation didn't receive a real URL, the model copies the
 * token into the HTML; the review page then treats it as a relative path
 * (`/interested-autoresponder/[AUDIT_URL]` → "Review draft not found").
 * Swap those placeholders for the real shopping-audit URL.
 */
export function applyReplyLinkPlaceholders(text, { auditUrl } = {}) {
    const source = text == null ? '' : String(text);
    const url = String(auditUrl || '').trim();
    if (!source || !url) return source;
    let out = source
        .replace(/https?:\/\/[^\s"'<>]*\/interested-autoresponder\/\[?AUDIT_URL\]?/gi, url)
        .replace(/\[AUDIT_URL\]/g, url)
        .replace(/AUDIT_URL/g, url)
        .replace(/\[PREVIEW_URL\]/g, url)
        .replace(/\bPREVIEW_URL\b/g, url);
    // Prompt copies sometimes emit <a href=""> when no audit URL was supplied.
    if (!/vulcan-shopping-audit(?:-[a-z0-9-]+)?\.vercel\.app/i.test(out)) {
        out = out.replace(/<a(\s+)href=(["'])\2/i, `<a$1href=$2${url}$2`);
    }
    return out;
}

export function withAuditUrlVars(vars, auditUrl) {
    const url = String(auditUrl || '').trim();
    if (!url) return vars || {};
    return { ...(vars || {}), audit_url: url };
}

export function generateReviewToken() {
    return crypto.randomBytes(32).toString('hex');
}

function escapeHtml(value = '') {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** Escape plain text and link its URLs, leaving punctuation after a URL outside the link. */
function linkifyText(text) {
    const parts = [];
    let lastIndex = 0;
    for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
        const { url } = splitUrlAndTrailingPunctuation(match[0]);
        const href = escapeHtml(url);
        parts.push(escapeHtml(text.slice(lastIndex, match.index)));
        parts.push(`<a href="${href}" style="color:#2563eb;">${href}</a>`);
        lastIndex = match.index + url.length;
    }
    parts.push(escapeHtml(text.slice(lastIndex)));
    return parts.join('').replace(/\n/g, '<br>');
}

export function plainTextToHtml(text = '') {
    const trimmed = String(text || '').trim();
    if (!trimmed) return '';
    const paragraphs = trimmed
        .split(/\n{2,}/)
        .map((paragraph) => `<p style="margin:0 0 1em 0;">${linkifyText(paragraph)}</p>`)
        .join('\n');
    return `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222;">\n${paragraphs}\n</body></html>`;
}

function decodeBasicHtmlEntities(text = '') {
    return String(text || '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&#x27;/gi, "'")
        .replace(/&#x2F;/gi, '/');
}

function htmlToPlainText(html = '') {
    if (!html || typeof html !== 'string') return '';

    let text = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '');

    text = text.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_match, attrs, label) => {
        const hrefMatch = String(attrs || '').match(/\bhref\s*=\s*["']([^"']+)["']/i);
        const href = decodeBasicHtmlEntities(hrefMatch?.[1] || '').trim();
        const cleanLabel = htmlToPlainText(label).trim();
        if (!href) return cleanLabel;
        if (!cleanLabel || cleanLabel === href) return href;
        return `${cleanLabel}: ${href}`;
    });

    return decodeBasicHtmlEntities(text)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<\/div>/gi, '\n')
        .replace(/<\/li>/gi, '\n')
        .replace(/<\/h[1-6]>/gi, '\n\n')
        .replace(/<\/blockquote>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function normalizeOutgoingReplyText(text = '') {
    const normalized = String(text || '').trim();
    if (!normalized) return '';
    const decoded = decodeBasicHtmlEntities(normalized);
    if (!/<\/?[a-z][\s\S]*>/i.test(normalized) && !/<\/?[a-z][\s\S]*>/i.test(decoded)) {
        return decoded;
    }
    return htmlToPlainText(decoded);
}

function buildReplySnippet(text = '') {
    if (!text) return null;
    const firstLine = String(text)
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean);
    return firstLine || null;
}

export async function fetchPromptConfig(db, clientId, campaignId) {
    const result = await db.query(
        `SELECT p.id, p.campaign_id, p.version, p.system_prompt, p.active, p.agent_mode,
                ic.name AS campaign_name
         FROM interested_autoresponder_prompts p
         JOIN instantly_campaigns ic ON ic.id = p.campaign_id
         WHERE p.client_id = $1
           AND p.campaign_id = $2
           AND p.active = TRUE
         LIMIT 1`,
        [clientId, campaignId]
    );
    return result.rows[0] || null;
}

async function cancelSupersededOpenDrafts(db, contactId, campaignId) {
    const result = await db.query(
        `UPDATE interested_autoresponder_drafts
         SET status = 'cancelled',
             updated_at = NOW()
         WHERE contact_id = $1
           AND campaign_id = $2
           AND status = ANY($3::text[])
         RETURNING id`,
        [contactId, campaignId, REPLACEABLE_DRAFT_STATUSES]
    );
    return result.rows.map((row) => row.id);
}

/** Cancel open drafts once the lead is no longer interested or in a warm follow-up. */
export async function cancelNonInterestedAutoResponderDrafts(db, contactId, campaignId) {
    const result = await db.query(
        `UPDATE interested_autoresponder_drafts d
         SET status = 'cancelled',
             updated_at = NOW()
         FROM contact_instantly_campaigns cic, clients cl
         WHERE d.contact_id = $1
           AND d.campaign_id = $2
           AND d.contact_id = cic.contact_id
           AND d.campaign_id = cic.campaign_id
           AND d.status = ANY($3::text[])
           AND cl.id = d.client_id
           AND NOT ${draftStillWantedSql('$4')}
         RETURNING d.id`,
        [contactId, campaignId, REPLACEABLE_DRAFT_STATUSES, INTERESTED_PENDING_REVIEW_LAST_EVENT_TYPES]
    );
    return result.rows.map((row) => row.id);
}

/** Sweep stale open drafts for a client whose interest status has moved away from interested. */
export async function cancelStalePendingReviewDraftsForClient(db, clientId) {
    const result = await db.query(
        `UPDATE interested_autoresponder_drafts d
         SET status = 'cancelled',
             updated_at = NOW()
         FROM contact_instantly_campaigns cic, clients cl
         WHERE d.client_id = $1
           AND d.contact_id = cic.contact_id
           AND d.campaign_id = cic.campaign_id
           AND d.status IN ('pending_review', 'researching')
           AND cl.id = d.client_id
           AND NOT ${draftStillWantedSql('$2')}
         RETURNING d.id`,
        [clientId, INTERESTED_PENDING_REVIEW_LAST_EVENT_TYPES]
    );
    return result.rows.map((row) => row.id);
}

async function fetchSourceEventDetails(db, sourceEventId) {
    const result = await db.query(
        `SELECT id, lead_email, message_text, reply_text_snippet, reply_category, payload
         FROM contact_instantly_events
         WHERE id = $1
         LIMIT 1`,
        [sourceEventId]
    );
    return result.rows[0] || null;
}

function extractMessageTextFromEventRow(row) {
    if (!row) return null;

    const direct = asTrimmedText(row.message_text) || asTrimmedText(row.reply_text_snippet);
    if (direct) return direct;

    let payload = row.payload;
    if (typeof payload === 'string') {
        try {
            payload = JSON.parse(payload);
        } catch {
            payload = null;
        }
    }
    if (!payload || typeof payload !== 'object') return null;

    const nested = payload.data && typeof payload.data === 'object' ? payload.data : null;
    return asTrimmedText(
        payload.message_text
        || payload.reply_text
        || payload.text
        || payload.body
        || payload.message
        || payload.reply_text_snippet
        || nested?.message_text
        || nested?.reply_text
        || nested?.text
        || nested?.body
    );
}

async function fetchRecentThreadMessages(db, contactId, campaignId, { limit = 5 } = {}) {
    const result = await db.query(
        `SELECT message_text, reply_text_snippet, payload, event_timestamp
         FROM contact_instantly_events
         WHERE contact_id = $1
           AND campaign_id = $2
           AND (
               message_text IS NOT NULL
               OR reply_text_snippet IS NOT NULL
               OR COALESCE(payload->>'message_text', '') <> ''
               OR COALESCE(payload->>'reply_text', '') <> ''
               OR COALESCE(payload->>'text', '') <> ''
           )
         ORDER BY event_timestamp DESC NULLS LAST, created_at DESC NULLS LAST
         LIMIT $3`,
        [contactId, campaignId, limit]
    );

    const parts = result.rows
        .slice()
        .reverse()
        .map((row) => extractMessageTextFromEventRow(row))
        .filter(Boolean);

    return parts.length ? parts.join('\n\n---\n\n') : null;
}

async function resolvePreviousLeadMessageForDraft(db, {
    sourceEvent,
    contactId,
    campaignId,
    replySourceEventId = null
}) {
    if (replySourceEventId) {
        const replyEvent = await fetchSourceEventDetails(db, replySourceEventId);
        const fromReply = extractMessageTextFromEventRow(replyEvent);
        if (fromReply) return fromReply;
    }

    const fromSource = extractMessageTextFromEventRow(sourceEvent);
    if (fromSource) return fromSource;

    return fetchRecentThreadMessages(db, contactId, campaignId);
}

/**
 * Every email in the contact's thread for the review page, oldest first.
 * Pulls the event rows that can carry a body and lets buildThreadMessages
 * classify/dedupe them (Instantly emits several events per email).
 */
export async function fetchThreadMessagesForReview(db, contactId, campaignId, leadEmail) {
    if (!contactId || !campaignId) return [];
    const result = await db.query(
        `SELECT id, event_type, event_timestamp, lead_email, email_account,
                message_text, reply_text_snippet, payload
         FROM contact_instantly_events
         WHERE contact_id = $1
           AND campaign_id = $2
           AND (
               message_text IS NOT NULL
               OR reply_text_snippet IS NOT NULL
               OR payload ?| ARRAY['email_text', 'email_html', 'reply_text', 'reply_html', 'reply_text_snippet']
           )
         ORDER BY event_timestamp DESC NULLS LAST, created_at DESC NULLS LAST
         LIMIT $3`,
        [contactId, campaignId, THREAD_MESSAGE_LIMIT * 3]
    );
    return buildThreadMessages(result.rows, { leadEmail });
}

/** Every email with this person across all campaigns, oldest first. */
export async function fetchContactHistoryMessages(db, contactId, leadEmail) {
    if (!contactId) return [];
    const result = await db.query(
        `SELECT id, event_type, event_timestamp, lead_email, email_account,
                message_text, reply_text_snippet, payload
         FROM contact_instantly_events
         WHERE contact_id = $1
           AND (
               message_text IS NOT NULL
               OR reply_text_snippet IS NOT NULL
               OR payload ?| ARRAY['email_text', 'email_html', 'reply_text', 'reply_html', 'reply_text_snippet']
           )
         ORDER BY event_timestamp DESC NULLS LAST, created_at DESC NULLS LAST
         LIMIT $2`,
        [contactId, THREAD_MESSAGE_LIMIT * 3]
    );
    return buildThreadMessages(result.rows, { leadEmail });
}

export async function fetchLatestThreadMetadata(db, contactId, campaignId) {
    const [subjectResult, threadReply] = await Promise.all([
        db.query(
            `SELECT COALESCE(
                NULLIF(BTRIM(e.payload->>'subject'), ''),
                NULLIF(BTRIM(e.payload->>'email_subject'), ''),
                NULLIF(BTRIM(e.payload->>'thread_subject'), ''),
                NULLIF(BTRIM(e.payload->>'reply_subject'), '')
            ) AS thread_subject
             FROM contact_instantly_events e
             WHERE e.contact_id = $1
               AND e.campaign_id = $2
               AND COALESCE(
                   NULLIF(BTRIM(e.payload->>'subject'), ''),
                   NULLIF(BTRIM(e.payload->>'email_subject'), ''),
                   NULLIF(BTRIM(e.payload->>'thread_subject'), ''),
                   NULLIF(BTRIM(e.payload->>'reply_subject'), '')
               ) IS NOT NULL
             ORDER BY e.event_timestamp DESC NULLS LAST, e.created_at DESC NULLS LAST
             LIMIT 1`,
            [contactId, campaignId]
        ),
        fetchThreadReplyMetadata(db, contactId, campaignId)
    ]);

    return {
        thread_subject: subjectResult.rows[0]?.thread_subject || null,
        reply_to_uuid: threadReply.reply_to_uuid || null,
        eaccount: threadReply.eaccount || null
    };
}

export async function fetchAgencyAndClientSettings(agencyId, clientIdOrSlug) {
    const [agencySettings, clientRow] = await Promise.all([
        getAgencySettings(agencyId),
        resolveClientRow(agencyId, clientIdOrSlug)
    ]);
    const clientSlug = String(clientRow?.slug || '').trim().toLowerCase();
    const useActiveFungiStoryUrl = clientSlug === ACTIVE_FUNGI_CLIENT_SLUG;
    return {
        openaiKey: asTrimmedText(agencySettings?.openai_key),
        // Agent-mode prompts get a web_search tool only when the agency has Serper.
        serperKey: asTrimmedText(agencySettings?.serper_key),
        ntfyTopic: asTrimmedText(clientRow?.ntfy_topic),
        instantlyKey: asTrimmedText(clientRow?.instantly_key),
        clientSlug: clientSlug || null,
        // Reply preview mechanism, NOT pipeline access: only agencies with
        // features.autoresponderShoppingAudit (Vulcan) build audit previews
        // up front. Essence AI Email Generation may call generate_store_preview
        // during draft generation; Cut Klaviyo Bill and Active Fungi never do.
        shoppingAuditReply: hasInterestedReplyShoppingAuditFeature(agencySettings),
        skipPopupPreview: POPUP_PREVIEW_SKIP_CLIENT_SLUGS.has(clientSlug),
        // Durable research workflow before drafting — per-agency opt-in.
        replyResearchAgent: hasReplyResearchAgentFeature(agencySettings),
        // Active Fungi only: personalized story page via {{story_url}} — never
        // for other clients on this agency (Essence Retention, Vulcan, etc.).
        useActiveFungiStoryUrl
    };
}

async function resolveClientInstantlyKey(agencyId, clientId, cachedKey = null) {
    const fromDraft = asTrimmedText(cachedKey);
    if (fromDraft) return fromDraft;
    const clientRow = await getClientRowById(agencyId, clientId);
    return asTrimmedText(clientRow?.instantly_key);
}

export function normalizeRegenerateInstructions(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    return text.slice(0, MAX_REGENERATE_INSTRUCTIONS_LENGTH);
}

/**
 * Puts reviewer regenerate instructions above the campaign system prompt so they
 * win conflicts with campaign copy, CTA guidance, and the research brief.
 */
export function prependPriorityInstructions(systemPrompt, additionalInstructions) {
    const extra = normalizeRegenerateInstructions(additionalInstructions);
    const base = String(systemPrompt || '');
    if (!extra) return base;
    return [
        'HIGHEST PRIORITY — additional instructions from the reviewer for this regeneration.',
        'Follow these even if they conflict with the campaign system prompt, CTA guidance, or research brief below.',
        '',
        extra,
        '',
        '---',
        '',
        base
    ].join('\n');
}

export async function generateDraftReply({
    openaiKey,
    systemPrompt,
    campaignName,
    leadEmail,
    threadSubject,
    previousLeadMessage,
    auditPreviewUrl = null,
    essenceAiPreviewUrl = null,
    // Structured research brief ({ company, domain, industry, summary, talkingPoints,
    // risks, sources, reviewCount, estimatedVisitors })
    // produced by the interested-research workflow. Optional — inline drafts pass nothing.
    researchBrief = null,
    // When true, the campaign system prompt already owns the CTA (Active Fungi
    // story URL, Cut Klaviyo Bill Calendly, Essence AI Calendly-default, etc.).
    // Skip shopping-audit / Essence-AI-demo CTA instructions so they don't fight it.
    systemPromptOwnsCta = false,
    additionalInstructions = null,
    // Essence AI Email Generation: offer generate_store_preview instead of
    // building the popup up front. The model calls it only when the campaign
    // prompt says the preview is the right CTA.
    essenceStorePreviewTool = false,
    previewDomain = null,
    // Prompt agent_mode: { contactId, campaignId, templateVars, serperKey }.
    // The model runs a tool loop and decides what to look up (interestedReplyAgent.js).
    agent = null,
    // { instantlyKey, replyToUuid, eaccount }: decide who the draft goes to (reply
    // to the lead, or forward to someone the lead pointed us to) before writing
    // it (draftDelivery.js). Omit for previews with no real thread.
    deliveryContext = null
}) {
    const deliveryDecision = deliveryContext?.replyToUuid
        ? await decideDraftDelivery({
            openaiKey,
            instantlyKey: deliveryContext.instantlyKey,
            replyToUuid: deliveryContext.replyToUuid,
            eaccount: deliveryContext.eaccount,
            leadEmail,
            leadMessage: previousLeadMessage,
            threadSubject,
            logger: (line) => console.log(line)
        })
        : null;
    const delivery = deliveryDecision
        ? serializeDelivery(deliveryDecision.delivery, deliveryDecision.participants)
        : null;
    const deliveryBlock = deliveryDecision
        ? deliveryPromptBlock(deliveryDecision.delivery, deliveryDecision.participants, { leadEmail })
        : '';
    let previewUrl = asTrimmedText(auditPreviewUrl) || asTrimmedText(essenceAiPreviewUrl);
    const enablePreviewTool = Boolean(essenceStorePreviewTool) && !previewUrl;
    let ctaBlock = '';
    if (!systemPromptOwnsCta) {
        ctaBlock = previewUrl
            ? `CTA instruction: A personalized shopping ad audit has already been generated for this prospect's store. Use the Shopping audit URL above as the sole CTA link — link text should be "See what we built for your store". Do NOT include the Calendly booking link.`
            : `CTA instruction: Use the Calendly booking link as the CTA: https://calendly.com/essencesoftwaredevelopment/essence-ai-demo`;
    }
    const briefBlock = formatResearchBriefForPrompt(researchBrief);
    const effectiveSystemPrompt = applyReplyLinkPlaceholders(
        prependPriorityInstructions(
            deliveryBlock ? [String(systemPrompt || ''), '', '---', '', deliveryBlock].join('\n') : systemPrompt,
            additionalInstructions
        ),
        { auditUrl: previewUrl }
    );

    if (agent) {
        const agentResult = await generateAgentDraftReply({
            openaiKey,
            effectiveSystemPrompt,
            campaignName,
            leadEmail,
            threadSubject,
            previousLeadMessage,
            previewUrl,
            ctaBlock: systemPromptOwnsCta ? '' : ctaBlock,
            briefBlock,
            researchBrief,
            enablePreviewTool,
            previewDomain,
            agent
        });
        return { ...agentResult, delivery };
    }

    const client = new OpenAI({ apiKey: openaiKey });
    const userContent = [
        `Campaign: ${campaignName || 'Unknown campaign'}`,
        `Lead email: ${leadEmail || 'Unknown lead'}`,
        `Thread subject: ${threadSubject || '(use existing thread subject)'}`,
        previewUrl && !systemPromptOwnsCta
            ? [
                `Shopping audit URL: ${previewUrl}`,
                'Use that exact URL as the audit href. Never output AUDIT_URL, [AUDIT_URL], or any other placeholder in an <a> tag.'
            ].join('\n')
            : '',
        enablePreviewTool
            ? [
                `A ${ESSENCE_STORE_PREVIEW_TOOL_NAME} tool is available.`,
                'Call it only when the campaign system prompt says to send the store preview',
                '(they asked to see a demo/preview, or are not ready to book).',
                'After it returns a URL, use that exact href in place of PREVIEW_URL.',
                'If you do not call the tool, use the Calendly CTA from the system prompt',
                'and do not mention a store preview or output PREVIEW_URL.'
            ].join(' ')
            : '',
        '',
        delivery?.mode === 'forward'
            ? 'Write the plain-text email described under DELIVERY in the system prompt.'
            : 'Write a plain-text reply to the interested lead.',
        'Do not include a subject line.',
        'Do not use markdown.',
        'Preserve the conversational context from the lead message below.',
        '',
        ctaBlock,
        '',
        briefBlock
            ? [
                'Research brief on the lead\'s company (verified via web research).',
                'Use it to make the reply specific to their business — reference at most',
                'one or two of these facts naturally; never invent facts beyond the brief:',
                briefBlock,
                ''
            ].join('\n')
            : '',
        'Lead message/thread context:',
        previousLeadMessage || '(no message text available)'
    ].filter(Boolean).join('\n');

    const messages = [
        { role: 'system', content: effectiveSystemPrompt },
        { role: 'user', content: userContent }
    ];
    const tools = enablePreviewTool ? [essenceStorePreviewToolDefinition()] : null;
    const response = await runDraftChat({
        client,
        messages,
        tools,
        leadEmail,
        previewDomain,
        researchBrief,
        onPreviewUrl: (url) => {
            previewUrl = url;
        }
    });
    const content = response.choices?.[0]?.message?.content || '';
    return {
        model: response.model || DEFAULT_MODEL,
        renderedText: pinAssessmentLinks(
            applyReplyLinkPlaceholders(String(content).trim(), { auditUrl: previewUrl }),
            systemPrompt
        ),
        previewUrl: previewUrl || null,
        agentTrace: null,
        delivery
    };
}

async function generateAgentDraftReply({
    openaiKey,
    effectiveSystemPrompt,
    campaignName,
    leadEmail,
    threadSubject,
    previousLeadMessage,
    previewUrl,
    ctaBlock,
    briefBlock,
    researchBrief,
    enablePreviewTool,
    previewDomain,
    agent
}) {
    const domain = normalizeAuditDomain(previewDomain) || domainFromLeadEmail(leadEmail);
    const input = [
        `Campaign: ${campaignName || 'Unknown campaign'}`,
        `Lead email: ${leadEmail || 'Unknown lead'}`,
        `Company website: ${domain ? `https://${domain}` : '(unknown)'}`,
        `Thread subject: ${threadSubject || '(use existing thread subject)'}`,
        previewUrl ? `Shopping audit URL: ${previewUrl}` : '',
        ctaBlock,
        '',
        briefBlock
            ? [
                'Starting research on their company (automated homepage + web search; may be incomplete):',
                briefBlock,
                ''
            ].join('\n')
            : '',
        'Lead\'s latest message / thread context:',
        previousLeadMessage || '(no message text available)'
    ].filter(Boolean).join('\n');

    const { contactId, campaignId, templateVars, serperKey } = agent;
    const result = await runReplyAgent({
        openaiKey,
        instructions: [effectiveSystemPrompt, '', '---', '', REPLY_AGENT_GUIDANCE].join('\n'),
        input,
        serperKey: serperKey || null,
        loadThread: contactId && campaignId
            ? () => fetchThreadMessagesForReview(pool, contactId, campaignId, leadEmail)
            : null,
        leadProfile: templateVars ? buildAgentLeadProfile(templateVars) : null,
        generateStorePreview: enablePreviewTool && domain
            ? (reason) => {
                console.log(
                    `[interested-autoresponder] agent ${ESSENCE_STORE_PREVIEW_TOOL_NAME} domain=${domain}`
                    + (reason ? ` reason=${reason}` : '')
                );
                return callPopupFormGenerate(leadEmail, popupOptionsFromResearchBrief(researchBrief, domain));
            }
            : null,
        allowedUrls: domain ? [`https://${domain}`] : []
    });
    const finalPreviewUrl = result.previewUrl || previewUrl || null;
    return {
        model: result.model,
        renderedText: pinAssessmentLinks(
            applyReplyLinkPlaceholders(result.reply, { auditUrl: finalPreviewUrl }),
            effectiveSystemPrompt
        ),
        previewUrl: finalPreviewUrl,
        agentTrace: result.trace
    };
}

/** generateDraftReply's `agent` option for a prompt row, or null when agent mode is off. */
export function replyAgentOptions(promptConfig, { contactId, campaignId, templateVars, settings }) {
    if (!promptConfig?.agent_mode) return null;
    return {
        contactId: contactId || null,
        campaignId: campaignId || null,
        templateVars: templateVars || null,
        serperKey: settings?.serperKey || null
    };
}

async function runDraftChat({
    client,
    messages,
    tools,
    leadEmail,
    previewDomain,
    researchBrief,
    onPreviewUrl
}) {
    const first = await client.chat.completions.create({
        model: DEFAULT_MODEL,
        messages,
        ...(tools ? { tools, tool_choice: 'auto', parallel_tool_calls: false } : {})
    });
    if (!tools) return first;

    const message = first.choices?.[0]?.message;
    const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    if (!toolCalls.length) return first;

    messages.push({
        role: 'assistant',
        content: message.content ?? null,
        tool_calls: toolCalls
    });

    let generatedPreviewUrl = null;
    for (const call of toolCalls) {
        const toolCallId = call?.id;
        const name = call?.function?.name;
        if (!toolCallId) continue;
        if (name !== ESSENCE_STORE_PREVIEW_TOOL_NAME) {
            messages.push({
                role: 'tool',
                tool_call_id: toolCallId,
                content: JSON.stringify({ error: 'unknown_tool' })
            });
            continue;
        }
        if (!generatedPreviewUrl) {
            const domain = normalizeAuditDomain(previewDomain) || domainFromLeadEmail(leadEmail);
            const reason = parseStorePreviewToolReason(call.function?.arguments);
            console.log(
                `[interested-autoresponder] ${ESSENCE_STORE_PREVIEW_TOOL_NAME} domain=${domain || 'none'}`
                + (reason ? ` reason=${reason}` : '')
            );
            generatedPreviewUrl = domain
                ? await callPopupFormGenerate(leadEmail, popupOptionsFromResearchBrief(researchBrief, domain))
                : null;
            if (generatedPreviewUrl) onPreviewUrl?.(generatedPreviewUrl);
        }
        messages.push({
            role: 'tool',
            tool_call_id: toolCallId,
            content: JSON.stringify(
                generatedPreviewUrl
                    ? {
                        previewUrl: generatedPreviewUrl,
                        instruction: 'Use this exact URL in place of PREVIEW_URL. Do not output the placeholder.'
                    }
                    : {
                        error: 'Preview generation failed. Do not invent a URL. Use the Calendly booking link from the system prompt instead.'
                    }
            )
        });
    }

    return client.chat.completions.create({
        model: DEFAULT_MODEL,
        messages
    });
}

/** The promise's value if it settles within `ms`, else null (the promise keeps running). */
async function settleWithin(promise, ms) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), ms);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** FaceTime audio + SMS URIs for an E.164-ish number, or null when too short to dial. */
export function phoneLinksForPhone(number) {
    const digits = String(number || '').replace(/[^\d+]/g, '');
    const normalized = digits.startsWith('+') ? `+${digits.slice(1).replace(/\+/g, '')}` : digits.replace(/\+/g, '');
    if (normalized.replace(/\D/g, '').length < 6) return null;
    return { facetime: `facetime-audio://${normalized}`, sms: `sms:${normalized}` };
}

function formatPhoneLine(phone) {
    return phone.country ? `${phone.number} (${phone.country})` : phone.number;
}

/** ntfy "FaceTime" + "Text" buttons when there is a number, plus "Close" when the lead is in Close. */
export function ntfyCallActionHeader(phone, closeUrl = null) {
    const links = phoneLinksForPhone(phone?.number);
    const actions = [
        links ? `view, FaceTime, ${links.facetime}` : null,
        links ? `view, Text, ${links.sms}` : null,
        closeUrl ? `view, Close, ${closeUrl}` : null
    ].filter(Boolean);
    return actions.length ? { 'Actions': actions.join('; ') } : {};
}

/** Founder phone found by the Enrow lookup, or null. */
export async function loadContactPhone(db, contactId) {
    if (contactId == null) return null;
    try {
        const result = await db.query(
            `SELECT phone, phone_country FROM contacts WHERE id = $1`,
            [contactId]
        );
        const row = result.rows[0];
        const number = String(row?.phone || '').trim();
        return number ? { number, country: row.phone_country || null } : null;
    } catch (error) {
        console.warn(`[interested-autoresponder] phone lookup read failed contact=${contactId}:`, error?.message || error);
        return null;
    }
}

/**
 * Follow-up push when the phone lookup finishes after the review alert already
 * went out (inline path) — so the number still reaches whoever works the lead.
 */
export async function sendNtfyPhoneFoundNotification(topic, { leadEmail, phone, reviewUrl, closeUrl = null }) {
    if (!topic || !phone?.number) return { notified: false };
    const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Title': `Phone found: ${leadEmail}`,
            'Tags': 'telephone_receiver',
            ...(reviewUrl ? { 'Click': reviewUrl } : {}),
            ...ntfyCallActionHeader(phone, closeUrl)
        },
        body: [
            `Lead: ${leadEmail}`,
            `Phone: ${formatPhoneLine(phone)}`,
            closeUrl ? `Close: ${closeUrl}` : null,
            reviewUrl ? `Review URL: ${reviewUrl}` : null
        ].filter(Boolean).join('\n')
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`ntfy phone notification failed (${response.status}): ${text || response.statusText}`);
    }
    return { notified: true };
}

export async function sendNtfyNotification(topic, { leadEmail, campaignName, reviewUrl, isFollowUp = false, isResurfaced = false, phone = null, closeUrl = null }) {
    if (!topic) return { notified: false, reason: 'missing_topic' };

    const titlePrefix = isResurfaced
        ? 'Follow up today'
        : (isFollowUp ? 'New Response Follow-up Review' : 'Interested lead reply review');

    const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Title': `${titlePrefix}: ${leadEmail}`,
            'Tags': 'mailbox_with_mail,robot_face',
            'Click': reviewUrl,
            ...ntfyCallActionHeader(phone, closeUrl)
        },
        body: [
            `Lead: ${leadEmail}`,
            `Campaign: ${campaignName || 'Unknown campaign'}`,
            phone?.number ? `Phone: ${formatPhoneLine(phone)}` : null,
            closeUrl ? `Close: ${closeUrl}` : null,
            isFollowUp ? 'Type: Post-autoresponder follow-up' : null,
            isResurfaced ? 'Type: Draft you scheduled for today' : null,
            `Review URL: ${reviewUrl}`
        ].filter(Boolean).join('\n')
    });

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`ntfy notification failed (${response.status}): ${text || response.statusText}`);
    }

    return { notified: true };
}

const OPENAI_BILLING_URL = 'https://platform.openai.com/settings/organization/billing';

/**
 * Turn a raw draft failure into "which service, what's wrong, how to fix it" for the
 * UI and ntfy. Works from the stored `blocked_reason` text alone (historical rows) and
 * uses the SDK error object when one is available. Popup/audit helpers never throw, so
 * a generation error is OpenAI or the database unless proven otherwise.
 */
export function classifyDraftFailure({ status = null, reason = null, error = null } = {}) {
    const text = String(reason || error?.message || '').trim();
    const lower = text.toLowerCase();
    const raw = text || 'Unknown error';
    const code = String(error?.code || error?.error?.code || '').toLowerCase();
    const httpStatus = Number(error?.status) || Number((/^(\d{3})\b/.exec(text) || [])[1]) || null;

    if (status === 'blocked_missing_thread' || lower === 'missing_thread_metadata') {
        return {
            service: 'Instantly',
            kind: 'missing_thread',
            headline: 'Instantly thread metadata missing',
            hint: 'The reply-to id / sending mailbox for this thread has not synced yet. Retry after the next Instantly sync.',
            raw
        };
    }
    if (lower.includes('no openai api key')) {
        return {
            service: 'OpenAI',
            kind: 'missing_key',
            headline: 'OpenAI API key not configured',
            hint: 'Add an OpenAI API key in agency settings, then retry.',
            raw
        };
    }

    const isOpenAiSdkError = typeof OpenAI?.APIError === 'function' && error instanceof OpenAI.APIError;
    const openAiPhrases = [
        'no credits remaining', 'exceeded your current quota', 'insufficient_quota',
        'incorrect api key', 'invalid api key', 'invalid_api_key',
        'rate limit reached', 'model_not_found', 'does not exist or you do not have access'
    ];
    const isOpenAi = isOpenAiSdkError
        || lower.includes('openai')
        || openAiPhrases.some((phrase) => lower.includes(phrase));

    if (isOpenAi) {
        if (
            code === 'insufficient_quota'
            || lower.includes('no credits remaining')
            || lower.includes('exceeded your current quota')
            || lower.includes('insufficient_quota')
        ) {
            return {
                service: 'OpenAI',
                kind: 'out_of_credits',
                headline: 'OpenAI is out of credits',
                hint: `Add credits to the agency's OpenAI organisation (${OPENAI_BILLING_URL}), then retry.`,
                raw
            };
        }
        if (httpStatus === 401 || code === 'invalid_api_key' || lower.includes('incorrect api key') || lower.includes('invalid api key')) {
            return {
                service: 'OpenAI',
                kind: 'invalid_key',
                headline: 'OpenAI API key rejected',
                hint: 'The agency OpenAI key is invalid or revoked. Update it in agency settings, then retry.',
                raw
            };
        }
        if (httpStatus === 429 || code === 'rate_limit_exceeded' || lower.includes('rate limit')) {
            return {
                service: 'OpenAI',
                kind: 'rate_limited',
                headline: 'OpenAI rate limit hit',
                hint: 'Temporary — retry in a few minutes.',
                raw
            };
        }
        if (httpStatus === 404 || code === 'model_not_found' || lower.includes('does not exist')) {
            return {
                service: 'OpenAI',
                kind: 'model_unavailable',
                headline: 'OpenAI model unavailable',
                hint: 'The configured model is not available to this key. Check the model setting and key access.',
                raw
            };
        }
        if (httpStatus && httpStatus >= 500) {
            return {
                service: 'OpenAI',
                kind: 'upstream_error',
                headline: 'OpenAI service error',
                hint: 'Temporary OpenAI outage — retry shortly.',
                raw
            };
        }
        return {
            service: 'OpenAI',
            kind: 'error',
            headline: 'OpenAI request failed',
            hint: 'Retry; if it keeps failing, check the agency OpenAI key and model.',
            raw
        };
    }

    return {
        service: null,
        kind: 'error',
        headline: 'Draft generation failed',
        hint: 'Retry; if it keeps failing, check the server logs for this draft.',
        raw
    };
}

/**
 * Same client channel as the review push, so an out-of-credits key or a broken
 * prompt is caught on the first interested lead instead of silently piling up.
 * Leads with the cause ("OpenAI is out of credits") so it reads at a glance.
 */
export async function sendNtfyDraftFailureNotification(topic, { leadEmail, campaignName, failure = null, reason = null, clientUrl }) {
    if (!topic) return { notified: false, reason: 'missing_topic' };

    const classified = failure || classifyDraftFailure({ reason });
    // HTTP header values must be Latin-1; the body is UTF-8 and can carry anything.
    const title = `${classified.headline} - no reply drafted for ${leadEmail}`.replace(/[^\x20-\xFF]/g, '?');

    const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Title': title,
            'Tags': 'warning,robot_face',
            'Priority': 'high',
            ...(clientUrl ? { 'Click': clientUrl } : {})
        },
        body: [
            `Cause: ${classified.headline}`,
            `Fix: ${classified.hint}`,
            `Lead: ${leadEmail}`,
            `Campaign: ${campaignName || 'Unknown campaign'}`,
            `Detail: ${String(classified.raw || 'unknown').slice(0, 300)}`,
            clientUrl ? `Retry / dismiss on the client page: ${clientUrl}` : null
        ].filter(Boolean).join('\n')
    });

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`ntfy failure notification failed (${response.status}): ${text || response.statusText}`);
    }

    return { notified: true };
}

/** Best-effort: a notification error must never mask the original draft failure. */
async function notifyDraftGenerationFailure({ ntfyTopic, clientId, leadEmail, campaignName, reason, error = null, draftId, logger = () => {} }) {
    if (!ntfyTopic) return;
    try {
        await sendNtfyDraftFailureNotification(ntfyTopic, {
            leadEmail,
            campaignName,
            failure: classifyDraftFailure({ status: 'generation_failed', reason, error }),
            clientUrl: buildClientAutoresponderUrl(clientId)
        });
    } catch (notifyError) {
        logger(`[interested-autoresponder] ntfy failure alert failed for draft=${draftId}: ${notifyError.message}`);
    }
}

/** Instantly POST /emails/reply requires `subject`; use thread subject or a minimal fallback. */
export function resolveInstantlyReplySubject(threadSubject) {
    return asTrimmedText(threadSubject) || 'Re:';
}

const REPLY_RECIPIENT_LIMIT = 10;
const REPLY_RECIPIENT_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

function parseRecipientList(value, label) {
    const raw = Array.isArray(value) ? value : String(value ?? '').split(/[,;\s]+/);
    const emails = [];
    for (const item of raw) {
        const email = String(item ?? '').trim().toLowerCase();
        if (!email) continue;
        if (!REPLY_RECIPIENT_EMAIL_RE.test(email)) {
            const error = new Error(`"${email}" in ${label} is not a valid email address.`);
            error.statusCode = 400;
            throw error;
        }
        if (!emails.includes(email)) emails.push(email);
    }
    if (emails.length > REPLY_RECIPIENT_LIMIT) {
        const error = new Error(`${label} can have at most ${REPLY_RECIPIENT_LIMIT} addresses.`);
        error.statusCode = 400;
        throw error;
    }
    return emails;
}

/**
 * Extra To / Cc / Bcc addresses from the review page. The lead is always the
 * reply's To (Instantly has no override), so it and the sending inbox are
 * dropped, as is any address already used by an earlier list.
 */
export function normalizeReplyRecipients({ to, cc, bcc } = {}, { leadEmail = null, eaccount = null } = {}) {
    const taken = new Set([leadEmail, eaccount].map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));
    const claim = (emails) => emails.filter((email) => {
        if (taken.has(email)) return false;
        taken.add(email);
        return true;
    });
    return {
        to: claim(parseRecipientList(to, 'To')),
        cc: claim(parseRecipientList(cc, 'Cc')),
        bcc: claim(parseRecipientList(bcc, 'Bcc'))
    };
}

/**
 * To / Cc / Bcc for a forward from the review page. Unlike a reply, the lead is
 * not implied: they get it only when listed (usually on Cc). The sending inbox
 * is dropped, and To must not be empty.
 */
export function normalizeForwardRecipients({ to, cc, bcc } = {}, { eaccount = null } = {}) {
    const taken = new Set([eaccount].map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));
    const claim = (emails) => emails.filter((email) => {
        if (taken.has(email)) return false;
        taken.add(email);
        return true;
    });
    const result = {
        to: claim(parseRecipientList(to, 'To')),
        cc: claim(parseRecipientList(cc, 'Cc')),
        bcc: claim(parseRecipientList(bcc, 'Bcc'))
    };
    if (!result.to.length) {
        const error = new Error('A forward needs at least one To address.');
        error.statusCode = 400;
        throw error;
    }
    return result;
}

/** POST /api/v2/emails/forward body for a forward from the lead's thread. */
export { buildInstantlyForwardPayload };

/** Instantly /emails/reply recipient fields; omitted when empty. */
export function instantlyReplyRecipientFields({ to = [], cc = [], bcc = [] } = {}) {
    return {
        ...(to.length ? { additional_recipients: to } : {}),
        ...(cc.length ? { cc_address_email_list: cc.join(',') } : {}),
        ...(bcc.length ? { bcc_address_email_list: bcc.join(',') } : {})
    };
}

export async function fetchInstantlyEmailSubject(apiKey, emailId) {
    const id = asTrimmedText(emailId);
    if (!apiKey || !id) return null;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), INSTANTLY_REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(`${INSTANTLY_API_BASE_URL}/api/v2/emails/${encodeURIComponent(id)}`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                Accept: 'application/json'
            },
            signal: controller.signal
        });
        if (!response.ok || response.status === 204) return null;
        const email = await response.json().catch(() => null);
        return asTrimmedText(email?.subject || email?.email_subject || email?.reply_subject || null);
    } catch {
        return null;
    } finally {
        clearTimeout(timeoutId);
    }
}

async function sendInstantlyReplyDirect(apiKey, replyPayload) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), INSTANTLY_REQUEST_TIMEOUT_MS);
        try {
            const response = await fetch(`${INSTANTLY_API_BASE_URL}/api/v2/emails/reply`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    Accept: 'application/json',
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(replyPayload),
                signal: controller.signal
            });

            if (!response.ok) {
                const text = await response.text().catch(() => '');
                const retryable = response.status === 429 || response.status >= 500;
                if (retryable && attempt < 2) {
                    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
                    continue;
                }
                const error = new Error(`Instantly reply failed (${response.status}): ${text || response.statusText}`);
                error.statusCode = response.status;
                throw error;
            }

            if (response.status === 204) return null;
            return response.json();
        } catch (error) {
            if (attempt < 2 && (error?.name === 'AbortError' || error instanceof TypeError)) {
                await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
                continue;
            }
            throw error;
        } finally {
            clearTimeout(timeoutId);
        }
    }

    return null;
}

function stripQuotedReplyThread(messageText = '') {
    const lines = String(messageText || '').split('\n');
    const kept = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (/^On .+ wrote:$/i.test(trimmed)) break;
        if (/^>{1,}\s/.test(trimmed)) break;
        if (/^From:\s/i.test(trimmed) && kept.length > 3) break;
        kept.push(line);
    }
    return kept.join('\n').trim();
}

/** Whether a post-autoresponder inbound reply is positive/neutral enough to draft a response. */
export function isEligiblePostAutoresponderReplyCategory(replyCategory, interestStatus, warmFollowUpValue = null) {
    if (!isInConversationStatus(interestStatus, warmFollowUpValue)) return false;
    const category = String(replyCategory || '').trim().toLowerCase();
    if (category === 'negative') return false;
    if (category === 'positive' || category === 'neutral') return true;
    // reply_received webhooks often land as "other" while Instantly still marks the lead interested.
    return category === 'other' || category === '';
}

/** Lead asked a question or sent substantive follow-up content worth replying to. */
export function leadReplyMessageAsksOrEngages(messageText) {
    const text = stripQuotedReplyThread(messageText);
    if (!text || text.length < 15) return false;

    if (/\?/.test(text)) return true;

    const minimal = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (/^(thanks|thank you|ok|okay|got it|will do|sounds good|perfect|great)\.?!?$/.test(minimal)) {
        return false;
    }

    return text.length >= 20;
}

function asNullableInt(value) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) ? parsed : null;
}

export async function hasOpenInterestedAutoresponderDraft(db, contactId, campaignId) {
    const result = await db.query(
        `SELECT 1
         FROM interested_autoresponder_drafts
         WHERE contact_id = $1
           AND campaign_id = $2
           AND status = ANY($3::text[])
         LIMIT 1`,
        [contactId, campaignId, OPEN_DRAFT_STATUSES]
    );
    return result.rowCount > 0;
}

async function hasDraftForSourceEvent(db, sourceEventId) {
    const result = await db.query(
        `SELECT 1
         FROM interested_autoresponder_drafts
         WHERE source_event_id = $1
         LIMIT 1`,
        [sourceEventId]
    );
    return result.rowCount > 0;
}

async function hasSentAutoresponderBeforeReplyEvent(db, contactId, campaignId, replyEventId) {
    const result = await db.query(
        `SELECT EXISTS (
            SELECT 1
            FROM contact_instantly_events sent
            JOIN contact_instantly_events reply ON reply.id = $3
            WHERE sent.contact_id = $1
              AND sent.campaign_id = $2
              AND sent.event_type = 'interested_reply_sent'
              AND sent.event_timestamp < reply.event_timestamp
         ) OR EXISTS (
            SELECT 1
            FROM interested_autoresponder_drafts d
            JOIN contact_instantly_events reply ON reply.id = $3
            WHERE d.contact_id = $1
              AND d.campaign_id = $2
              AND d.status = 'sent'
              AND d.sent_at IS NOT NULL
              AND d.sent_at < reply.event_timestamp
         ) OR EXISTS (
            -- Scheduled for later, but the lead wrote again before the date.
            SELECT 1
            FROM interested_autoresponder_drafts d
            WHERE d.contact_id = $1
              AND d.campaign_id = $2
              AND d.status = 'snoozed'
         ) AS has_prior_autoresponder`,
        [contactId, campaignId, replyEventId]
    );
    return result.rows[0]?.has_prior_autoresponder === true;
}

/** Whether this reply was already handled, or a newer reply will be handled instead. */
async function replyHandledElsewhere(db, contactId, campaignId, replyEventId) {
    const result = await db.query(
        `SELECT EXISTS (
            SELECT 1
            FROM interested_autoresponder_drafts d
            WHERE d.contact_id = $1
              AND d.campaign_id = $2
              AND d.created_at >= reply.created_at
         ) AS has_later_draft,
         EXISTS (
            SELECT 1
            FROM contact_instantly_events newer
            WHERE newer.contact_id = $1
              AND newer.campaign_id = $2
              AND newer.event_type = 'reply_received'
              AND (newer.event_timestamp, newer.id) > (reply.event_timestamp, reply.id)
         ) AS has_newer_reply
         FROM contact_instantly_events reply
         WHERE reply.id = $3`,
        [contactId, campaignId, replyEventId]
    );
    const row = result.rows[0];
    if (row?.has_later_draft) return 'draft_created_since_reply';
    if (row?.has_newer_reply) return 'newer_reply_exists';
    return null;
}

/**
 * After we've sent an interested autoresponder, create a new review draft when the lead
 * sends another positive/neutral follow-up that asks or engages substantively.
 *
 * Our own send moves the lead to the client's warm follow-up status. Instantly
 * usually marks such a lead interested again within seconds of the reply, and that
 * event drafts by itself. So the first call returns WAIT_FOR_INTEREST_UPDATE and the
 * caller tries again later with afterInterestWait, to avoid drafting twice.
 */
export const WAIT_FOR_INTEREST_UPDATE = 'wait_for_interest_update';

export async function maybeCreatePostAutoresponderFollowUpDraft({
    agencyId,
    clientSlug,
    clientId,
    campaignId,
    contactId,
    instantlyLeadId,
    leadEmail,
    replyEventId,
    interestStatus = null,
    replyCategory = null,
    afterInterestWait = false,
    logger = () => {}
}) {
    if (!campaignId || !contactId || !replyEventId) {
        return { created: false, reason: 'missing_required_context' };
    }

    if (await hasDraftForSourceEvent(pool, replyEventId)) {
        return { created: false, reason: 'draft_already_exists_for_reply' };
    }

    if (await hasOpenInterestedAutoresponderDraft(pool, contactId, campaignId)) {
        return { created: false, reason: 'open_draft_exists' };
    }

    const priorAutoresponder = await hasSentAutoresponderBeforeReplyEvent(
        pool,
        contactId,
        campaignId,
        replyEventId
    );
    if (!priorAutoresponder) {
        return { created: false, reason: 'no_prior_autoresponder' };
    }

    const stateResult = await pool.query(
        `SELECT cl.warm_follow_up_interest_value,
                (SELECT cic.interest_status
                 FROM contact_instantly_campaigns cic
                 WHERE cic.contact_id = $2 AND cic.campaign_id = $3
                 LIMIT 1) AS interest_status
         FROM clients cl
         WHERE cl.id = $1`,
        [clientId, contactId, campaignId]
    );
    const warmFollowUpValue = stateResult.rows[0]?.warm_follow_up_interest_value ?? null;
    const resolvedInterestStatus = asNullableInt(interestStatus)
        ?? asNullableInt(stateResult.rows[0]?.interest_status);

    const logSkip = (reason) => logger(
        `[interested-autoresponder] no draft for second reply: contact=${contactId}`
        + ` campaign=${campaignId} replyEvent=${replyEventId} reason=${reason} status=${resolvedInterestStatus}`
    );

    const replyEvent = await fetchSourceEventDetails(pool, replyEventId);
    const resolvedReplyCategory = asTrimmedText(replyCategory)
        || asTrimmedText(replyEvent?.reply_category)
        || 'other';

    if (!isEligiblePostAutoresponderReplyCategory(resolvedReplyCategory, resolvedInterestStatus, warmFollowUpValue)) {
        logSkip('ineligible_reply_category');
        return {
            created: false,
            reason: 'ineligible_reply_category',
            replyCategory: resolvedReplyCategory,
            interestStatus: resolvedInterestStatus
        };
    }

    const messageText = extractMessageTextFromEventRow(replyEvent);
    if (!leadReplyMessageAsksOrEngages(messageText)) {
        logSkip('reply_not_engaged');
        return { created: false, reason: 'reply_not_engaged' };
    }

    if (afterInterestWait) {
        const handled = await replyHandledElsewhere(pool, contactId, campaignId, replyEventId);
        if (handled) return { created: false, reason: handled };
    } else if (isWarmFollowUpStatus(resolvedInterestStatus, warmFollowUpValue)) {
        return { created: false, reason: WAIT_FOR_INTEREST_UPDATE };
    }

    logger(
        `[interested-autoresponder] post-autoresponder follow-up draft for contact=${contactId}`
        + ` campaign=${campaignId} replyEvent=${replyEventId}`
    );

    return createInterestedAutoResponderDraftFromEvent({
        agencyId,
        clientSlug,
        clientId,
        campaignId,
        contactId,
        instantlyLeadId,
        sourceEventId: replyEventId,
        replySourceEventId: replyEventId,
        leadEmail,
        isFollowUp: true,
        logger
    });
}

/**
 * Precomputed shopping-audit signal + company domain for a contact. Best-effort:
 * the joins are optional and a lookup failure must never block a draft.
 */
export async function resolveContactSignalContext(db, contactId) {
    try {
        const result = await db.query(
            `SELECT c.signal_emission_id, se.signal_type, se.observed, se.expected,
                    co.domain_normalized AS company_domain
             FROM contacts c
             LEFT JOIN signal_emissions se ON se.id = c.signal_emission_id
             LEFT JOIN companies co ON co.id = c.company_id
             WHERE c.id = $1`,
            [contactId]
        );
        return result.rows[0] || {};
    } catch (signalErr) {
        console.warn('[interested-autoresponder] signal lookup skipped:', signalErr?.message || signalErr);
        return {};
    }
}

async function insertDraftRow(db, draft) {
    const result = await db.query(
        `INSERT INTO interested_autoresponder_drafts (
            agency_id, client_id, campaign_id, contact_id, instantly_lead_id, source_event_id,
            review_token, review_token_expires_at, status, blocked_reason, reply_to_uuid, eaccount,
            thread_subject, lead_email, previous_lead_message, system_prompt_version, model, rendered_text,
            agent_trace, delivery
        )
        VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11, $12,
            $13, $14, $15, $16, $17, $18,
            $19::jsonb, $20::jsonb
        )
        RETURNING *`,
        [
            draft.agency_id,
            draft.client_id,
            draft.campaign_id,
            draft.contact_id,
            draft.instantly_lead_id,
            draft.source_event_id,
            draft.review_token,
            draft.review_token_expires_at,
            draft.status,
            draft.blocked_reason,
            draft.reply_to_uuid,
            draft.eaccount,
            draft.thread_subject,
            draft.lead_email,
            draft.previous_lead_message,
            draft.system_prompt_version,
            draft.model,
            draft.rendered_text,
            draft.agent_trace ? JSON.stringify(draft.agent_trace) : null,
            draft.delivery ? JSON.stringify(draft.delivery) : null
        ]
    );
    return result.rows[0] || null;
}

/**
 * Whether the lead's latest reply already has its own draft: open, sent, dismissed,
 * archived or scheduled for later.
 * Instantly can mark a lead interested minutes after the reply we drafted for, and
 * that must not replace the draft or answer the same message twice. Failed and
 * blocked drafts don't count, so the event can still retry those. Marking a lead
 * interested by hand in Shields is a deliberate request and always drafts.
 */
async function latestReplyAlreadyDrafted(db, contactId, campaignId, interestEventId) {
    const result = await db.query(
        `SELECT EXISTS (
            SELECT 1
            FROM interested_autoresponder_drafts d
            WHERE (
                  d.source_event_id = latest_reply.id
                  AND (
                      d.status IN ('pending_review', 'researching', 'sent')
                      OR (d.status = 'cancelled' AND d.blocked_reason = 'dismissed')
                  )
              )
              OR (
                  -- Put away by hand after this reply, whichever event started the draft.
                  d.contact_id = $1
                  AND d.campaign_id = $2
                  AND d.created_at >= latest_reply.event_timestamp
                  AND (
                      d.status = 'snoozed'
                      OR (d.status = 'cancelled' AND d.blocked_reason = 'archived')
                  )
              )
         ) AS latest_reply_drafted
         FROM contact_instantly_events interest
         JOIN LATERAL (
            SELECT r.id, r.event_timestamp
            FROM contact_instantly_events r
            WHERE r.contact_id = $1
              AND r.campaign_id = $2
              AND r.event_type = 'reply_received'
              AND r.event_timestamp <= interest.event_timestamp
            ORDER BY r.event_timestamp DESC, r.id DESC
            LIMIT 1
         ) latest_reply ON TRUE
         WHERE interest.id = $3
           AND interest.event_type = 'lead_interested'
           AND COALESCE(interest.source, '') <> 'manual'`,
        [contactId, campaignId, interestEventId]
    );
    return result.rows[0]?.latest_reply_drafted === true;
}

export async function createInterestedAutoResponderDraftFromEvent({
    agencyId,
    clientSlug,
    clientId,
    campaignId,
    contactId,
    instantlyLeadId,
    sourceEventId,
    replySourceEventId = null,
    leadEmail,
    isFollowUp = false,
    logger = () => {}
}) {
    if (!campaignId || !contactId || !sourceEventId) {
        return { created: false, reason: 'missing_required_context' };
    }
    if (await isContactDoNotEmail(pool, contactId)) {
        logger(`[interested-autoresponder] no draft for contact=${contactId}: lead is do-not-email (won or blocked domain)`);
        return { created: false, reason: 'do_not_email' };
    }
    if (!isFollowUp && await latestReplyAlreadyDrafted(pool, contactId, campaignId, sourceEventId)) {
        logger(
            `[interested-autoresponder] no draft for contact=${contactId} campaign=${campaignId}`
            + ` event=${sourceEventId}: latest reply already has one`
        );
        return { created: false, reason: 'latest_reply_already_drafted' };
    }

    const client = await pool.connect();
    try {
        const [promptConfig, sourceEvent, storedThreadMetadata, settings] = await Promise.all([
            fetchPromptConfig(client, clientId, campaignId),
            fetchSourceEventDetails(client, sourceEventId),
            fetchLatestThreadMetadata(client, contactId, campaignId),
            fetchAgencyAndClientSettings(agencyId, clientId)
        ]);

        if (!promptConfig) {
            // No draft row is written here on purpose — campaigns without a prompt
            // are not meant to autorespond, so failure rows would be pure noise.
            // Log it, otherwise an interested lead on a campaign that *should* have
            // a prompt is dropped without a trace anywhere.
            logger(
                `[interested-autoresponder] no active prompt — skipped draft for`
                + ` contact=${contactId} campaign=${campaignId} event=${sourceEventId}`
            );
            return { created: false, reason: 'missing_active_prompt' };
        }

        let threadMetadata = storedThreadMetadata;
        if (!asTrimmedText(threadMetadata.reply_to_uuid) || !asTrimmedText(threadMetadata.eaccount)) {
            // No stored reply for this lead (e.g. it replied before the client's
            // webhook was registered): pull the thread from Instantly instead of
            // parking the draft at blocked_missing_thread.
            const backfilled = settings.instantlyKey
                ? await backfillLatestInboundThread(client, {
                    apiKey: settings.instantlyKey,
                    agencyId,
                    clientId,
                    contactId,
                    campaignId,
                    instantlyLeadId,
                    leadEmail: leadEmail || sourceEvent?.lead_email,
                    logger
                })
                : null;
            if (backfilled) {
                threadMetadata = await fetchLatestThreadMetadata(client, contactId, campaignId);
            }
        }

        const cancelledDraftIds = await cancelSupersededOpenDrafts(client, contactId, campaignId);
        if (cancelledDraftIds.length) {
            logger(`[interested-autoresponder] cancelled superseded drafts for contact=${contactId} campaign=${campaignId}: ${cancelledDraftIds.join(', ')}`);
        }

        const previousLeadMessage = await resolvePreviousLeadMessageForDraft(client, {
            sourceEvent,
            contactId,
            campaignId,
            replySourceEventId
        });
        const normalizedLeadEmail = asTrimmedText(leadEmail)
            || asTrimmedText(sourceEvent?.lead_email)
            || '';
        const replyToUuid = asTrimmedText(threadMetadata.reply_to_uuid);
        const eaccount = asTrimmedText(threadMetadata.eaccount);
        const threadSubject = asTrimmedText(threadMetadata.thread_subject);

        if (!replyToUuid || !eaccount) {
            const blockedDraft = await insertDraftRow(client, {
                agency_id: agencyId,
                client_id: clientId,
                campaign_id: campaignId,
                contact_id: contactId,
                instantly_lead_id: instantlyLeadId || null,
                source_event_id: sourceEventId,
                review_token: null,
                review_token_expires_at: null,
                status: 'blocked_missing_thread',
                blocked_reason: 'missing_thread_metadata',
                reply_to_uuid: replyToUuid,
                eaccount,
                thread_subject: threadSubject,
                lead_email: normalizedLeadEmail,
                previous_lead_message: previousLeadMessage,
                system_prompt_version: promptConfig.version,
                model: DEFAULT_MODEL,
                rendered_text: null
            });
            return { created: false, reason: 'blocked_missing_thread', draftId: blockedDraft?.id || null };
        }

        if (!settings.openaiKey) {
            const failedDraft = await insertDraftRow(client, {
                agency_id: agencyId,
                client_id: clientId,
                campaign_id: campaignId,
                contact_id: contactId,
                instantly_lead_id: instantlyLeadId || null,
                source_event_id: sourceEventId,
                review_token: null,
                review_token_expires_at: null,
                status: 'generation_failed',
                blocked_reason: 'missing_openai_key',
                reply_to_uuid: replyToUuid,
                eaccount,
                thread_subject: threadSubject,
                lead_email: normalizedLeadEmail,
                previous_lead_message: previousLeadMessage,
                system_prompt_version: promptConfig.version,
                model: DEFAULT_MODEL,
                rendered_text: null
            });
            await notifyDraftGenerationFailure({
                ntfyTopic: settings.ntfyTopic,
                clientId,
                leadEmail: normalizedLeadEmail,
                campaignName: promptConfig.campaign_name,
                reason: 'No OpenAI API key configured for this agency',
                draftId: failedDraft?.id,
                logger
            });
            return { created: false, reason: 'missing_openai_key', draftId: failedDraft?.id || null };
        }

        // Durable research path (per-agency flag): insert the draft shell as
        // 'researching' and hand off to the Vercel Workflow, which researches the
        // lead, stores the brief, builds the popup, generates the reply, and
        // promotes the draft to pending_review (+ ntfy). Trigger failure falls
        // back to the inline path below — an interested lead must never lose its
        // draft to an unreachable workflow runtime.
        if (settings.replyResearchAgent && isInterestedResearchWorkflowConfigured()) {
            const reviewToken = generateReviewToken();
            const reviewTokenExpiresAt = new Date(Date.now() + REVIEW_TOKEN_TTL_MS).toISOString();
            const researchDraft = await insertDraftRow(client, {
                agency_id: agencyId,
                client_id: clientId,
                campaign_id: campaignId,
                contact_id: contactId,
                instantly_lead_id: instantlyLeadId || null,
                source_event_id: sourceEventId,
                review_token: reviewToken,
                review_token_expires_at: reviewTokenExpiresAt,
                status: 'researching',
                blocked_reason: null,
                reply_to_uuid: replyToUuid,
                eaccount,
                thread_subject: threadSubject,
                lead_email: normalizedLeadEmail,
                previous_lead_message: previousLeadMessage,
                system_prompt_version: promptConfig.version,
                model: DEFAULT_MODEL,
                rendered_text: null
            });
            try {
                await stampResearchStep(researchDraft.id, agencyId, 'hydrate', client);
                const started = await triggerInterestedResearchWorkflow({
                    draftId: researchDraft.id,
                    agencyId,
                    isFollowUp
                });
                await attachWorkflowRunId({
                    draftId: researchDraft.id,
                    agencyId,
                    workflowRunId: started?.vercelRunId || started?.runId,
                    db: client
                });
                const reviewUrl = buildReviewUrl(reviewToken);
                logger(
                    `[interested-autoresponder] research workflow started draft=${researchDraft.id}`
                    + ` contact=${contactId} campaign=${campaignId}`
                );
                return { created: true, researching: true, draftId: researchDraft.id, reviewUrl };
            } catch (error) {
                logger(
                    `[interested-autoresponder] research workflow trigger failed draft=${researchDraft.id}`
                    + ` — falling back to inline generation: ${error.message}`
                );
                // Free the open-thread slot so the inline insert below succeeds.
                await client.query(
                    `UPDATE interested_autoresponder_drafts
                     SET status = 'cancelled',
                         blocked_reason = 'research_trigger_failed',
                         updated_at = NOW()
                     WHERE id = $1 AND status = 'researching'`,
                    [researchDraft.id]
                );
            }
        }

        await fixContactNameFromReply({ agencyId, contactId, replyText: previousLeadMessage, logger });

        // Founder phone (Enrow), in parallel with generation, then the Close lead
        // with whatever number it found. Neither rejects; both are stored on the
        // contact whether or not they beat the ntfy below.
        const phoneLookup = findPhoneForContact({ agencyId, contactId, clientId, replyText: previousLeadMessage, logger });
        const closeSync = phoneLookup.then(() => syncCloseLeadForContact({
            agencyId,
            contactId,
            clientId,
            campaignName: promptConfig.campaign_name,
            replyText: previousLeadMessage,
            logger
        }));

        let generation;
        try {
            const signalRow = await resolveContactSignalContext(client, contactId);
            const auditDomain = normalizeAuditDomain(signalRow.company_domain)
                || domainFromLeadEmail(normalizedLeadEmail);
            const preview = resolveReplyPreviewBehavior({
                settings,
                campaignName: promptConfig.campaign_name,
                systemPrompt: promptConfig.system_prompt
            });
            const useShoppingAuditReply = preview.useShoppingAuditReply;
            const useActiveFungiStoryUrl = preview.useActiveFungiStoryUrl;
            const [auditPreviewUrl, resolvedTemplateVars] = await Promise.all([
                preview.skipPopupPreview
                    ? Promise.resolve(null)
                    : generateAuditPreviewUrl(normalizedLeadEmail, {
                        domain: auditDomain,
                        useVulcanShoppingAudit: useShoppingAuditReply,
                        skipPopupPreview: preview.skipPopupPreview,
                        // Signal context only for shopping-audit reply agencies: passing it
                        // for anyone else flips the popup-form call into the shopping-
                        // preview ad, which list-growth agencies must never send.
                        ...(useShoppingAuditReply
                            ? {
                                signalEmissionId: signalRow.signal_emission_id || null,
                                signalType: signalRow.signal_type || null,
                                observed: signalRow.observed || null,
                                expected: signalRow.expected || null
                            }
                            : {})
                    }),
                resolveTemplateVars(client, contactId, campaignId, {
                    clientId,
                    emailAccount: eaccount
                })
            ]);
            const templateVars = useActiveFungiStoryUrl
                ? applyActiveFungiStoryUrlToTemplateVars(resolvedTemplateVars, { domain: auditDomain })
                : withAuditUrlVars(resolvedTemplateVars, auditPreviewUrl);
            if (useActiveFungiStoryUrl) {
                logger(`[interested-autoresponder] active-fungi story_url=${templateVars.story_url}`);
            }
            const renderedSystemPrompt = renderTemplate(promptConfig.system_prompt, templateVars);
            generation = await generateDraftReply({
                openaiKey: settings.openaiKey,
                systemPrompt: renderedSystemPrompt,
                campaignName: promptConfig.campaign_name,
                leadEmail: normalizedLeadEmail,
                threadSubject,
                previousLeadMessage,
                // Never feed the Active Fungi story URL into the shopping-audit CTA path.
                auditPreviewUrl: useActiveFungiStoryUrl ? null : auditPreviewUrl,
                systemPromptOwnsCta: preview.systemPromptOwnsCta,
                essenceStorePreviewTool: preview.canGenerateEssenceStorePreview,
                previewDomain: auditDomain,
                agent: replyAgentOptions(promptConfig, { contactId, campaignId, templateVars, settings }),
                deliveryContext: { instantlyKey: settings.instantlyKey, replyToUuid, eaccount }
            });
        } catch (error) {
            const failedDraft = await insertDraftRow(client, {
                agency_id: agencyId,
                client_id: clientId,
                campaign_id: campaignId,
                contact_id: contactId,
                instantly_lead_id: instantlyLeadId || null,
                source_event_id: sourceEventId,
                review_token: null,
                review_token_expires_at: null,
                status: 'generation_failed',
                blocked_reason: error.message || 'generation_failed',
                reply_to_uuid: replyToUuid,
                eaccount,
                thread_subject: threadSubject,
                lead_email: normalizedLeadEmail,
                previous_lead_message: previousLeadMessage,
                system_prompt_version: promptConfig.version,
                model: DEFAULT_MODEL,
                rendered_text: null
            });
            logger(`[interested-autoresponder] generation failed draft=${failedDraft?.id} contact=${contactId}: ${error.message}`);
            await notifyDraftGenerationFailure({
                ntfyTopic: settings.ntfyTopic,
                clientId,
                leadEmail: normalizedLeadEmail,
                campaignName: promptConfig.campaign_name,
                reason: error.message || 'generation_failed',
                error,
                draftId: failedDraft?.id,
                logger
            });
            return { created: false, reason: 'generation_failed', draftId: failedDraft?.id || null };
        }

        const reviewToken = generateReviewToken();
        const reviewTokenExpiresAt = new Date(Date.now() + REVIEW_TOKEN_TTL_MS).toISOString();
        const savedDraft = await insertDraftRow(client, {
            agency_id: agencyId,
            client_id: clientId,
            campaign_id: campaignId,
            contact_id: contactId,
            instantly_lead_id: instantlyLeadId || null,
            source_event_id: sourceEventId,
            review_token: reviewToken,
            review_token_expires_at: reviewTokenExpiresAt,
            status: 'pending_review',
            blocked_reason: null,
            reply_to_uuid: replyToUuid,
            eaccount,
            thread_subject: threadSubject,
            lead_email: normalizedLeadEmail,
            previous_lead_message: previousLeadMessage,
            system_prompt_version: promptConfig.version,
            model: generation.model,
            rendered_text: generation.renderedText,
            agent_trace: generation.agentTrace,
            delivery: generation.delivery || null
        });

        if (settings.ntfyTopic && savedDraft?.review_token) {
            const reviewUrl = buildReviewUrl(savedDraft.review_token);
            // Give a still-running lookup a short grace so the number usually rides
            // the review alert; otherwise a second push follows when it lands.
            const early = await settleWithin(phoneLookup, PHONE_NTFY_GRACE_MS);
            const phone = early?.status === 'found' && early.number
                ? { number: early.number, country: early.country || null }
                : null;
            const earlyClose = early ? await settleWithin(closeSync, CLOSE_NTFY_GRACE_MS) : null;
            try {
                await sendNtfyNotification(settings.ntfyTopic, {
                    leadEmail: normalizedLeadEmail,
                    campaignName: promptConfig.campaign_name,
                    reviewUrl,
                    isFollowUp,
                    phone,
                    closeUrl: earlyClose?.url || null
                });
            } catch (error) {
                logger(`[interested-autoresponder] ntfy notification failed for draft=${savedDraft.id}: ${error.message}`);
            }
            if (!early) {
                phoneLookup.then(async (late) => {
                    if (late?.status !== 'found' || !late.number) return;
                    const close = await closeSync;
                    await sendNtfyPhoneFoundNotification(settings.ntfyTopic, {
                        leadEmail: normalizedLeadEmail,
                        phone: { number: late.number, country: late.country || null },
                        reviewUrl,
                        closeUrl: close?.url || null
                    });
                }).catch((error) => {
                    logger(`[interested-autoresponder] phone ntfy failed for draft=${savedDraft.id}: ${error.message}`);
                });
            }
        }

        return {
            created: true,
            draftId: savedDraft?.id || null,
            reviewUrl: savedDraft?.review_token ? buildReviewUrl(savedDraft.review_token) : null
        };
    } finally {
        client.release();
    }
}

/**
 * Re-run drafting for a failed draft from its original source event (same path the
 * webhook takes). The failed row is cancelled only once a replacement row exists, so a
 * retry that fails again leaves exactly one visible failure per thread.
 */
export async function retryFailedInterestedAutoResponderDraft({ agencyId, clientRow, draftId, logger = () => {} }) {
    const draftResult = await pool.query(
        `SELECT id, campaign_id, contact_id, instantly_lead_id, source_event_id, lead_email, status
         FROM interested_autoresponder_drafts
         WHERE id = $1
           AND agency_id = $2
           AND client_id = $3
           AND status = ANY($4::text[])
         LIMIT 1`,
        [draftId, agencyId, clientRow.id, FAILED_DRAFT_STATUSES]
    );
    const failedDraft = draftResult.rows[0];
    if (!failedDraft) {
        const error = new Error('Failed draft not found.');
        error.statusCode = 404;
        throw error;
    }

    const result = await createInterestedAutoResponderDraftFromEvent({
        agencyId,
        clientSlug: clientRow.slug,
        clientId: clientRow.id,
        campaignId: failedDraft.campaign_id,
        contactId: failedDraft.contact_id,
        instantlyLeadId: failedDraft.instantly_lead_id,
        sourceEventId: failedDraft.source_event_id,
        leadEmail: failedDraft.lead_email,
        logger
    });

    // blocked_missing_thread is an open status and is already superseded inside the
    // create call; generation_failed is terminal and needs explicit retirement.
    if (result.draftId && result.draftId !== failedDraft.id) {
        await pool.query(
            `UPDATE interested_autoresponder_drafts
             SET status = 'cancelled',
                 blocked_reason = 'retried',
                 updated_at = NOW()
             WHERE id = $1
               AND status = ANY($2::text[])`,
            [failedDraft.id, FAILED_DRAFT_STATUSES]
        );
    }

    return { retriedDraftId: failedDraft.id, ...result };
}

/** Hide a failed draft from the review list without retrying (e.g. lead handled manually in Instantly). */
export async function dismissFailedInterestedAutoResponderDraft({ agencyId, clientRow, draftId }) {
    const result = await pool.query(
        `UPDATE interested_autoresponder_drafts
         SET status = 'cancelled',
             blocked_reason = 'dismissed',
             updated_at = NOW()
         WHERE id = $1
           AND agency_id = $2
           AND client_id = $3
           AND status = ANY($4::text[])
         RETURNING id`,
        [draftId, agencyId, clientRow.id, FAILED_DRAFT_STATUSES]
    );
    if (!result.rowCount) {
        const error = new Error('Failed draft not found.');
        error.statusCode = 404;
        throw error;
    }
    return { dismissed: true, draftId: result.rows[0].id };
}

async function loadDraftByReviewToken(token) {
    const result = await pool.query(
        `SELECT d.*,
                ic.name AS campaign_name,
                ic.instantly_campaign_id,
                c.slug AS client_slug,
                c.instantly_key AS client_instantly_key,
                c.warm_follow_up_interest_value AS client_warm_follow_up_interest_value,
                c.warm_follow_up_interest_label AS client_warm_follow_up_interest_label,
                co.domain_normalized AS company_domain,
                ct.phone AS contact_phone,
                ct.phone_country AS contact_phone_country,
                ct.phone_status AS contact_phone_status,
                ct.close_lead_id AS contact_close_lead_id,
                s.close_key AS agency_close_key,
                s.features AS agency_features,
                COALESCE(s.features->>'autoresponderShoppingAudit', 'false') = 'true'
                    AS agency_shopping_audit_reply
         FROM interested_autoresponder_drafts d
         JOIN instantly_campaigns ic ON ic.id = d.campaign_id
         JOIN clients c ON c.id = d.client_id AND c.agency_id = d.agency_id
         LEFT JOIN agency_settings s ON s.agency_id = d.agency_id
         LEFT JOIN contacts ct ON ct.id = d.contact_id
         LEFT JOIN companies co ON co.id = ct.company_id
         WHERE d.review_token = $1
         LIMIT 1`,
        [token]
    );
    const draft = result.rows[0] || null;
    if (!draft) {
        const error = new Error('Review draft not found.');
        error.statusCode = 404;
        throw error;
    }
    if (draft.review_token_expires_at && new Date(draft.review_token_expires_at).getTime() < Date.now()) {
        await pool.query(
            `UPDATE interested_autoresponder_drafts
             SET status = 'expired', updated_at = NOW()
             WHERE id = $1 AND status <> 'sent'`,
            [draft.id]
        );
        const error = new Error('Review link has expired.');
        error.statusCode = 410;
        throw error;
    }
    return draft;
}

async function loadPendingReviewDraft(token) {
    const draft = await loadDraftByReviewToken(token);
    if (draft.status === 'researching') {
        const error = new Error('Draft is regenerating. Please wait for it to finish.');
        error.statusCode = 409;
        throw error;
    }
    if (draft.status !== 'pending_review') {
        const error = new Error('Review draft is no longer available.');
        error.statusCode = 409;
        throw error;
    }
    return draft;
}

/**
 * The Vulcan shopping-audit URL is a per-agency reply mechanism, never a
 * default. Only agencies with features.autoresponderShoppingAudit may have it
 * substituted into a draft — otherwise a draft that left an empty `<a href="">`
 * or an AUDIT_URL/PREVIEW_URL token would get the Vulcan audit link injected on
 * the review page and at send time, which is exactly how an Essence Retention
 * reply once went out pointing at the shopping audit.
 */
export function draftAuditUrl(draft) {
    if (!draft?.agency_shopping_audit_reply) return null;
    const website = resolveLeadWebsite(draft?.company_domain, draft?.lead_email);
    return buildVulcanShoppingAuditUrl(website.domain);
}

/**
 * Last line of defence before an email leaves: a draft belonging to a
 * non-shopping-audit client must never carry a vulcan-shopping-audit link, even
 * if one was baked into rendered_text by an older build. Swap it for the
 * campaign's own booking URL when we have one, otherwise unwrap the anchor so
 * the copy sends as plain text rather than linking to the wrong product.
 */
export function stripForeignAuditLinks(html, { fallbackUrl = null } = {}) {
    const source = html == null ? '' : String(html);
    if (!/vulcan-shopping-audit(?:-[a-z0-9-]+)?\.vercel\.app/i.test(source)) return source;
    const replacement = String(fallbackUrl || '').trim();
    if (replacement) {
        return source.replace(
            /https?:\/\/vulcan-shopping-audit(?:-[a-z0-9-]+)?\.vercel\.app[^\s"'<>]*/gi,
            replacement
        );
    }
    return source.replace(
        /<a\b[^>]*href=(["'])https?:\/\/vulcan-shopping-audit(?:-[a-z0-9-]+)?\.vercel\.app[^"']*\1[^>]*>([\s\S]*?)<\/a>/gi,
        '$2'
    );
}

/** Contact phone for the review page: the number, or just the lookup state. */
export function serializeReviewPhone(draft) {
    const number = String(draft?.contact_phone || '').trim();
    const status = draft?.contact_phone_status || null;
    if (!number && !status) return null;
    return {
        number: number || null,
        country: number ? draft.contact_phone_country || null : null,
        links: number ? phoneLinksForPhone(number) : null,
        status: number ? 'found' : status
    };
}

/**
 * Close.com lead for the review page: the link once synced; `enabled` lets the
 * page offer "Add to Close" when the agency uses Close but the lead isn't in yet.
 */
export function serializeReviewClose(draft) {
    const url = closeLeadUrl(draft?.contact_close_lead_id);
    if (url) return { url, enabled: true };
    const enabled = closeLeadsEnabled(
        { close_key: draft?.agency_close_key, features: draft?.agency_features },
        draft?.client_id ?? null
    );
    return enabled ? { url: null, enabled: true } : null;
}

function serializeReviewDraft(draft) {
    const website = resolveLeadWebsite(draft.company_domain, draft.lead_email);
    return {
        id: draft.id,
        leadEmail: draft.lead_email,
        campaignName: draft.campaign_name,
        previousLeadMessage: draft.previous_lead_message,
        renderedText: applyReplyLinkPlaceholders(draft.rendered_text, {
            auditUrl: draftAuditUrl(draft)
        }),
        expiresAt: draft.review_token_expires_at,
        status: draft.status,
        researchStep: draft.research_step || null,
        websiteDomain: website.domain,
        websiteUrl: website.url,
        researchBrief: serializeResearchBriefForReview(draft.research_brief),
        researchCompletedAt: draft.research_completed_at || null,
        agentTrace: serializeAgentTraceForReview(draft.agent_trace),
        phone: serializeReviewPhone(draft),
        close: serializeReviewClose(draft),
        delivery: draft.delivery || null
    };
}

export async function getInterestedAutoResponderDraftByToken(token) {
    const draft = await loadDraftByReviewToken(token);
    if (draft.status === 'snoozed') {
        const day = new Date(draft.resurface_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        const error = new Error(`This draft is scheduled to come back for review on ${day}.`);
        error.statusCode = 409;
        throw error;
    }
    if (draft.status !== 'pending_review' && draft.status !== 'researching') {
        const error = new Error('Review draft is no longer available.');
        error.statusCode = 409;
        throw error;
    }
    const thread = await fetchThreadMessagesForReview(pool, draft.contact_id, draft.campaign_id, draft.lead_email)
        .catch((error) => {
            console.warn(`[interested-autoresponder] thread load failed for draft=${draft.id}:`, error?.message || error);
            return [];
        });
    return { ...serializeReviewDraft(draft), thread };
}

/**
 * "Add to Close" on the review page — for a lead whose automatic sync failed or
 * that replied before Close was switched on. Same idempotent sync as the reply
 * path, so a second click just returns the existing lead.
 */
export async function addInterestedAutoResponderLeadToCloseByToken({ token }) {
    const draft = await loadDraftByReviewToken(token);
    if (draft.status !== 'pending_review' && draft.status !== 'researching') {
        const error = new Error('Review draft is no longer available.');
        error.statusCode = 409;
        throw error;
    }
    if (!serializeReviewClose(draft)?.enabled) {
        const error = new Error('Close is not enabled for this client.');
        error.statusCode = 400;
        throw error;
    }
    const result = await syncCloseLeadForContact({
        agencyId: draft.agency_id,
        contactId: draft.contact_id,
        clientId: draft.client_id,
        campaignName: draft.campaign_name,
        replyText: draft.previous_lead_message
    });
    if (!result.url) {
        const error = new Error(
            result.status === 'skipped' && result.reason === 'claimed_elsewhere'
                ? 'Close sync already running for this lead — refresh in a moment.'
                : `Could not create the Close lead: ${result.reason || result.status}`
        );
        error.statusCode = 502;
        throw error;
    }
    return { close: { url: result.url, enabled: true }, status: result.status };
}

export async function updateInterestedAutoResponderDraftTextByToken({ token, renderedText }) {
    const normalizedText = String(renderedText || '').trim();
    if (!normalizedText) {
        const error = new Error('Reply text is required.');
        error.statusCode = 400;
        throw error;
    }

    const draft = await loadPendingReviewDraft(token);
    const result = await pool.query(
        `UPDATE interested_autoresponder_drafts
         SET rendered_text = $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, rendered_text, review_token_expires_at`,
        [draft.id, normalizedText]
    );
    return {
        id: result.rows[0].id,
        renderedText: result.rows[0].rendered_text,
        expiresAt: result.rows[0].review_token_expires_at
    };
}

async function persistSentAutoResponderActivity(db, {
    draftId,
    agencyId,
    clientId,
    campaignId,
    contactId,
    instantlyCampaignId,
    instantlyLeadId,
    leadEmail,
    eaccount,
    threadSubject,
    sentReplyId,
    parentReplyToUuid,
    renderedText,
    recipients = null,
    recipientNames = null,
    replyTarget = null,
    sendMode = 'reply'
}) {
    const eventTimestamp = new Date().toISOString();
    const fingerprint = crypto.createHash('sha256').update(`interested-autoresponder-email-sent|${draftId}`).digest('hex');
    const payload = {
        event_type: 'interested_reply_sent',
        source: 'interested_autoresponder',
        subject: threadSubject || null,
        email_subject: threadSubject || null,
        email_text: renderedText || null,
        email_html: plainTextToHtml(renderedText || ''),
        email_id: sentReplyId || null,
        parent_reply_to_uuid: parentReplyToUuid || null,
        interested_autoresponder_draft_id: draftId,
        send_mode: sendMode,
        ...(sendMode === 'forward' && recipients?.to?.length
            ? {
                forward_to: recipients.to,
                // Warm follow-ups go on to these people (followUpSender.resolveFollowUpDelivery).
                forward_recipients: recipients.to.map((email) => ({ email, name: recipientNames?.get(email) || null })),
                forward_origin_uuid: parentReplyToUuid || null
            }
            : {}),
        ...(sendMode !== 'forward' && recipients?.to?.length ? { additional_recipients: recipients.to } : {}),
        // Replying to someone other than the lead: warm follow-ups write to them too.
        ...(sendMode !== 'forward' && replyTarget && replyTarget !== String(leadEmail || '').toLowerCase()
            ? { reply_to: replyTarget, reply_to_name: recipientNames?.get(replyTarget) || null }
            : {}),
        ...(recipients?.cc?.length ? { cc: recipients.cc } : {}),
        ...(recipients?.bcc?.length ? { bcc: recipients.bcc } : {})
    };

    const result = await db.query(
        `INSERT INTO contact_instantly_events (
            agency_id, client_id, contact_id, campaign_id, instantly_campaign_id, instantly_lead_id,
            event_type, reply_category, lead_email, email_account, message_text,
            reply_text_snippet, reply_to_uuid, event_timestamp, fingerprint, source, payload
        )
        VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11,
            $12, $13, $14, $15, $16, $17::jsonb
        )
        ON CONFLICT (source, fingerprint) DO NOTHING
        RETURNING id`,
        [
            agencyId,
            clientId,
            contactId,
            campaignId,
            instantlyCampaignId || null,
            instantlyLeadId || null,
            'interested_reply_sent',
            null,
            leadEmail || null,
            eaccount || null,
            renderedText || null,
            buildReplySnippet(renderedText || ''),
            sentReplyId || parentReplyToUuid || null,
            eventTimestamp,
            fingerprint,
            'interested_autoresponder',
            JSON.stringify(payload)
        ]
    );
    return result.rows[0]?.id || null;
}

/**
 * Booking/CTA URL for a draft, from the campaign's template vars. Used only to
 * repair a draft that carries a foreign audit link; failures resolve to null so
 * a send is never blocked on it.
 */
async function resolveDraftFallbackCtaUrl(draft) {
    try {
        const vars = await resolveTemplateVars(pool, draft.contact_id, draft.campaign_id, {
            clientId: draft.client_id,
            emailAccount: draft.eaccount
        });
        return asTrimmedText(vars?.booking_url) || asTrimmedText(vars?.calendly_url) || null;
    } catch (error) {
        console.warn(
            `[interested-autoresponder] fallback CTA lookup failed draft=${draft?.id}: ${error?.message || error}`
        );
        return null;
    }
}

export async function sendInterestedAutoResponderDraftByToken({ token, recipients = null, mode = null }) {
    const draft = await loadPendingReviewDraft(token);
    if (await isContactDoNotEmail(pool, draft.contact_id)) {
        const error = new Error('This lead is on the do-not-email list (marked won, or a blocked domain), so it can’t be emailed from here.');
        error.statusCode = 409;
        throw error;
    }
    const metadata = await fetchLatestThreadMetadata(pool, draft.contact_id, draft.campaign_id);
    const replyToUuid = asTrimmedText(metadata.reply_to_uuid) || asTrimmedText(draft.reply_to_uuid);
    const eaccount = asTrimmedText(metadata.eaccount) || asTrimmedText(draft.eaccount);
    const threadSubject = asTrimmedText(metadata.thread_subject) || asTrimmedText(draft.thread_subject);

    if (!replyToUuid || !eaccount) {
        const error = new Error('Thread metadata is missing for this draft.');
        error.statusCode = 409;
        throw error;
    }

    // The reviewer's choice wins; with none (older clients), use the AI's.
    const sendMode = (mode || draft.delivery?.mode) === 'forward' ? 'forward' : 'reply';
    // A reply reaches whoever wrote the email we answer: the lead, or a colleague
    // they referred us to who now writes to us directly (draftDelivery.replyTo).
    const replyTarget = String(draft.delivery?.replyTo || draft.lead_email || '').trim().toLowerCase() || null;
    const extraRecipients = sendMode === 'forward'
        ? normalizeForwardRecipients(
            recipients || { to: draft.delivery?.to || [], cc: draft.delivery?.cc || [] },
            { eaccount }
        )
        : normalizeReplyRecipients(recipients || {}, {
            leadEmail: replyTarget,
            eaccount
        });

    const clientInstantlyKey = await resolveClientInstantlyKey(
        draft.agency_id,
        draft.client_id,
        draft.client_instantly_key
    );
    if (!clientInstantlyKey) {
        const error = new Error('Missing Instantly API key for this client. Add it under client settings.');
        error.statusCode = 500;
        throw error;
    }

    // Instantly requires `subject` on /emails/reply. Backfilled / webhook events often omit it.
    let resolvedSubject = threadSubject;
    if (!resolvedSubject) {
        resolvedSubject = await fetchInstantlyEmailSubject(clientInstantlyKey, replyToUuid);
        if (resolvedSubject) {
            await pool.query(
                `UPDATE interested_autoresponder_drafts
                 SET thread_subject = $2, updated_at = NOW()
                 WHERE id = $1
                   AND (thread_subject IS NULL OR BTRIM(thread_subject) = '')`,
                [draft.id, resolvedSubject]
            );
        }
    }
    resolvedSubject = resolveInstantlyReplySubject(resolvedSubject);

    const auditUrl = draftAuditUrl(draft);
    let renderedHtml = applyReplyLinkPlaceholders(
        String(draft.rendered_text || '').trim(),
        { auditUrl }
    );
    if (!auditUrl) {
        // Non-shopping-audit client: never let a vulcan-shopping-audit link out,
        // whatever is sitting in rendered_text. Prefer the campaign's own booking
        // URL from the template vars; unwrap the anchor when there isn't one.
        const fallbackUrl = await resolveDraftFallbackCtaUrl(draft);
        renderedHtml = stripForeignAuditLinks(renderedHtml, { fallbackUrl });
    }
    if (sendMode === 'forward') renderedHtml = unsignAssessmentLinks(renderedHtml);
    const outgoingText = normalizeOutgoingReplyText(renderedHtml);
    const isHtml = /<\/?[a-z][\s\S]*>/i.test(renderedHtml);
    const outgoingHtml = isHtml ? decodeBasicHtmlEntities(renderedHtml) : plainTextToHtml(outgoingText);
    const replyResult = sendMode === 'forward'
        ? await sendInstantlyForward(clientInstantlyKey, buildInstantlyForwardPayload({
            replyToUuid,
            eaccount,
            subject: resolvedSubject,
            html: outgoingHtml,
            text: outgoingText,
            recipients: extraRecipients
        }))
        : await sendInstantlyReplyDirect(clientInstantlyKey, {
            reply_to_uuid: replyToUuid,
            eaccount,
            subject: resolvedSubject,
            body: { html: outgoingHtml },
            ...instantlyReplyRecipientFields(extraRecipients)
        });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const sentEventId = await persistSentAutoResponderActivity(client, {
            draftId: draft.id,
            agencyId: draft.agency_id,
            clientId: draft.client_id,
            campaignId: draft.campaign_id,
            contactId: draft.contact_id,
            instantlyCampaignId: draft.instantly_campaign_id,
            instantlyLeadId: draft.instantly_lead_id,
            leadEmail: draft.lead_email,
            eaccount,
            threadSubject: resolvedSubject,
            sentReplyId: replyResult?.id || replyResult?.email_id || null,
            parentReplyToUuid: replyToUuid,
            renderedText: outgoingText,
            recipients: extraRecipients,
            recipientNames: new Map(
                (draft.delivery?.participants || [])
                    .filter((p) => p?.email && p?.name)
                    .map((p) => [String(p.email).toLowerCase(), p.name])
            ),
            replyTarget,
            sendMode
        });
        // Enroll the thread in warm follow-ups. After a forward they go on to the
        // person we forwarded to, not the lead who handed us off
        // (followUpSender.resolveFollowUpDelivery reads the event written above).
        await persistWarmFollowUpAnchorFromAutoresponder(client, {
            draftId: draft.id,
            agencyId: draft.agency_id,
            clientId: draft.client_id,
            contactId: draft.contact_id,
            campaignId: draft.campaign_id,
            instantlyCampaignId: draft.instantly_campaign_id,
            instantlyLeadId: draft.instantly_lead_id,
            leadEmail: draft.lead_email,
            eaccount,
            autoresponderSentEventId: sentEventId
        });
        await client.query(
            `UPDATE interested_autoresponder_drafts
             SET status = 'sent',
                 sent_event_id = $2,
                 sent_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1`,
            [draft.id, sentEventId]
        );
        await client.query('COMMIT');

        // Best-effort Instantly status update ("Warm Follow Up" label) after the
        // send is committed: never blocks the response; outcome markers/logs are
        // handled inside the service. Only when the email went to the lead: the
        // label sits on the lead, and Instantly automations keyed on it would
        // email them after a handoff to a colleague.
        const sentToLead = sendMode !== 'forward'
            && (!replyTarget || replyTarget === String(draft.lead_email || '').trim().toLowerCase());
        if (sentToLead) applyWarmFollowUpStatusAfterAutoresponderSend({
            draftId: draft.id,
            agencyId: draft.agency_id,
            clientId: draft.client_id,
            contactId: draft.contact_id,
            campaignId: draft.campaign_id,
            instantlyCampaignId: draft.instantly_campaign_id,
            instantlyLeadId: draft.instantly_lead_id,
            leadEmail: draft.lead_email,
            apiKey: clientInstantlyKey,
            statusConfig: resolveWarmFollowUpStatusConfig({
                warm_follow_up_interest_value: draft.client_warm_follow_up_interest_value,
                warm_follow_up_interest_label: draft.client_warm_follow_up_interest_label
            }),
            logger: (message) => console.log(message)
        }).catch((error) => {
            console.error(`[warm-follow-up-label] unexpected error draft=${draft.id}:`, error?.message || error);
        });

        return { sent: true, sentEventId };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

/** What the reviewer can decide when archiving. 'none' leaves the lead's status alone. */
export const ARCHIVE_OUTCOMES = ['bad_fit', 'wrong_person', 'not_interested', 'follow_up', 'none'];
const MAX_SNOOZE_MS = 366 * 24 * 60 * 60 * 1000;

function httpError(statusCode, message) {
    return Object.assign(new Error(message), { statusCode });
}

/** Checks the archive choice. Throws a 400 a person can act on. */
export function parseArchiveRequest({ outcome, resurfaceAt }, now = Date.now()) {
    if (!ARCHIVE_OUTCOMES.includes(outcome)) throw httpError(400, 'Choose what to do with this lead.');
    if (outcome !== 'follow_up') return { outcome, resurfaceAt: null };
    const at = new Date(resurfaceAt || NaN).getTime();
    if (!Number.isFinite(at)) throw httpError(400, 'Pick a follow-up date.');
    if (at <= now) throw httpError(400, 'The follow-up date must be in the future.');
    if (at - now > MAX_SNOOZE_MS) throw httpError(400, 'The follow-up date can be at most a year away.');
    return { outcome, resurfaceAt: new Date(at).toISOString() };
}

/** "Bad Fit" is a custom label, so its number differs per Instantly workspace. */
async function resolveArchiveStatus(outcome, apiKey, listLabels) {
    if (outcome === 'not_interested') return { interestValue: -1, label: 'Not Interested' };
    if (outcome === 'wrong_person') return { interestValue: -2, label: 'Wrong Person' };
    const [interestValue] = badFitStatusesFromLabels(await listLabels(apiKey));
    if (interestValue === undefined) {
        throw httpError(400, 'This Instantly workspace has no "Bad Fit" label. Create it in Instantly, or pick another status.');
    }
    return { interestValue, label: 'Bad Fit' };
}

/**
 * Archive a draft with a decision about the lead: set their Instantly status,
 * bring the draft back on a date, or neither. The status is set first, so a
 * refusal by Instantly leaves the draft in review.
 */
export async function archiveInterestedAutoResponderDraftByToken({ token, outcome, resurfaceAt = null }, {
    setStatus = setLeadInterestStatus,
    listLabels = listInstantlyLeadLabels,
    removeFollowUps = removeContactFromWarmFollowUps
} = {}) {
    const choice = parseArchiveRequest({ outcome, resurfaceAt });
    const draft = await loadPendingReviewDraft(token);

    if (choice.outcome === 'follow_up') {
        const snoozed = await pool.query(
            `UPDATE interested_autoresponder_drafts
             SET status = 'snoozed',
                 resurface_at = $2,
                 review_token_expires_at = NULL,
                 updated_at = NOW()
             WHERE id = $1 AND status = 'pending_review'`,
            [draft.id, choice.resurfaceAt]
        );
        if (!snoozed.rowCount) throw httpError(409, 'Review draft is no longer available.');
        return { id: draft.id, outcome: choice.outcome, resurfaceAt: choice.resurfaceAt };
    }

    if (choice.outcome !== 'none') {
        const apiKey = asTrimmedText(draft.client_instantly_key);
        if (!apiKey) throw httpError(400, 'Client is missing Instantly API key.');
        try {
            const status = await resolveArchiveStatus(choice.outcome, apiKey, listLabels);
            await setStatus({
                apiKey,
                agencyId: draft.agency_id,
                clientId: draft.client_id,
                contactId: draft.contact_id,
                campaignId: draft.campaign_id,
                instantlyCampaignId: draft.instantly_campaign_id,
                instantlyLeadId: draft.instantly_lead_id,
                leadEmail: draft.lead_email,
                ...status
            });
        } catch (error) {
            if (error?.statusCode === 400 && /Bad Fit/.test(error.message)) throw error;
            console.error(`[interested-autoresponder] archive status failed draft=${draft.id}:`, error?.message || error);
            throw httpError(502, 'Could not update the lead in Instantly, so the draft was not archived. Try again, or archive without a status.');
        }
    }

    await cancelDraftAsArchived(draft.id);

    if (choice.outcome !== 'none') {
        // "Bad Fit" does not stop the sequence by itself. Usually their reply already did.
        await removeFollowUps(pool, {
            agencyId: draft.agency_id,
            clientId: draft.client_id,
            contactId: draft.contact_id,
            leadEmail: draft.lead_email,
            removedBy: 'draft_archive',
            reason: choice.outcome
        }).catch((error) => {
            console.error(`[interested-autoresponder] stopping follow-ups failed draft=${draft.id}:`, error?.message || error);
        });
    }
    return { id: draft.id, outcome: choice.outcome, resurfaceAt: null };
}

async function cancelDraftAsArchived(draftId) {
    await pool.query(
        `UPDATE interested_autoresponder_drafts
         SET status = 'cancelled',
             blocked_reason = 'archived',
             review_token = NULL,
             review_token_expires_at = NULL,
             updated_at = NOW()
         WHERE id = $1 AND status <> 'sent'`,
        [draftId]
    );
}

/**
 * Re-run research + popup + reply generation for a pending_review draft, keeping
 * the same review token/URL. Prefer the durable research workflow when enabled;
 * otherwise regenerate inline (popup generate + draft reply).
 */
export async function regenerateInterestedAutoResponderDraftByToken({ token, additionalInstructions = null }) {
    const draft = await loadPendingReviewDraft(token);
    const settings = await fetchAgencyAndClientSettings(draft.agency_id, draft.client_id);
    if (!settings.openaiKey) {
        const error = new Error('No OpenAI API key configured for this agency.');
        error.statusCode = 400;
        throw error;
    }

    const promptConfig = await fetchPromptConfig(pool, draft.client_id, draft.campaign_id);
    if (!promptConfig) {
        const error = new Error('No active auto-responder prompt for this campaign.');
        error.statusCode = 400;
        throw error;
    }

    const extraInstructions = normalizeRegenerateInstructions(additionalInstructions);
    const useResearchPath = Boolean(settings.replyResearchAgent)
        && isInterestedResearchWorkflowConfigured();

    if (useResearchPath) {
        const reset = await pool.query(
            `UPDATE interested_autoresponder_drafts
             SET status = 'researching',
                 research_brief = NULL,
                 research_completed_at = NULL,
                 research_step = 'hydrate',
                 workflow_run_id = NULL,
                 blocked_reason = NULL,
                 updated_at = NOW()
             WHERE id = $1 AND status = 'pending_review'
             RETURNING id`,
            [draft.id]
        );
        if (!reset.rowCount) {
            const error = new Error('Draft is no longer available to regenerate.');
            error.statusCode = 409;
            throw error;
        }

        try {
            const started = await triggerInterestedResearchWorkflow({
                draftId: draft.id,
                agencyId: draft.agency_id,
                skipNtfy: true,
                additionalInstructions: extraInstructions
            });
            await attachWorkflowRunId({
                draftId: draft.id,
                agencyId: draft.agency_id,
                workflowRunId: started?.vercelRunId || started?.runId
            });
            return {
                regenerating: true,
                status: 'researching',
                draftId: draft.id,
                draft: serializeReviewDraft({
                    ...draft,
                    status: 'researching',
                    research_step: 'hydrate'
                })
            };
        } catch (error) {
            console.error(
                `[interested-autoresponder] regenerate workflow trigger failed draft=${draft.id}`
                + ` — falling back to inline: ${error?.message || error}`
            );
            // Fall through to inline regen below (draft is still 'researching').
        }
    }

    const regenerated = await regenerateDraftInline({
        draft,
        settings,
        promptConfig,
        additionalInstructions: extraInstructions
    });
    return {
        regenerating: false,
        regenerated: true,
        status: 'pending_review',
        draftId: draft.id,
        draft: regenerated
    };
}

/** Popup (or Vulcan/story) + reply generation in-process; restores pending_review. */
async function regenerateDraftInline({ draft, settings, promptConfig, additionalInstructions = null }) {
    const signalRow = await resolveContactSignalContext(pool, draft.contact_id);
    const auditDomain = normalizeAuditDomain(signalRow.company_domain)
        || domainFromLeadEmail(draft.lead_email);
    const preview = resolveReplyPreviewBehavior({
        settings,
        campaignName: promptConfig.campaign_name,
        systemPrompt: promptConfig.system_prompt
    });
    const useShoppingAuditReply = preview.useShoppingAuditReply;
    const useActiveFungiStoryUrl = preview.useActiveFungiStoryUrl;

    const [auditPreviewUrl, resolvedTemplateVars] = await Promise.all([
        preview.skipPopupPreview
            ? Promise.resolve(null)
            : generateAuditPreviewUrl(draft.lead_email, {
                domain: auditDomain,
                useVulcanShoppingAudit: useShoppingAuditReply,
                skipPopupPreview: preview.skipPopupPreview,
                ...(useShoppingAuditReply
                    ? {
                        signalEmissionId: signalRow.signal_emission_id || null,
                        signalType: signalRow.signal_type || null,
                        observed: signalRow.observed || null,
                        expected: signalRow.expected || null
                    }
                    : {})
            }),
        resolveTemplateVars(pool, draft.contact_id, draft.campaign_id, {
            clientId: draft.client_id,
            emailAccount: draft.eaccount
        })
    ]);

    const templateVars = useActiveFungiStoryUrl
        ? applyActiveFungiStoryUrlToTemplateVars(resolvedTemplateVars, { domain: auditDomain })
        : withAuditUrlVars(resolvedTemplateVars, auditPreviewUrl);
    const renderedSystemPrompt = renderTemplate(promptConfig.system_prompt, templateVars);
    const generation = await generateDraftReply({
        openaiKey: settings.openaiKey,
        systemPrompt: renderedSystemPrompt,
        campaignName: promptConfig.campaign_name,
        leadEmail: draft.lead_email,
        threadSubject: draft.thread_subject,
        previousLeadMessage: draft.previous_lead_message,
        auditPreviewUrl: useActiveFungiStoryUrl ? null : auditPreviewUrl,
        researchBrief: null,
        systemPromptOwnsCta: preview.systemPromptOwnsCta,
        additionalInstructions,
        essenceStorePreviewTool: preview.canGenerateEssenceStorePreview,
        previewDomain: auditDomain,
        agent: replyAgentOptions(promptConfig, {
            contactId: draft.contact_id,
            campaignId: draft.campaign_id,
            templateVars,
            settings
        }),
        deliveryContext: {
            instantlyKey: settings.instantlyKey,
            replyToUuid: draft.reply_to_uuid,
            eaccount: draft.eaccount
        }
    });

    const reviewTokenExpiresAt = new Date(Date.now() + REVIEW_TOKEN_TTL_MS).toISOString();
    const result = await pool.query(
        `UPDATE interested_autoresponder_drafts
         SET status = 'pending_review',
             review_token_expires_at = $2,
             model = $3,
             rendered_text = $4,
             system_prompt_version = $5,
             research_brief = NULL,
             research_completed_at = NULL,
             agent_trace = $7::jsonb,
             delivery = $8::jsonb,
             blocked_reason = NULL,
             updated_at = NOW()
         WHERE id = $1
           AND status = ANY($6::text[])
         RETURNING *`,
        [
            draft.id,
            reviewTokenExpiresAt,
            generation.model,
            generation.renderedText,
            promptConfig.version,
            ['pending_review', 'researching'],
            generation.agentTrace ? JSON.stringify(generation.agentTrace) : null,
            generation.delivery ? JSON.stringify(generation.delivery) : null
        ]
    );
    if (!result.rowCount) {
        const error = new Error('Draft is no longer available to regenerate.');
        error.statusCode = 409;
        throw error;
    }

    return serializeReviewDraft({
        ...draft,
        ...result.rows[0],
        campaign_name: draft.campaign_name
    });
}
