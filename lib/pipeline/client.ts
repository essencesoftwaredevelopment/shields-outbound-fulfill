import { CreateJobResponse, MetaAdsConfig, PipelineMode } from "./types";
import type { OnlyStage } from "./onlyStage";

const DEFAULT_PIPELINE_URL = "http://localhost:4000";
const pipelineBaseUrl = (process.env.NEXT_PUBLIC_PIPELINE_URL || DEFAULT_PIPELINE_URL).replace(/\/$/, "");

async function readJsonSafely(response: Response) {
    try {
        return await response.json();
    } catch (error) {
        return null;
    }
}

async function fetchWithRetry(url: string, options: RequestInit, retries = 2): Promise<Response> {
    const startTime = Date.now();
    console.log(`🌐 [API] Starting request to ${url}`);
    
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const response = await fetch(url, options);
            const duration = Date.now() - startTime;
            console.log(`✅ [API] Success ${url} (${duration}ms, status: ${response.status})`);
            return response;
        } catch (error: any) {
            const duration = Date.now() - startTime;
            console.error(`❌ [API] Attempt ${attempt + 1}/${retries + 1} failed for ${url} (${duration}ms):`, {
                name: error.name,
                message: error.message,
                code: error.code
            });
            
            // Retry on connection errors
            if (attempt < retries && (error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT' || error.name === 'TypeError')) {
                const backoff = 1000 * (attempt + 1);
                console.warn(`🔄 [API] Retrying in ${backoff}ms...`);
                await new Promise(resolve => setTimeout(resolve, backoff));
                continue;
            }
            
            // Better error messages for common network errors
            if (error.code === 'ECONNRESET') {
                console.error('🔥 ECONNRESET ERROR in pipeline client!');
                throw new Error('Connection was reset. Please try again.');
            }
            if (error.code === 'ECONNREFUSED') {
                throw new Error('Cannot connect to server. Is it running?');
            }
            
            console.error(`💥 [API] All attempts failed for ${url}`);
            throw error;
        }
    }
    throw new Error('Max retries exceeded');
}

/** Mid-run Instantly auto-add, run per batch after personalization. */
export interface AutoInstantlyConfig {
    campaignId: string;
    campaignName?: string;
    /** Standard Instantly fields (email, firstName, …) → unified row column. */
    columnMapping: Record<string, { column: string; isCustom: false }>;
    customVariables: Array<{ name: string; column: string }>;
    skipOptions: {
        skip_if_in_workspace: boolean;
        skip_if_in_campaign: boolean;
        skip_if_in_list: boolean;
    };
    includeValid: boolean;
    includeRisky: boolean;
    requireFirstLine: boolean;
}

export interface CreatePipelineJobOptions {
    file: File;
    idToken: string;
    clientId?: string;
    nicheId?: string;
    nicheLabel?: string;
    pipelineMode?: PipelineMode;
    dedupeStrategy?: 'skip' | 'include';
    campaignId?: string;
    autoInstantly?: AutoInstantlyConfig;
    metaAds?: MetaAdsConfig;
    /** Judge each store before founder lookup and skip non-consumer stores. */
    storeQualify?: boolean;
    /** Run this step and nothing else (lib/pipeline/onlyStage.ts). */
    onlyStage?: OnlyStage;
    findFounder?: boolean;
    skipFounderFinder?: boolean;
    findEmail?: boolean;
    skipEmailFinder?: boolean;
    verifyEmail?: boolean;
    skipVerification?: boolean;
    skipDomainCheck?: boolean;
    personalizeFirstLine?: boolean;
    productPromptVersion?: 'old' | 'new_gpt5mini';
    productPromptProducts?: number;
    domainColumn?: string;
    founderColumn?: string;
    emailColumn?: string;
    /** CSV column holding a verification status; imported when verification is skipped. */
    emailStatusColumn?: string;
    signal?: AbortSignal;
}

export interface LeadFilterSnapshot {
    search?: string;
    instantlyCampaignId?: string;
    listId?: string;
    filters?: { clauses: Array<{ id?: string; field: string; op: string; value: string; joinOp?: 'AND' | 'OR' }> };
    rowLimit?: number;
}

