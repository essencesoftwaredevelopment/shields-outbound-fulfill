import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    hoistSalesCompanyFilter,
    scopedCampaignCountSql,
    textHitsCteSql
} from '../leadListSql.js';

describe('scopedCampaignCountSql', () => {
    it('counts a contact from the campaign primary key, scoped to this client', () => {
        const sql = scopedCampaignCountSql(false);
        assert.match(sql, /contact_instantly_campaigns cic/);
        assert.match(sql, /cic\.contact_id = c\.id/);
        assert.match(sql, /cic\.campaign_id IN \(SELECT id FROM scoped_campaigns\)/);
        assert.doesNotMatch(sql, /raw_lead_payload/);
        assert.doesNotMatch(sql, /ARRAY_AGG/);
        assert.doesNotMatch(sql, /active/);
    });

    it('counts only active memberships when asked', () => {
        const sql = scopedCampaignCountSql(true);
        assert.match(sql, /cic\.active IS TRUE/);
    });
});

describe('textHitsCteSql', () => {
    it('scopes both trigram probes to the client and fences them', () => {
        const sql = textHitsCteSql('$3');
        assert.match(sql, /text_hits AS MATERIALIZED/);
        assert.match(sql, /agency_id = \$1/);
        assert.match(sql, /client_id = \$2/);
        assert.match(sql, /lower\(email\) LIKE \$3/);
        assert.match(sql, /lower\(full_name\) LIKE \$3/);
        assert.doesNotMatch(sql, /created_at/);
    });
});

describe('hoistSalesCompanyFilter', () => {
    it('pulls sales, country, and domain ahead of the contact scan when every clause is AND', () => {
        const clauses = [
            "co.est_monthly_sales_usd > $3",
            "co.country_code = ANY($4::text[])",
            "co.domain_normalized NOT LIKE $5",
            "c.founder_find_completed_at IS NULL",
            "NOT EXISTS (SELECT 1 FROM contact_instantly_events cie WHERE cie.contact_id = c.id LIMIT 1)"
        ];
        const hoisted = hoistSalesCompanyFilter(clauses, ['AND', 'AND', 'AND', 'AND', 'AND']);
        assert.ok(hoisted);
        assert.match(hoisted.companySql, /est_monthly_sales_usd > \$3/);
        assert.match(hoisted.companySql, /country_code = ANY/);
        assert.match(hoisted.companySql, /domain_normalized NOT LIKE/);
        assert.equal(hoisted.contactClauses.length, 2);
        assert.match(hoisted.contactClauses[0], /founder_find_completed_at/);
        assert.match(hoisted.contactClauses[1], /NOT EXISTS/);
    });

    it('leaves a sales filter on the contact scan when it is OR-ed with another clause', () => {
        const clauses = [
            'co.est_monthly_sales_usd > $3',
            "LOWER(COALESCE(c.email_status, '')) = $4"
        ];
        assert.equal(hoistSalesCompanyFilter(clauses, ['OR', 'AND']), null);
    });

    it('does nothing when sales is not one of the company clauses', () => {
        const clauses = ['co.country_code = $3'];
        assert.equal(hoistSalesCompanyFilter(clauses, []), null);
    });
});
