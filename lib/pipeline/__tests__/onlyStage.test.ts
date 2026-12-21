import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SINGLE_STEPS, singleStepJobFlags } from '../onlyStage.ts';

describe('singleStepJobFlags', () => {
  it('turns on exactly the chosen step', () => {
    for (const { value } of SINGLE_STEPS) {
      const flags = singleStepJobFlags(value);
      const on = {
        storeCheck: flags.storeQualify,
        metaAds: flags.metaAds?.only === true,
        founders: !flags.skipFounderFinder,
        emails: !flags.skipEmailFinder,
        verification: !flags.skipVerification,
        personalization: flags.personalizeFirstLine,
      };
      assert.deepEqual(Object.entries(on).filter(([, v]) => v).map(([k]) => k), [value]);
      assert.equal(flags.autoInstantly, undefined);
    }
  });
});
