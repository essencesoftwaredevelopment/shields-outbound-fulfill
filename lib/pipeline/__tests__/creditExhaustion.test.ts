import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  creditExhaustionMessage,
  creditProviderFromText,
  isCreditExhaustedJob,
  isCreditExhaustionText,
  shouldShowCreditExhaustionNotice,
} from "../creditExhaustion.ts";

describe("isCreditExhaustionText", () => {
  it("matches the Vercel workflow pause message", () => {
    assert.equal(
      isCreditExhaustionText(
        'Step "step//./workflows/enrichment-child//emailsStep" failed after 2 retries: TryKitt is out of credits — add credits and resume the job to finish email discovery.'
      ),
      true
    );
  });

  it("matches the PM2 stage error", () => {
    assert.equal(isCreditExhaustionText("Add Credits to TryKitt"), true);
  });

  it("ignores unrelated errors", () => {
    assert.equal(isCreditExhaustionText("Job paused"), false);
    assert.equal(isCreditExhaustionText("TryKitt throttled or timed out"), false);
    assert.equal(isCreditExhaustionText(null), false);
  });
});

describe("shouldShowCreditExhaustionNotice", () => {
  it("shows for a paused job with the credits error", () => {
    assert.equal(
      shouldShowCreditExhaustionNotice({
        paused: true,
        status: "running",
        error: "TryKitt is out of credits — add credits and resume the job to finish email discovery.",
      }),
      true
    );
  });

  it("shows when only a stage error is set (PM2 path)", () => {
    assert.equal(
      shouldShowCreditExhaustionNotice({
        paused: true,
        status: "running",
        error: null,
        stages: { emailDiscovery: { error: "Add Credits to TryKitt" } },
      }),
      true
    );
  });

  it("hides after resume or terminal status", () => {
    assert.equal(
      shouldShowCreditExhaustionNotice({
        paused: false,
        status: "running",
        error: "TryKitt is out of credits — add credits and resume the job.",
      }),
      false
    );
    assert.equal(
      shouldShowCreditExhaustionNotice({
        paused: true,
        status: "failed",
        error: "TryKitt is out of credits — add credits and resume the job.",
      }),
      false
    );
  });
});

describe("isCreditExhaustedJob", () => {
  it("reads activityMessage when error is empty", () => {
    assert.equal(
      isCreditExhaustedJob({
        activityMessage: "TryKitt is out of credits — add credits and resume the job.",
      }),
      true
    );
  });
});

describe("OpenAI out of credits", () => {
  const error =
    'Step "step//./workflows/enrichment-child//personalizationStep" failed after 2 retries: OpenAI is out of credits — add credits and resume the job to finish first lines.';

  it("shows the notice and names OpenAI, not TryKitt", () => {
    const job = { paused: true, status: "running", error };
    assert.equal(shouldShowCreditExhaustionNotice(job), true);
    const provider = creditProviderFromText(creditExhaustionMessage(job));
    assert.equal(provider.name, "OpenAI");
    assert.equal(provider.work, "first lines");
    assert.match(provider.url, /platform\.openai\.com/);
  });

  it("keeps TryKitt for TryKitt messages", () => {
    assert.equal(creditProviderFromText("Add Credits to TryKitt").name, "TryKitt");
  });
});
