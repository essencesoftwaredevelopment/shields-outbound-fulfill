export type StandardPipelineStageKey = "domainPrep" | "founders" | "emailDiscovery" | "verification" | "personalization";

/** shopifyCatalog/heroSelection only exist on jobs created before the serper-first refactor. */
export type ShoppingAuditStageKey = "shopifyCatalog" | "heroSelection" | "serperShopping" | "signalWaterfall";

export type PipelineStageKey = StandardPipelineStageKey | ShoppingAuditStageKey;

export type PipelineMode = "standard" | "shopping_audit";

/** Every stage key the UI may persist — standard + shopping audit (incl. legacy). */
export const ALL_PIPELINE_STAGE_KEYS: PipelineStageKey[] = [
    "domainPrep",
    "shopifyCatalog",
    "heroSelection",
    "serperShopping",
    "signalWaterfall",
    "founders",
    "emailDiscovery",
    "verification",
    "personalization",
];

export function isShoppingAuditPipelineJob(
    job?: Pick<PipelineJob, "pipelineMode" | "stages"> | null
): boolean {
    if (job?.pipelineMode === "shopping_audit") return true;
    if (job?.pipelineMode === "standard") return false;
    // Legacy rows without pipelineMode: serperShopping is the audit marker;
    // shopifyCatalog covers pre-serper-first jobs. Ignore empty pending shells.
    const auditStage = job?.stages?.serperShopping ?? job?.stages?.shopifyCatalog;
    if (!auditStage) return false;
    if (auditStage.status && auditStage.status !== "pending") return true;
    if (auditStage.startedAt) return true;
    if (auditStage.summary && Object.keys(auditStage.summary).length > 0) return true;
    return false;
}

/** True only when a pre-serper-first job actually ran catalog/hero (not empty UI shells). */
export function isLegacyShoppingAuditJob(
    job?: Pick<PipelineJob, "stages"> | null
): boolean {
    const catalog = job?.stages?.shopifyCatalog;
    if (!catalog) return false;
    if (catalog.status && catalog.status !== "pending") return true;
    if (catalog.startedAt) return true;
    if (catalog.summary && Object.keys(catalog.summary).length > 0) return true;
    const hero = job?.stages?.heroSelection;
    if (!hero) return false;
    if (hero.status && hero.status !== "pending") return true;
    if (hero.startedAt) return true;
    if (hero.summary && Object.keys(hero.summary).length > 0) return true;
    return false;
}

export type PipelineStageStatus = "pending" | "running" | "completed" | "error";

export type PipelineStageProgress = {
    stage?: PipelineStageKey;
    processed?: number;
    total?: number;
    found?: number;
    notFound?: number;
    stats?: Record<string, number>;
    [key: string]: unknown;
};

export interface PipelineStageState {
    status: PipelineStageStatus;
    startedAt: string | null;
    completedAt: string | null;
    summary: Record<string, unknown> | null;
    error: string | null;
    progress?: PipelineStageProgress | null;
}

export interface PipelineJob {
    id: string;
    status: "queued" | "running" | "failed" | "completed";
    error: string | null;
    errorStage?: PipelineStageKey | null;
    fileName: string;
    createdAt: string;
    completedAt: string | null;
    stages: Record<PipelineStageKey, PipelineStageState>;
    dedupeStats?: {
        total?: number;
        unique?: number;
        skipped?: number;
        new?: number;
        duplicatesRemoved?: number;
        duplicateRows?: number;
        dnsChecked?: number;
        dnsLive?: number;
        dnsDead?: number;
        dnsUnknown?: number;
        processable?: number;
        domainCheckSkipped?: boolean;
    } | null;
    skipDomainCheck?: boolean;
    skipFounderFinder?: boolean;
    skipEmailFinder?: boolean;
    skipVerification?: boolean;
    personalizeFirstLine?: boolean;
    /** Upload column mapping; a mapped founder/email/emailStatus column means that
     *  skipped stage imports from the CSV instead of not running at all. */
    columnMapping?: JobColumnMapping | null;
    cost?: number;
    clientId?: string;
    pipelineMode?: PipelineMode;
    // Secondary metadata - not part of primary lifecycle
    uploaded?: boolean;
    uploadedAt?: string | null;
    discarded?: boolean;
    paused?: boolean;
    /** job_queue.status — `paused` means the worker child has finished shutting down. */
    queueStatus?: string | null;
    /** True while a child process is still running this job. */
    workerActive?: boolean;
    /** From GET /api/jobs: only the most recent job is `full`; the rest are list
     *  overviews (stage status/error only) until opened via GET /api/jobs/:id. */
    detail?: "full" | "overview";
    /** Mid-run add to Instantly (jobs.options.autoInstantly + autoInstantlyStats); null when off. */
    autoInstantly?: AutoInstantlyJobState | null;
    /** Meta ad count (jobs.options.metaAds + metaAdsStats); null when off. */
    metaAds?: MetaAdsJobState | null;
    /** Store qualification (jobs.options.storeQualify + storeQualifyStats); null when off. */
    storeQualify?: StoreQualifyJobState | null;
    activityMessage?: string | null;
    activityUpdatedAt?: string | null;
    timingTotals?: Record<string, { count: number; totalMs: number; totalRows: number; maxMs: number }>;
    timingLog?: Array<{
        at: string;
        label: string;
        category: string;
        ms: number;
        rows?: number;
        stage?: string;
        meta?: Record<string, unknown>;
    }>;
}

