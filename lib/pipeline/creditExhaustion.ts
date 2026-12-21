/** Detect credit-exhaustion pauses (TryKitt, OpenAI) so the UI can keep a resumable notice. */

export const TRYKITT_CREDITS_URL = "https://trykitt.ai";
export const OPENAI_CREDITS_URL = "https://platform.openai.com/settings/organization/billing/";

const CREDIT_EXHAUSTION_PATTERN =
  /out of credits|add credits to trykitt|credit.?exhaust/i;

export function isCreditExhaustionText(value: unknown): boolean {
  return typeof value === "string" && CREDIT_EXHAUSTION_PATTERN.test(value);
}

export type CreditExhaustionJobLike = {
  paused?: boolean;
  status?: string;
  error?: string | null;
  activityMessage?: string | null;
  stages?: Record<string, { error?: string | null } | undefined> | null;
};

export type CreditProvider = { name: string; url: string; work: string };

/** Which account ran out, and what is left to finish once it is topped up. */
export function creditProviderFromText(value: unknown): CreditProvider {
  if (typeof value === "string" && /openai/i.test(value)) {
    return {
      name: "OpenAI",
      url: OPENAI_CREDITS_URL,
      work: /founder/i.test(value) ? "the founder lookup" : "first lines",
    };
  }
  return { name: "TryKitt", url: TRYKITT_CREDITS_URL, work: "email discovery" };
}

/** The job's out-of-credits message, wherever it was stored. */
export function creditExhaustionMessage(job: CreditExhaustionJobLike | null | undefined): string | null {
  if (!job) return null;
  const candidates = [job.error, job.activityMessage, ...Object.values(job.stages ?? {}).map((stage) => stage?.error)];
  return candidates.find((text): text is string => isCreditExhaustionText(text)) ?? null;
}

/** True when a job row carries an out-of-credits message. */
export function isCreditExhaustedJob(job: CreditExhaustionJobLike | null | undefined): boolean {
  return creditExhaustionMessage(job) !== null;
}

/**
 * Show the persistent notice while the job is still recoverable (paused),
 * not after cancel/complete.
 */
export function shouldShowCreditExhaustionNotice(
  job: CreditExhaustionJobLike | null | undefined
): boolean {
  if (!job || !isCreditExhaustedJob(job)) return false;
  if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
    return false;
  }
  return job.paused === true;
}
