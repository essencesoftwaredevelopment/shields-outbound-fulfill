import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildLeadExportProjection, LEAD_EXPORT_FIELD_SOURCES, mapLeadExportRow } from '../leadExportFields.js';

describe('buildLeadExportProjection', () => {
    it('reads only the domain and the store check for a domain + score export', () => {
        const projection = buildLeadExportProjection('domain,store_check_score');
        assert.deepEqual(projection.pagedColumns, ['c.id', 'c.created_at', 'co.domain_normalized']);
        assert.equal(projection.needsStoreCheck, true);
        for (const need of ['needsMetaAds', 'needsInsights', 'needsCampaigns', 'needsLatestEvent']) {
            assert.equal(projection[need], false, need);
        }
        assert.doesNotMatch(projection.selectColumns.join(), /store_apps|email|campaigns_data/);
    });

    it('skips the company join when only contact columns are picked', () => {
        assert.equal(buildLeadExportProjection('email,founder_name').needsCompany, false);
    });

    it('selects a shared column once', () => {
        const { selectColumns, pagedColumns } = buildLeadExportProjection('founder_name,first_name,last_name,created_at');
        assert.deepEqual(selectColumns, ['pc.id', 'pc.full_name', 'pc.created_at']);
        assert.deepEqual(pagedColumns, ['c.id', 'c.created_at', 'c.full_name']);
    });

    it('falls back to full rows when no field, or an unknown field, is asked for', () => {
        assert.equal(buildLeadExportProjection(undefined), null);
        assert.equal(buildLeadExportProjection(''), null);
        assert.equal(buildLeadExportProjection('domain,not_a_field'), null);
        assert.equal(buildLeadExportProjection('constructor'), null);
    });

    it('knows every field the export dialog offers', () => {
        const page = readFileSync(
            fileURLToPath(new URL('../../../../app/clients/[clientId]/client-page.tsx', import.meta.url)),
            'utf8'
        );
        const block = page.match(/const LEAD_EXPORT_FIELDS: LeadExportFieldDef\[\] = \[([\s\S]*?)\n\];/)[1];
        const keys = [...block.matchAll(/key: '([^']+)'/g)].map((match) => match[1]);
        assert.ok(keys.length > 40);
        assert.deepEqual(keys.filter((key) => !LEAD_EXPORT_FIELD_SOURCES[key]), []);
    });
});

describe('mapLeadExportRow', () => {
    it('returns only the picked properties', () => {
        const projection = buildLeadExportProjection('domain,store_check_score');
        const lead = mapLeadExportRow({
            id: 1,
            domain_normalized: 'acme.test',
            store_check_qualified: true,
            store_check_score: 0.91,
            store_check_checked_at: '2026-12-15T00:00:00.000Z',
            store_check_error: null
        }, projection);
        assert.deepEqual(Object.keys(lead), ['id', 'domain', 'storeCheck']);
        assert.equal(lead.domain, 'acme.test');
        assert.equal(lead.storeCheck.score, 0.91);
    });
});
