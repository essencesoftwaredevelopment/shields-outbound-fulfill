/**
 * Column selection for the lead CSV export (GET /api/leads?fields=domain,email).
 *
 * The export used to load every column for every lead and drop the unpicked
 * ones in the browser. Each picked field now names the SQL it reads, so tables
 * nobody asked for are never joined. Keys match LEAD_EXPORT_FIELDS in
 * app/clients/[clientId]/client-page.tsx.
 *
 * `from` says where the columns live: contact / company are read in the
 * paged_contacts CTE, the rest are joined to the page. `leadKey` is the
 * mapLeadListRow property that carries the value.
 */
import { mapLeadListRow } from './leadListView.js';

const contact = (column, leadKey) => ({ from: 'contact', columns: [column], leadKey });
// mapLeadStore returns null without storeleads_synced_at, so it always comes along.
const store = (column) => ({ from: 'company', columns: [...new Set([column, 'storeleads_synced_at'])], leadKey: 'store' });
const insight = (select) => ({ from: 'insights', columns: [select], leadKey: 'insights' });
// checked_at / error decide whether the mapper reports a check at all.
const metaAds = () => ({
    from: 'metaAds',
    columns: ['dma.active_ads AS meta_active_ads', 'dma.checked_at AS meta_ads_checked_at', 'dma.error AS meta_ads_error'],
    leadKey: 'metaAds'
});
const storeCheck = () => ({
    from: 'storeCheck',
    columns: [
        'dq.qualified AS store_check_qualified',
        'dq.probability AS store_check_score',
        'dq.checked_at AS store_check_checked_at',
        'dq.error AS store_check_error'
    ],
    leadKey: 'storeCheck'
});
const campaign = (column, leadKey) => ({ from: 'campaigns', columns: [`pcs.${column}`], leadKey });
const campaignsData = () => campaign('campaigns_data', 'campaignsData');
// mapLatestEvent returns null without the event type.
const event = (select) => ({
    from: 'latestEvent',
    columns: [...new Set(['le.event_type AS latest_event_type', select])],
    leadKey: 'latestEvent'
});

export const LEAD_EXPORT_FIELD_SOURCES = {
    founder_name: contact('full_name', 'founderName'),
    first_name: contact('full_name', 'founderName'),
    last_name: contact('full_name', 'founderName'),
    email: contact('email', 'email'),
    status: contact('email_status', 'status'),
    domain: { from: 'company', columns: ['domain_normalized'], leadKey: 'domain' },
    first_line: contact('personalization_first_line', 'firstLine'),
    created_at: contact('created_at', 'createdAt'),
    updated_at: contact('updated_at', 'updatedAt'),
    email_find_completed_at: contact('email_find_completed_at', 'emailFindCompletedAt'),
    email_verify_completed_at: contact('email_verify_completed_at', 'emailVerifyCompletedAt'),
    last_contacted_at: contact('last_contacted_at', 'lastContactedAt'),
    role_type: contact('role_type', 'roleType'),
    job_id: contact('job_id', 'jobId'),
    annual_revenue_text: insight('ci.annual_revenue_text'),
    annual_revenue_min: insight('ci.annual_revenue_min'),
    annual_revenue_max: insight('ci.annual_revenue_max'),
    uses_klaviyo: insight('ci.uses_klaviyo'),
    klaviyo_percent: insight('ci.klaviyo_percent'),
    discovery_call_held: insight('ci.discovery_call_held'),
    last_discovery_call_at: insight('ci.last_discovery_call_at'),
    insight_source: insight('ci.source AS insight_source'),
    insight_notes: insight('ci.notes AS insight_notes'),
    est_monthly_sales_usd: store('est_monthly_sales_usd'),
    country_code: store('country_code'),
    store_platform: store('store_platform'),
    store_state: store('store_state'),
    store_apps: store('store_apps'),
    store_technologies: store('store_technologies'),
    storeleads_synced_at: store('storeleads_synced_at'),
    meta_active_ads: metaAds(),
    meta_ads_checked_at: metaAds(),
    meta_ads_error: metaAds(),
    store_check: storeCheck(),
    store_check_score: storeCheck(),
    campaign_names: campaignsData(),
    campaign_count_all_time: campaign('campaign_count_all_time', 'campaignCountAllTime'),
    campaign_count_active: campaign('campaign_count_active', 'campaignCountActive'),
    added_to_campaign_at: campaign('last_campaign_added_at', 'lastCampaignAddedAt'),
    latest_campaign_name: campaignsData(),
    latest_campaign_lead_status: campaignsData(),
    latest_campaign_interest_status: campaignsData(),
    latest_campaign_last_reply_at: campaignsData(),
    latest_campaign_last_bounce_at: campaignsData(),
    latest_event_type: event('le.event_type AS latest_event_type'),
    latest_event_at: event('le.event_timestamp AS latest_event_timestamp'),
    latest_event_reply_category: event('le.reply_category AS latest_event_reply_category'),
    latest_event_message_text: event('le.message_text AS latest_event_message_text'),
    latest_event_reply_text_snippet: event('le.reply_text_snippet AS latest_event_reply_text_snippet'),
    latest_event_email_account: event('le.email_account AS latest_event_email_account')
};

/**
 * Comma-separated `fields` → what to read for them. Null means "send full
 * rows": nothing was asked for, or a key this server does not know (the web app
 * deploys separately, so a newer page must not get silently blank columns).
 */
export function buildLeadExportProjection(rawFields) {
    const fields = String(rawFields || '').split(',').map((field) => field.trim()).filter(Boolean);
    if (fields.length === 0) return null;
    if (fields.some((field) => !Object.hasOwn(LEAD_EXPORT_FIELD_SOURCES, field))) return null;

    const sources = new Set();
    const contactColumns = new Set();
    const companyColumns = new Set();
    const joinedColumns = new Set();
    const leadKeys = new Set(['id']);

    for (const field of fields) {
        const { from, columns, leadKey } = LEAD_EXPORT_FIELD_SOURCES[field];
        sources.add(from);
        leadKeys.add(leadKey);
        const target = from === 'contact' ? contactColumns : from === 'company' ? companyColumns : joinedColumns;
        columns.forEach((column) => target.add(column));
    }

    // Both checks are stored per domain, which lives on the company.
    if (sources.has('metaAds') || sources.has('storeCheck')) companyColumns.add('domain_normalized');

    return {
        // id and created_at identify and order the page.
        pagedColumns: [
            ...new Set(['c.id', 'c.created_at', ...[...contactColumns].map((column) => `c.${column}`)]),
            ...[...companyColumns].map((column) => `co.${column}`)
        ],
        selectColumns: [
            'pc.id',
            ...[...contactColumns, ...companyColumns].map((column) => `pc.${column}`),
            ...joinedColumns
        ],
        needsCompany: companyColumns.size > 0,
        needsInsights: sources.has('insights'),
        needsMetaAds: sources.has('metaAds'),
        needsStoreCheck: sources.has('storeCheck'),
        needsCampaigns: sources.has('campaigns'),
        needsLatestEvent: sources.has('latestEvent'),
        leadKeys: [...leadKeys]
    };
}

/** Same values as the full row, limited to the properties the picked fields read. */
export function mapLeadExportRow(row, projection) {
    const lead = mapLeadListRow(row);
    return Object.fromEntries(projection.leadKeys.map((key) => [key, lead[key]]));
}
