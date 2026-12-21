import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stageCountsJobFromOptions, stageCountsToStages, type JobStageCounts } from '../stageCounts.ts';

/** RPC payload shape of the 500-domain shopping-audit validation job
 *  (1784821631329-6w6v5g): 110 matched → 110 signals → 110 checked,
 *  54 valid + 33 risky + 18 invalid + 5 unknown. */
function shoppingAuditCounts(): JobStageCounts {
  return {
    jobId: 'test-job',
    pipelineMode: 'shopping_audit',
    domainPrep: {
      total: 500,
      pending: 0,
      processing: 0,
      done: 110,
      skipped: 390,
      processable: 500,
      dns: { checked: 500, live: 81, dead: 0, unknown: 419, skipped: 0 },
    },
    serperShopping: { processed: 500, matched: 110, none: 390 },
    signalWaterfall: { signals: 110, done: 110, skipped: 390, pending: 0 },
    founders: { processed: 110, found: 110 },
    emailDiscovery: { processed: 500, found: 500, notFound: 0 },
    verification: { verified: 110, valid: 54, invalid: 18, unknown: 5, validRisky: 33 },
    personalization: { processed: 0, personalized: 0 },
    contacts: { total: 500 },
  };
}

describe('stageCountsToStages (shopping audit)', () => {
  it('keeps the real emission count in signalWaterfall.summary.signals — never the domains-through-waterfall count', () => {
    const stages = stageCountsToStages(shoppingAuditCounts(), null, { jobRunning: true });
    // processed (progress denominator semantics) counts every domain the
    // waterfall dispositioned (done + skipped); the card must render signals.
    assert.equal(stages.signalWaterfall?.summary?.signals, 110);
    assert.equal(stages.signalWaterfall?.summary?.processed, 500);
    assert.equal(stages.signalWaterfall?.progress?.stats?.signals, 110);
  });

  it('exposes the verification outcome split the card derives its hero from (safe + risky)', () => {
    const stages = stageCountsToStages(shoppingAuditCounts(), null, { jobRunning: true });
    const summary = stages.verification?.summary as Record<string, unknown>;
    assert.equal(summary?.valid, 54);
    assert.equal(summary?.['valid-risky'], 33);
    assert.equal(summary?.processed, 110); // "checked"
  });

  it('marks every stage completed once the job is completed, overriding count math', () => {
    // Without the override, verification (110 checked vs 500-contact denominator)
    // stays "running" forever on a completed shopping audit — the phantom-ETA bug.
    const running = stageCountsToStages(shoppingAuditCounts(), null, { jobRunning: true });
    assert.equal(running.verification?.status, 'running');

    const completed = stageCountsToStages(shoppingAuditCounts(), null, {
      jobRunning: false,
      jobCompleted: true,
    });
    for (const [key, stage] of Object.entries(completed)) {
      assert.equal(stage?.status, 'completed', `stage ${key} should be completed`);
    }
  });

  it('a completed flag never leaks into a still-running job', () => {
    const stages = stageCountsToStages(shoppingAuditCounts(), null, {
      jobRunning: true,
      jobCompleted: false,
    });
    assert.equal(stages.verification?.status, 'running');
  });
});

/** RPC payload shape of the 5,923-domain CSV-import job (1785076206274-7530hn)
 *  mid-run: skipFounderFinder + skipEmailFinder, emails from the upload,
 *  wave 1 done (1,200 domains verified), 4,723 still pending. */
function skipFlagsCounts(): JobStageCounts {
  return {
    jobId: 'test-skip-job',
    pipelineMode: 'standard',
    domainCheckSkipped: true,
    domainPrep: {
      total: 5923,
      pending: 4723,
      processing: 0,
      done: 1200,
      skipped: 0,
      processable: 5923,
      dns: { checked: 0, live: 0, dead: 0, unknown: 0, skipped: 0 },
    },
    founders: { processed: 1200, found: 1200 },
    // Email discovery is skipped: `found` only counts contacts from processed
    // domains, so it tracks `verified` in lockstep — the incident's bad denominator.
    emailDiscovery: { processed: 0, found: 1200 },
    verification: { verified: 1200, valid: 628, invalid: 4, unknown: 14, validRisky: 554 },
    personalization: { processed: 1063, personalized: 1063 },
    contacts: { total: 1200 },
  };
}

const SKIP_JOB = {
  skipFounderFinder: true,
  skipEmailFinder: true,
  skipVerification: false,
  personalizeFirstLine: true,
};

