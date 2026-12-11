/**
 * SQL fragments for the All Leads list, count, and export.
 * Kept free of the database pool so the shapes can be tested on their own.
 */

/** Company columns a filter can test without reading store_apps / store_technologies. */
export const NARROW_COMPANY_COLUMNS = `
                    id,
                    agency_id,
                    domain_normalized,
                    est_monthly_sales_usd,
                    country_code,
                    store_platform,
                    store_state,
                    storeleads_synced_at`;

export const WIDE_COMPANY_COLUMNS = `${NARROW_COMPANY_COLUMNS},
                    store_apps,
                    store_technologies`;

/**
 * Campaign count for one contact, from the primary key, scoped to this
 * client's campaigns. Replaces aggregating every membership in the client
 * (and reading raw_lead_payload) when the filter is only a count comparison.
 */
export function scopedCampaignCountSql(activeOnly) {
    const activeSql = activeOnly ? '\n              AND cic.active IS TRUE' : '';
    return `(SELECT COUNT(*)::int
            FROM contact_instantly_campaigns cic
            WHERE cic.contact_id = c.id${activeSql}
              AND cic.campaign_id IN (SELECT id FROM scoped_campaigns))`;
}

/**
 * Ids whose email or name contains the term, for this client only.
 * MATERIALIZED so the trigram indexes run on their own, instead of the
 * planner walking created_at and applying LIKE as a residual filter.
 */
export function textHitsCteSql(likeRef) {
    return `text_hits AS MATERIALIZED (
                SELECT id
                FROM contacts
                WHERE agency_id = $1
                  AND client_id = $2
                  AND email IS NOT NULL
                  AND lower(email) LIKE ${likeRef}
                UNION
                SELECT id
                FROM contacts
                WHERE agency_id = $1
                  AND client_id = $2
                  AND full_name IS NOT NULL
                  AND lower(full_name) LIKE ${likeRef}
            )`;
}

/**
 * When every clause is AND and one of them compares est_monthly_sales_usd,
 * evaluate the company-only clauses first. An OR, or a clause that also
 * reads the contact row, stays on the contact scan.
 *
 * joinAfter[i] is the connector after clause i ('AND' or 'OR').
 */
export function hoistSalesCompanyFilter(clauses, joinAfter = []) {
    if (!Array.isArray(clauses) || clauses.length === 0) return null;
    for (let i = 0; i < clauses.length - 1; i += 1) {
        if (joinAfter[i] === 'OR') return null;
    }

    const company = [];
    const contact = [];
    for (const clause of clauses) {
        const usesCompany = /\bco\./.test(clause);
        const usesContact = /\bc\./.test(clause);
        if (usesCompany && !usesContact) company.push(clause);
        else contact.push(clause);
    }

    if (!company.some((clause) => clause.includes('co.est_monthly_sales_usd'))) return null;
    return {
        companySql: company.map((clause) => `(${clause})`).join(' AND '),
        contactClauses: contact
    };
}