const STANDARD_STAGE_ORDER: PipelineStageKey[] = [
    "domainPrep",
    "founders",
    "emailDiscovery",
    "verification",
    "personalization",
];
const SHOPPING_AUDIT_STAGE_ORDER: PipelineStageKey[] = [
    "domainPrep",
    "serperShopping",
    "signalWaterfall",
    "founders",
    "emailDiscovery",
    "verification",
    "personalization",
];
const LEGACY_SHOPPING_AUDIT_STAGE_ORDER: PipelineStageKey[] = [
    "domainPrep",
    "shopifyCatalog",
    "heroSelection",
    "serperShopping",
    "signalWaterfall",
    "founders",
    "emailDiscovery",
    "verification",
    "personalization",
];

export interface JobColumnMapping {
    domain?: string;
    founder?: string;
    email?: string;
    emailStatus?: string;
}

function stageOrderForJob(job?: Pick<PipelineJob, "pipelineMode" | "stages"> | null): PipelineStageKey[] {
    return isShoppingAuditPipelineJob(job)
        ? isLegacyShoppingAuditJob(job)
            ? LEGACY_SHOPPING_AUDIT_STAGE_ORDER
            : SHOPPING_AUDIT_STAGE_ORDER
        : STANDARD_STAGE_ORDER;
}

/**
 * Stage cards to render for a job: the whole pipeline in order, so the overview
 * (domains → founders → emails → verification → personalization) reads the same
 * on every job and a skipped / CSV-imported stage shows as such instead of
 * vanishing. Shopping-audit jobs keep their audit cards and only show
 * personalization when it is enabled — the signal hooks are that pipeline's
 * personalization, so a permanently "Skipped" card there would just be noise.
 * Progress / ETA / cost math uses resolveVisibleStageKeys (active stages only).
 */
export function resolveDisplayStageKeys(
    job?: Pick<PipelineJob, "pipelineMode" | "stages" | "personalizeFirstLine"> | null
): PipelineStageKey[] {
    const order = stageOrderForJob(job);
    if (isShoppingAuditPipelineJob(job) && job?.personalizeFirstLine !== true) {
        return order.filter((key) => key !== "personalization");
    }
    return order;
}

/**
 * Stages that actually run for a job — only selected / applicable enrichment
 * steps. Drives progress percent, ETAs and cost sums (not the card grid).
 */
export function resolveVisibleStageKeys(
    job?: Pick<
        PipelineJob,
        | "pipelineMode"
        | "stages"
        | "skipFounderFinder"
        | "skipEmailFinder"
        | "skipVerification"
        | "personalizeFirstLine"
    > | null
): PipelineStageKey[] {
    const order = stageOrderForJob(job);

    return order.filter((key) => {
        switch (key) {
            case "founders":
                return job?.skipFounderFinder !== true;
            case "emailDiscovery":
                return job?.skipEmailFinder !== true;
            case "verification":
                return job?.skipVerification !== true;
            case "personalization":
                return job?.personalizeFirstLine === true;
            default:
                return true;
        }
    });
}

export type PipelineServerEvent =
    | { type: "state"; state: PipelineJob }
    | { type: "error"; error: string };

export interface CreateJobResponse {
    jobId: string;
    job: PipelineJob;
}

/** What the run modal sends as `metaAds`. */
export type MetaAdsConfig = {
    enabled: true;
    /** Skip founder lookup for domains with fewer active ads; null = no gate. */
    minActiveAds: number | null;
    /** Count ads only: no lead stage runs and no lead's data changes. */
    only: boolean;
};

/** Pipeline card: Meta ad count config + running tally. */
export type MetaAdsJobState = {
    minActiveAds: number | null;
    only: boolean;
    counted: number;
    reused: number;
    withAds: number;
    errors: number;
    gated: number;
    credits: number;
    lastError: string | null;
};

/** Pipeline card: store qualification running tally. */
export type StoreQualifyJobState = {
    /** Stores fetched and judged this run. */
    checked: number;
    /** Stores whose earlier verdict was reused. */
    reused: number;
    qualified: number;
    notQualified: number;
    /** Stores that could not be read or judged; these are never skipped. */
    errors: number;
    /** Stores skipped before founder lookup. */
    gated: number;
    fromProducts: number;
    fromHomepage: number;
    fromContextDev: number;
    /** 429 answers from stores that were waited out and retried. */
    rateLimited: number;
    credits: number;
    lastError: string | null;
};

export type AutoInstantlyJobState = {
    campaignName: string | null;
    added: number;
    failed: number;
    lastError: string | null;
};