export interface CreateFilteredPipelineJobOptions {
    idToken: string;
    clientId: string;
    leadFilter: LeadFilterSnapshot;
    nicheId?: string;
    nicheLabel?: string;
    pipelineMode?: PipelineMode;
    campaignId?: string;
    autoInstantly?: AutoInstantlyConfig;
    metaAds?: MetaAdsConfig;
    /** Judge each store before founder lookup and skip non-consumer stores. */
    storeQualify?: boolean;
    /** Run this step and nothing else (lib/pipeline/onlyStage.ts). */
    onlyStage?: OnlyStage;
    findFounder?: boolean;
    skipFounderFinder?: boolean;
    findEmail?: boolean;
    skipEmailFinder?: boolean;
    verifyEmail?: boolean;
    skipVerification?: boolean;
    skipDomainCheck?: boolean;
    personalizeFirstLine?: boolean;
    productPromptVersion?: 'old' | 'new_gpt5mini';
    productPromptProducts?: number;
    signal?: AbortSignal;
}

/**
 * Start an enrichment job seeded from the current all-leads filter instead of
 * a CSV upload. The server snapshots the matching leads into the job's domain
 * queue at creation time and always runs in reprocess/merge mode.
 */
export async function createFilteredPipelineJob({
    idToken,
    clientId,
    leadFilter,
    nicheId,
    nicheLabel,
    pipelineMode,
    campaignId,
    autoInstantly,
    metaAds,
    storeQualify,
    onlyStage,
    findFounder,
    skipFounderFinder,
    findEmail,
    skipEmailFinder,
    verifyEmail,
    skipVerification,
    skipDomainCheck,
    personalizeFirstLine,
    productPromptVersion,
    productPromptProducts,
    signal,
}: CreateFilteredPipelineJobOptions) {
    const payload: Record<string, unknown> = {
        clientId,
        leadFilter,
    };
    if (nicheId) payload.nicheId = nicheId;
    if (nicheLabel) payload.nicheLabel = nicheLabel;
    if (pipelineMode) payload.pipelineMode = pipelineMode;
    if (campaignId) payload.campaignId = campaignId;
    if (autoInstantly) payload.autoInstantly = autoInstantly;
    if (metaAds) payload.metaAds = metaAds;
    if (storeQualify) payload.storeQualify = { enabled: true };
    if (onlyStage) payload.onlyStage = onlyStage;
    if (typeof findFounder === 'boolean') payload.findFounder = String(findFounder);
    if (typeof skipFounderFinder === 'boolean') payload.skipFounderFinder = String(skipFounderFinder);
    if (typeof findEmail === 'boolean') payload.findEmail = String(findEmail);
    if (typeof skipEmailFinder === 'boolean') payload.skipEmailFinder = String(skipEmailFinder);
    if (typeof verifyEmail === 'boolean') payload.verifyEmail = String(verifyEmail);
    if (typeof skipVerification === 'boolean') payload.skipVerification = String(skipVerification);
    if (typeof skipDomainCheck === 'boolean') payload.skipDomainCheck = String(skipDomainCheck);
    if (typeof personalizeFirstLine === 'boolean') payload.personalizeFirstLine = String(personalizeFirstLine);
    if (productPromptVersion) payload.productPromptVersion = productPromptVersion;
    if (typeof productPromptProducts === 'number' && Number.isFinite(productPromptProducts)) {
        payload.productPromptProducts = String(productPromptProducts);
    }

    const response = await fetchWithRetry(`${pipelineBaseUrl}/api/jobs`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(payload),
        signal,
    });

    if (!response.ok) {
        const errorPayload = await readJsonSafely(response);
        const message = (errorPayload?.error as string | undefined) || response.statusText || "Failed to start enrichment.";
        throw new Error(message);
    }

    return (await response.json()) as CreateJobResponse;
}

export function getPipelineBaseUrl() {
    return pipelineBaseUrl;
}

export function getJobResultUrl(jobId: string, scope: 'all' | 'valid' = 'all') {
    const query = scope === 'valid' ? '?scope=valid' : '';
    return `${pipelineBaseUrl}/api/jobs/${jobId}/result${query}`;
}

