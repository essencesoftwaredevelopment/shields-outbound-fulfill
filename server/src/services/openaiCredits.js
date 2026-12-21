/**
 * OpenAI returns HTTP 429 both for rate limits (wait and retry) and for an empty
 * balance (every further call fails the same way). These helpers tell the two
 * apart so a stage can PAUSE the job instead of marking leads done with no result.
 */

const NO_CREDITS_PATTERN =
    /no credits remaining|exceeded your current quota|insufficient_quota|billing_hard_limit_reached/i;

/**
 * @param {any} err Error from the OpenAI SDK, or one already built below.
 * @returns {boolean} true when the OpenAI account has no credits left.
 */
export function isOpenAiCreditsError(err) {
    if (!err) return false;
    if (err.code === 'CREDIT_EXHAUSTED') return true;
    return [err.code, err.type, err.error?.code, err.error?.type, err.error?.message, err.message]
        .some((v) => typeof v === 'string' && NO_CREDITS_PATTERN.test(v));
}

/**
 * Build the error that pauses the job. The message ends up in `jobs.error`, where
 * lib/pipeline/creditExhaustion.ts matches "OpenAI is out of credits".
 * @param {string} work e.g. 'first lines' / 'the founder lookup'
 */
export function createOpenAiCreditsError(work) {
    const err = new Error(`OpenAI is out of credits — add credits and resume the job to finish ${work}.`);
    err.code = 'CREDIT_EXHAUSTED';
    err.userFacing = true;
    return err;
}
