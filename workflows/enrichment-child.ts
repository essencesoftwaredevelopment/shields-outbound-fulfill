/**
 * Vercel Workflow — one batch of domains.
 * Shopping audit runs as separate steps so each stays under maxDuration.
 *
 * `enrichmentChildRun` is the entry the parent spawns via `start()`: each batch
 * becomes an independent run with its own event log, and completion is reported
 * back through the parent's completion hook instead of a thrown error.
 */
import { sleep } from 'workflow';
import { resumeHook } from 'workflow/api';
import type { ChildBatchInput, ShoppingAuditBatchState } from '@/lib/enrichment/types';
import {
  buildChildFailurePayload,
  type ChildCompletionPayload,
} from '@/lib/enrichment/childCompletion';

type EnrichmentModule = typeof import('../server/src/enrichment/index.js');

async function loadEnrichment(): Promise<EnrichmentModule> {
  return import('../server/src/enrichment/index.js');
}

export type ChildRunInput = ChildBatchInput & {
  /** Shared parent completion-hook token — many children, one hook. */
  completionToken: string;
};

/**
 * True child run: never throws pipeline errors to the platform. Success and
 * failure alike are delivered to the parent as a completion-hook payload, so a
 * failed batch can never take down in-flight siblings or the parent run.
 */
export async function enrichmentChildRun(input: ChildRunInput) {
  'use workflow';

  // Strip the token so step arguments stay identical to the pre-hook shape.
  const { completionToken, ...batchInput } = input;

  let payload: ChildCompletionPayload;
  try {
    const result = await enrichmentChildWorkflow(batchInput);
    payload = {
      batchIndex: input.batchIndex,
      status: 'ok',
      summary: {
        domainCount: result.domainCount,
        auditSignals: result.auditSignals,
      },
    };
  } catch (err) {
    // 'inactive' (job paused/cancelled) vs 'failed' — the parent never inspects
    // errors (B2), so the classification must happen here.
    payload = buildChildFailurePayload(input.batchIndex, err);
  }

  await reportCompletionStep(completionToken, payload);
  return payload;
}

async function reportCompletionStep(
  completionToken: string,
  payload: ChildCompletionPayload
) {
  'use step';

  await resumeHook(completionToken, payload);
}

// The parent is suspended on this hook — delivery must survive transient DB or
// queue blips. If it still fails (parent run gone, hook disposed), throwing is
// correct: the batch outcome is durable in the DB, nobody is listening for the
// payload, and a failed child run is the honest breadcrumb for the Workflow UI.
// The job itself is recovered by the stall reaper, as with any lost run.
reportCompletionStep.maxRetries = 5;