export async function createPipelineJob({
    file,
    idToken,
    clientId,
    nicheId,
    nicheLabel,
    campaignId,
    autoInstantly,
    metaAds,
    storeQualify,
    onlyStage,
    findFounder,
    skipFounderFinder,
    findEmail,
    skipEmailFinder,
    verifyEmail,
    skipVerification,
    skipDomainCheck,
    personalizeFirstLine,
    productPromptVersion,
    productPromptProducts,
    domainColumn,
    founderColumn,
    emailColumn,
    emailStatusColumn,
    dedupeStrategy,
    pipelineMode,
    signal,
}: CreatePipelineJobOptions) {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("idToken", idToken);
    if (clientId) {
        formData.append("clientId", clientId);
    }
    if (nicheId) {
        formData.append("nicheId", nicheId);
    }
    if (nicheLabel) {
        formData.append("nicheLabel", nicheLabel);
    }
    if (campaignId) {
        formData.append("campaignId", campaignId);
    }
    if (autoInstantly) {
        formData.append("autoInstantly", JSON.stringify(autoInstantly));
    }
    if (metaAds) {
        formData.append("metaAds", JSON.stringify(metaAds));
    }
    if (storeQualify) {
        formData.append("storeQualify", JSON.stringify({ enabled: true }));
    }
    if (onlyStage) {
        formData.append("onlyStage", onlyStage);
    }
    // Processing options
    if (typeof findFounder === 'boolean') {
        formData.append("findFounder", String(findFounder));
    }
    if (typeof skipFounderFinder === 'boolean') {
        formData.append("skipFounderFinder", String(skipFounderFinder));
    }
    if (typeof findEmail === 'boolean') {
        formData.append("findEmail", String(findEmail));
    }
    if (typeof skipEmailFinder === 'boolean') {
        formData.append("skipEmailFinder", String(skipEmailFinder));
    }
    if (typeof verifyEmail === 'boolean') {
        formData.append("verifyEmail", String(verifyEmail));
    }
    if (typeof skipVerification === 'boolean') {
        formData.append("skipVerification", String(skipVerification));
    }
    if (typeof skipDomainCheck === 'boolean') {
        formData.append("skipDomainCheck", String(skipDomainCheck));
    }
    if (typeof personalizeFirstLine === 'boolean') {
        formData.append("personalizeFirstLine", String(personalizeFirstLine));
    }
    if (productPromptVersion) {
        formData.append("productPromptVersion", productPromptVersion);
    }
    if (typeof productPromptProducts === 'number' && Number.isFinite(productPromptProducts)) {
        formData.append("productPromptProducts", String(productPromptProducts));
    }
    if (domainColumn) {
        formData.append("domainColumn", domainColumn);
    }
    if (founderColumn) {
        formData.append("founderColumn", founderColumn);
    }
    if (emailColumn) {
        formData.append("emailColumn", emailColumn);
    }
    if (emailStatusColumn) {
        formData.append("emailStatusColumn", emailStatusColumn);
    }
    if (typeof dedupeStrategy === 'string') {
        formData.append("dedupeStrategy", dedupeStrategy);
    }
    if (pipelineMode) {
        formData.append("pipelineMode", pipelineMode);
    }

    const response = await fetchWithRetry(`${pipelineBaseUrl}/api/jobs`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${idToken}`,
        },
        body: formData,
        signal,
    });

    if (!response.ok) {
        const errorPayload = await readJsonSafely(response);
        const message = (errorPayload?.error as string | undefined) || response.statusText || "Failed to start pipeline.";
        throw new Error(message);
    }

    return (await response.json()) as CreateJobResponse;
}

export async function createClient({ idToken, name, industry, instantly_key }: { idToken: string; name: string; industry: 'ecom' | 'saas' | 'agency' | 'local'; instantly_key: string; }) {
    const response = await fetchWithRetry(`${pipelineBaseUrl}/api/clients`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ name, industry, instantly_key }),
    });
    const payload = await readJsonSafely(response);
    if (!response.ok) {
        const message = (payload?.error as string | undefined) || response.statusText || "Failed to create client.";
        throw new Error(message);
    }
    return payload as { id: string };
}
