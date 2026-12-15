import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const jobsModulePath = fileURLToPath(new URL('../db/jobs.js', import.meta.url));

describe('listPendingJobDomains (large upload contract)', () => {
    it('does not cap pending domains by default', () => {
        const source = readFileSync(jobsModulePath, 'utf8');
        assert.match(
            source,
            /export async function listPendingJobDomains\(jobId, limit\)/,
            'limit must be optional with no default cap'
        );
        assert.doesNotMatch(
            source,
            /listPendingJobDomains\(jobId, limit = 10000\)/,
            'default 10k cap breaks uploads above 10,000 leads'
        );
        assert.ok(
            source.includes('Omit to return all pending domains'),
            'documents that callers must omit limit for full job cohort'
        );
    });

    it('inserts large CSV uploads in one transaction via unnest, not a per-row VALUES list', () => {
        const source = readFileSync(jobsModulePath, 'utf8');
        assert.match(source, /export const JOB_DOMAIN_INSERT_CHUNK = 2000/);
        assert.match(source, /FROM unnest\(\$3::text\[\], \$4::text\[\], \$5::text\[\]\)/);
        const insertFn = source.slice(
            source.indexOf('export async function bulkInsertJobDomains'),
            source.indexOf('export async function markJobDomainsSkipped')
        );
        assert.match(insertFn, /await client\.query\('BEGIN'\)/);
        assert.doesNotMatch(insertFn, /VALUES \$\{values\.join/);
    });

    it('writes the column rules and a switched-off DNS check with the rows at upload', () => {
        const source = readFileSync(jobsModulePath, 'utf8');
        const insertFn = source.slice(
            source.indexOf('export async function bulkInsertJobDomains'),
            source.indexOf('export async function markJobDomainsSkipped')
        );
        assert.match(insertFn, /mergeEnrichmentIntoRawRow\(entry\.raw \|\| \{\}, columnMapping\)/);
        assert.match(insertFn, /dns_status, dns_checked_at\)/);
    });

    it('domain prep only stamps rows the upload did not', () => {
        const source = readFileSync(jobsModulePath, 'utf8');
        const stampFn = source.slice(
            source.indexOf('export async function enrichJobDomainCohortFlags'),
            source.indexOf('export async function markJobDomainFounderExcluded')
        );
        assert.match(stampFn, /raw_row->'_enrichment'->'inEmailCohort' IS NULL/);
    });
});