export async function enrichmentChildWorkflow(input: ChildBatchInput) {
  'use workflow';

  try {
    let auditSummary: Awaited<
      ReturnType<EnrichmentModule['finalizeShoppingAuditStageBatch']>
    > | null = null;

    // Resume batches (C1) carry domains whose full-pipeline pass already ran —
    // only the queue stages (emails → verify → personalize) still have work.
    if (input.pipelineMode === 'shopping_audit' && !input.resumeStagesOnly) {
      // Serper-first: bare-domain query + on-demand catalog reverse match,
      // then the waterfall. Only matched domains move forward to enrichment.
      let auditState = await serperShoppingStep(input, null);
      auditState = await signalWaterfallStep(input, auditState);
      auditSummary = await finalizeShoppingAuditStep(input, auditState);
    }

    // Meta ad count (resume batches already had theirs). 'only' replaces
    // every lead stage; 'gate' must finish before founders so the gate can
    // skip low-ad domains; 'parallel' overlaps the lead stages and adds no time.
    const metaAdsMode = input.resumeStagesOnly && input.metaAdsMode !== 'only'
      ? 'off'
      : (input.metaAdsMode ?? 'off');
    if (metaAdsMode === 'only') {
      if (!input.resumeStagesOnly) await metaAdsStep(input);
      return {
        batchIndex: input.batchIndex,
        domainCount: input.batchDomains.length,
        auditSignals: auditSummary?.stats?.signals ?? 0,
      };
    }
    // Store qualification runs first: stores it skips cost nothing further,
    // not even a Meta ad count. Resume batches already had theirs.
    if (input.storeQualify && !input.resumeStagesOnly) {
      await qualifyStep(input);
    }
    if (metaAdsMode === 'gate') {
      await metaAdsStep(input);
    }
    const metaAdsRun: Promise<unknown> | null = metaAdsMode === 'parallel'
      ? (async () => {
          try {
            await metaAdsStep(input);
            return null;
          } catch (err) {
            return err ?? new Error('Meta ad count failed');
          }
        })()
      : null;

    let deferredVerifyError: unknown = null;
    try {
      if (!input.resumeStagesOnly) {
        await foundersStep(input);
      }
      await emailsStep(input);
      await enrowFallback(input, 'find');
      // A TryKitt throttle/timeout on a few emails used to end the batch here,
      // skipping the Enrow re-check and personalization for the ~98 emails that
      // DID verify (job 1790116521925-r8pj7j: 28 of 95 batches). Finish the
      // batch first, then surface the failure so the job still ends resumable.
      try {
        await verificationStep(input);
      } catch (err) {
        if (!isTryKittThrottledError(err)) throw err;
        deferredVerifyError = err;
      }
      await enrowFallback(input, 'verify');
      await personalizationStep(input);
      await instantlyAutoAddStep(input);
    } finally {
      // Never leave the parallel count running past the batch: let it settle
      // even when a lead stage failed, then surface its own failure.
      if (metaAdsRun) {
        const metaAdsError = await metaAdsRun;
        if (metaAdsError && !deferredVerifyError) deferredVerifyError = metaAdsError;
      }
    }
    if (deferredVerifyError) throw deferredVerifyError;

    return {
      batchIndex: input.batchIndex,
      domainCount: input.batchDomains.length,
      auditSignals: auditSummary?.stats?.signals ?? 0,
    };
  } catch (err) {
    // Never swallow: re-throw so enrichmentChildRun classifies the failure into
    // the completion payload. Log the batch index for diagnostics.
    console.error(
      `[enrichment-child] batch ${input.batchIndex} failed:`,
      err instanceof Error ? err.message : String(err)
    );
    throw err;
  }
}

/**
 * Error codes may not survive the step boundary (it arrives as a FatalError
 * wrapping the step's message), so match createTryKittThrottledError's text.
 */
function isTryKittThrottledError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /TryKitt throttled or timed out/i.test(message);
}

async function serperShoppingStep(
  input: ChildBatchInput,
  state: ShoppingAuditBatchState | null
) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runShoppingAuditStageBatch(
    ctx,
    input.batchDomains,
    'serperShopping',
    state,
    { batchIndex: input.batchIndex }
  );
}

async function signalWaterfallStep(
  input: ChildBatchInput,
  state: ShoppingAuditBatchState | null
) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runShoppingAuditStageBatch(
    ctx,
    input.batchDomains,
    'signalWaterfall',
    state,
    { batchIndex: input.batchIndex }
  );
}

async function finalizeShoppingAuditStep(
  input: ChildBatchInput,
  state: ShoppingAuditBatchState | null
) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.finalizeShoppingAuditStageBatch(ctx, state ?? {});
}

async function foundersStep(input: ChildBatchInput) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runFoundersBatch(ctx, input.batchDomains, {
    batchIndex: input.batchIndex,
  });
}

/** Count active Meta ads for the batch; applies the gate / finishes ads-only domains. */
async function metaAdsStep(input: ChildBatchInput) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runMetaAdsBatch(ctx, input.batchDomains, {
    batchIndex: input.batchIndex,
  });
}

/** Judge the batch's stores; ones that are not direct-to-consumer stores are skipped. */
async function qualifyStep(input: ChildBatchInput) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runQualifyBatch(ctx, input.batchDomains, {
    batchIndex: input.batchIndex,
  });
}

async function emailsStep(input: ChildBatchInput) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runEmailsBatch(ctx, input.batchDomains, {
    batchIndex: input.batchIndex,
  });
}