describe('stageCountsToStages (skip-flag jobs)', () => {
  it('marks stages that never run completed so the status line never announces "Preparing Email Discovery…"', () => {
    // Skipped with nothing mapped from the upload → not a CSV import → instant completed.
    const notRun = { ...SKIP_JOB, columnMapping: { domain: 'domain', founder: '', email: '', emailStatus: '' } };
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true, job: notRun });
    assert.equal(stages.emailDiscovery?.status, 'completed');
    assert.equal((stages.emailDiscovery?.summary as Record<string, unknown>)?.skipped, true);
    assert.equal((stages.emailDiscovery?.summary as Record<string, unknown>)?.imported, undefined);
    assert.equal(stages.founders?.status, 'completed');
    assert.equal((stages.founders?.summary as Record<string, unknown>)?.skipped, true);
  });

  it('a skipped stage with a mapped upload column is a CSV import: real status from its counts, `imported` on the summary', () => {
    const csvJob = { ...SKIP_JOB, columnMapping: { domain: 'domain', founder: 'First Name', email: 'Email', emailStatus: '' } };
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true, job: csvJob });
    // founders: 1,200 of 5,923 imported so far → running, not "completed at t=0".
    assert.equal(stages.founders?.status, 'running');
    assert.deepEqual(
      [(stages.founders?.summary as Record<string, unknown>)?.skipped, (stages.founders?.summary as Record<string, unknown>)?.imported],
      [true, 1200]
    );
    // emails: nothing stamped yet → pending, and the pre-existing-email fallback
    // (1,200 leftovers from earlier runs) must not read as "1,200 imported".
    assert.equal(stages.emailDiscovery?.status, 'pending');
    assert.equal((stages.emailDiscovery?.summary as Record<string, unknown>)?.imported, 0);
    assert.equal((stages.emailDiscovery?.summary as Record<string, unknown>)?.found, 0);
  });

  it('a CSV-import stage still reads completed once the job is completed', () => {
    const csvJob = { ...SKIP_JOB, columnMapping: { domain: 'domain', founder: 'First Name', email: 'Email', emailStatus: '' } };
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobCompleted: true, job: csvJob });
    assert.equal(stages.founders?.status, 'completed');
    assert.equal(stages.emailDiscovery?.status, 'completed');
    // Completed job: the fallback count is what those legacy leads carry.
    assert.equal((stages.emailDiscovery?.summary as Record<string, unknown>)?.imported, 1200);
  });

  it('skipped verification with a mapped email-status column reports imported statuses', () => {
    const statusJob = {
      ...SKIP_JOB,
      skipVerification: true,
      columnMapping: { domain: 'domain', founder: 'First Name', email: 'Email', emailStatus: 'email_status' },
    };
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true, job: statusJob });
    assert.equal(stages.verification?.status, 'running'); // 1,200 of 5,923 stamped
    assert.equal((stages.verification?.summary as Record<string, unknown>)?.imported, 1200);
    const noStatus = { ...statusJob, columnMapping: { ...statusJob.columnMapping, emailStatus: '' } };
    const plain = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true, job: noStatus });
    assert.equal(plain.verification?.status, 'completed');
    assert.equal((plain.verification?.summary as Record<string, unknown>)?.imported, undefined);
  });

  it('without a column mapping, falls back to "imported" whenever the counts move', () => {
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true, job: SKIP_JOB });
    assert.equal((stages.founders?.summary as Record<string, unknown>)?.imported, 1200);
    assert.equal(stages.founders?.status, 'running');
  });

  it('verification uses the cohort denominator on skipEmailFinder jobs — never lockstep emailFound', () => {
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true, job: SKIP_JOB });
    // 1,200/1,200 vs emailFound read "Completed" from the first wave; the real
    // shape is 1,200 of 5,923.
    assert.equal(stages.verification?.status, 'running');
    assert.equal(stages.verification?.progress?.total, 5923);
    assert.equal(stages.verification?.progress?.processed, 1200);
  });

  it('personalization is not marked skipped when personalizeFirstLine is on', () => {
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true, job: SKIP_JOB });
    assert.notEqual(stages.personalization?.status, 'pending');
    assert.equal((stages.personalization?.summary as Record<string, unknown>)?.skipped, undefined);
  });

  it('without job options the legacy shape is unchanged', () => {
    const stages = stageCountsToStages(skipFlagsCounts(), null, { jobRunning: true });
    // Legacy fallback keeps emailFound as the verification denominator.
    assert.equal(stages.verification?.progress?.total, 1200);
    assert.equal(stages.emailDiscovery?.status, 'pending');
  });
});

/** Job 1785083216354-82fzda mid-run shape: finds ran, many not-founds.
 *  Without notFound on the payload the card showed "2374 checked • 100% hit rate". */
