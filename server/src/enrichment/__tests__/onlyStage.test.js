import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { ONLY_STAGES, sanitizeOnlyStage, onlyStageJobOptions, shouldImportJobEmails } from '../onlyStage.js';
import { pool } from '../../config/db.js';
import { closeRemainingPipelineWork, getPersonalizeQueue, getVerifyQueue } from '../../services/db/jobs.js';
import { runPersonalizationFromRows } from '../../services/personalization/index.js';

describe('one-step runs', () => {
    it('switch on exactly one step', () => {
        for (const stage of ONLY_STAGES) {
            const o = onlyStageJobOptions(stage);
            const on = {
                storeCheck: o.storeQualify?.enabled === true,
                founders: !o.skipFounderFinder,
                emails: !o.skipEmailFinder,
                verification: !o.skipVerification,
                personalization: o.personalizeFirstLine
            };
            assert.deepEqual(Object.keys(on).filter((key) => on[key]), [stage]);
            assert.equal(o.metaAds, null);
            assert.equal(o.autoInstantly, null);
        }
    });

    it('read nothing but the domain column', () => {
        assert.deepEqual(onlyStageJobOptions('emails', { domainColumn: 'Website' }).columnMapping, {
            domain: 'Website', founder: '', email: '', emailStatus: ''
        });
    });

    it('reject unknown steps', () => {
        assert.equal(sanitizeOnlyStage('verification'), 'verification');
        assert.equal(sanitizeOnlyStage('everything'), null);
        assert.equal(sanitizeOnlyStage(undefined), null);
    });
});

describe('shouldImportJobEmails', () => {
    it('never imports on a one-step run', () => {
        assert.equal(shouldImportJobEmails({ onlyStage: 'personalization', jobSource: 'lead_filter' }), false);
        assert.equal(shouldImportJobEmails({ onlyStage: 'verification', columnMapping: { email: 'Email' } }), false);
    });

    it('imports a mapped column, not an unmapped one', () => {
        assert.equal(shouldImportJobEmails({ columnMapping: { email: 'Email' } }), true);
        assert.equal(shouldImportJobEmails({ columnMapping: { email: '' } }), false);
        assert.equal(shouldImportJobEmails({ jobSource: 'lead_filter', columnMapping: { email: '' } }), true);
    });
});

describe('closeRemainingPipelineWork', () => {
    const realQuery = pool.query;
    after(() => { pool.query = realQuery; });

    const stampsFor = async (options) => {
        const stamps = [];
        pool.query = async (sql) => {
            const match = /UPDATE contacts c\s+SET (\w+)/.exec(sql);
            if (match) stamps.push(match[1]);
            return { rows: [], rowCount: 0 };
        };
        await closeRemainingPipelineWork({ agencyId: 'a', clientId: 1, jobId: 'j', ...options });
        return stamps;
    };

    it('leaves stages that were off alone', async () => {
        assert.deepEqual(
            await stampsFor({ skipEmailFinder: true, skipVerification: true, personalizeFirstLine: true }),
            ['personalization_completed_at']
        );
        assert.deepEqual(
            await stampsFor({ skipEmailFinder: true, skipVerification: false, personalizeFirstLine: false }),
            ['email_verify_completed_at']
        );
    });
});

describe('one-step queues', () => {
    const realQuery = pool.query;
    after(() => { pool.query = realQuery; });

    const sqlFor = async (queue, opts) => {
        let captured = '';
        pool.query = async (sql) => { captured = sql; return { rows: [] }; };
        await queue('a', 1, 'j', { reprocessInclude: true, requireValidEmail: true, domains: ['a.com'], ...opts });
        return captured.slice(captured.indexOf('WHERE'));
    };

    it('first lines: no name, email or email-status filter', async () => {
        const sql = await sqlFor(getPersonalizeQueue, { onlyStage: 'personalization' });
        assert.doesNotMatch(sql, /full_name|c\.email|email_status/);
        const normal = await sqlFor(getPersonalizeQueue, {});
        assert.match(normal, /c\.email IS NOT NULL/);
        assert.match(normal, /not found/);
        assert.match(normal, /'valid', 'valid-risky', 'risky'/);
    });

    it('verification: needs an email, not a name', async () => {
        const sql = await sqlFor(getVerifyQueue, { onlyStage: 'verification' });
        assert.match(sql, /c\.email IS NOT NULL/);
        assert.doesNotMatch(sql, /full_name/);
        assert.match(await sqlFor(getVerifyQueue, {}), /full_name/);
    });
});

describe('one-step first lines', () => {
    // With no API key the writer throws once it has rows to write; a run whose
    // rows were all filtered out returns `skipped` instead.
    const run = (allLeads) => runPersonalizationFromRows({
        rows: [{ domain: 'no-email.invalid', founder_name: 'Not Found', email: null, email_status: null }],
        industry: 'ecom',
        siteOpeners: true,
        apiKeys: {},
        allLeads
    });

    it('reach the writer for a lead with no name and no email', async () => {
        await assert.rejects(run(true), /API key/);
    });

    it('still skip that lead in a normal run', async () => {
        assert.equal((await run(false)).skipped, true);
    });
});