async function verificationStep(input: ChildBatchInput) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runVerificationBatch(ctx, input.batchDomains, {
    batchIndex: input.batchIndex,
  });
}

async function personalizationStep(input: ChildBatchInput) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runPersonalizationBatch(ctx, input.batchDomains, {
    batchIndex: input.batchIndex,
  });
}

/** Push this batch's qualifying leads to Instantly (no-op unless set on the job). */
async function instantlyAutoAddStep(input: ChildBatchInput) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.runInstantlyAutoAddBatch(ctx, input.batchDomains);
}

/**
 * Enrow fallback behind TryKitt (no-op unless the agency enabled it). Enrow is
 * async: submit one bulk request for the batch, then poll with durable sleeps
 * so the wait costs no function time. After ENROW_MAX_POLLS (~10 min) the batch
 * moves on — the request stays in flight in enrow_requests and a resume
 * collects it. First check is early: in prod a 21-email verify batch finished
 * inside 30s and a 100-name find batch inside 60s, so a flat 30s interval
 * mostly waited on work that was already done.
 */
const ENROW_FIRST_POLL = '10s';
const ENROW_POLL_INTERVAL = '15s';
const ENROW_MAX_POLLS = 40;

async function enrowFallback(input: ChildBatchInput, kind: 'find' | 'verify') {
  const submitted = await enrowSubmitStep(input, kind);
  if (!submitted) return;
  for (let poll = 0; poll < ENROW_MAX_POLLS; poll += 1) {
    await sleep(poll === 0 ? ENROW_FIRST_POLL : ENROW_POLL_INTERVAL);
    const result = await enrowCollectStep(input, kind, submitted.requestId);
    if (result.done) return;
  }
}

async function enrowSubmitStep(input: ChildBatchInput, kind: 'find' | 'verify') {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  if (!enrichment.isEnrowEnabled(ctx, kind)) return null;
  await enrichment.assertJobActive(input.jobId, input.agencyId);
  return enrichment.submitEnrowBatch(ctx, kind, input.batchDomains, {
    batchKey: input.batchIndex,
  });
}

async function enrowCollectStep(
  input: ChildBatchInput,
  kind: 'find' | 'verify',
  requestId: string
) {
  'use step';

  const enrichment = await loadEnrichment();
  const ctx = await enrichment.hydrateJobContext(input.jobId, input.agencyId);
  const result = await enrichment.collectEnrowBatch(ctx, kind, requestId);
  // Results are written before the pause check, so a pause mid-wait never
  // drops a finished Enrow batch.
  if (!result.done) await enrichment.assertJobActive(input.jobId, input.agencyId);
  return result;
}

// Shopping-audit steps are per-domain idempotent since Phase 2: serper skips
// domains with existing ad_observations (and hits the per-job response cache
// for anything fetched before a crash), the waterfall skips domains with
// existing signal_emissions, and finalize derives skips from merged state with
// idempotent UPDATEs — a retry re-charges nothing, so one retry is safe.
serperShoppingStep.maxRetries = 1;
signalWaterfallStep.maxRetries = 1;
finalizeShoppingAuditStep.maxRetries = 1;
// Standard stages re-query the DB queue each run, so a retry only processes still-pending
// rows (already-done items drop out) — safe to retry through transient provider failures.
foundersStep.maxRetries = 2;
// Domains this job already counted drop out (job_domains.meta_ads_status), so
// a retry only scrapes what's left.
metaAdsStep.maxRetries = 2;
// Same for qualification (job_domains.qualify_status).
qualifyStep.maxRetries = 2;
emailsStep.maxRetries = 2;
verificationStep.maxRetries = 2;
personalizationStep.maxRetries = 2;
// Submit reuses the in-flight enrow_requests row, so a retry never double-pays;
// collect is a free GET plus idempotent UPDATEs.
enrowSubmitStep.maxRetries = 2;
enrowCollectStep.maxRetries = 2;
// Leads already in the campaign are excluded from the candidate query, so a
// retry only sends what the failed attempt didn't record.
instantlyAutoAddStep.maxRetries = 2;