function emailHitRateCounts(): JobStageCounts {
  return {
    jobId: '1785083216354-82fzda',
    pipelineMode: 'standard',
    domainPrep: {
      total: 22940,
      pending: 0,
      processing: 0,
      done: 10061,
      skipped: 12879,
      processable: 22940,
    },
    founders: { processed: 10061, found: 9357 },
    emailDiscovery: { processed: 8219, found: 2377, notFound: 5842 },
    verification: { verified: 2279, valid: 1171, invalid: 20, unknown: 6, validRisky: 1082 },
    personalization: { processed: 2163, personalized: 1772 },
    contacts: { total: 10061 },
  };
}

describe('stageCountsToStages (email discovery hit rate)', () => {
  it('passes notFound through summary and progress so the card can compute hit rate', () => {
    const stages = stageCountsToStages(emailHitRateCounts(), null, { jobRunning: true });
    const summary = stages.emailDiscovery?.summary as Record<string, unknown>;
    const stats = stages.emailDiscovery?.progress?.stats as Record<string, number>;
    assert.equal(summary?.found, 2377);
    assert.equal(summary?.notFound, 5842);
    assert.equal(summary?.['Not Found'], 5842);
    assert.equal(summary?.processed, 8219);
    assert.equal(stats?.Found, 2377);
    assert.equal(stats?.['Not Found'], 5842);
    assert.equal(stages.emailDiscovery?.progress?.notFound, 5842);
    // Attempted finds = found + notFound (= processed when errors are 0).
    assert.equal(2377 + 5842, 8219);
  });
});

/** Standard job mid-run: parallel batches mean founders is still searching while
 *  later stages have caught up with everything produced so far. */
function midRunCounts(overrides: Partial<JobStageCounts> = {}): JobStageCounts {
  return {
    jobId: 'mid-run',
    pipelineMode: 'standard',
    domainPrep: {
      total: 845,
      pending: 400,
      processing: 0,
      done: 444,
      skipped: 1,
      processable: 844,
      dns: { checked: 845, live: 843, dead: 1, unknown: 1, skipped: 0 },
    },
    founders: { processed: 444, found: 200 },
    emailDiscovery: { processed: 200, found: 30, notFound: 170 },
    verification: { verified: 30, valid: 25, invalid: 5, unknown: 0, validRisky: 0 },
    personalization: { processed: 25, personalized: 25 },
    contacts: { total: 844 },
    ...overrides,
  };
}

describe('stageCountsToStages (monotonic stage status)', () => {
  it('keeps caught-up stages running while an earlier stage is still feeding them', () => {
    const stages = stageCountsToStages(midRunCounts(), null, { jobRunning: true });
    assert.equal(stages.founders?.status, 'running');
    // Each of these has processed >= its current total, but more input is coming.
    assert.equal(stages.emailDiscovery?.status, 'running');
    assert.equal(stages.verification?.status, 'running');
    assert.equal(stages.personalization?.status, 'running');
  });

  it('completes stages in order once their upstream has finished', () => {
    const stages = stageCountsToStages(
      midRunCounts({
        domainPrep: {
          total: 845, pending: 0, processing: 0, done: 844, skipped: 1, processable: 844,
          dns: { checked: 845, live: 843, dead: 1, unknown: 1, skipped: 0 },
        },
        founders: { processed: 844, found: 371 },
        emailDiscovery: { processed: 371, found: 54, notFound: 317 },
        verification: { verified: 40, valid: 35, invalid: 5, unknown: 0, validRisky: 0 },
      }),
      null,
      { jobRunning: true },
    );
    assert.equal(stages.founders?.status, 'completed');
    // Denominator is founders found (371), not every contact on the job (844).
    assert.equal(stages.emailDiscovery?.progress?.total, 371);
    assert.equal(stages.emailDiscovery?.status, 'completed');
    assert.equal(stages.verification?.status, 'running');
    assert.equal(stages.personalization?.status, 'running');
  });
});

describe('stageCountsJobFromOptions', () => {
  it('reads skip flags and the column mapping like the page does', () => {
    const job = stageCountsJobFromOptions({
      skipFounderFinder: true,
      skipEmailFinder: true,
      skipVerification: true,
      personalizeFirstLine: true,
      columnMapping: { domain: 'Domain', founder: '', email: ' Email ', emailStatus: '' },
    });
    assert.deepEqual(job, {
      skipFounderFinder: true,
      skipEmailFinder: true,
      skipVerification: true,
      personalizeFirstLine: true,
      columnMapping: { domain: 'Domain', founder: '', email: 'Email', emailStatus: '' },
    });
  });

  it('treats missing options as nothing skipped and no first lines', () => {
    assert.deepEqual(stageCountsJobFromOptions(null), {
      skipFounderFinder: false,
      skipEmailFinder: false,
      skipVerification: false,
      personalizeFirstLine: false,
      columnMapping: null,
    });
  });
});
