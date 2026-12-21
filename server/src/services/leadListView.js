/**
 * All-leads table vs full-row projection for GET /api/leads.
 *
 * The table only renders founder, email, verification, lead status, domain,
 * campaign names, and lists. `view=table` skips insights / personalization /
 * campaign telemetry so list pages stay small and cheap to query.
 */

export const LEAD_LIST_TABLE_VIEW = 'table';

export function isLeadListTableView(view) {
    return String(view || '').trim().toLowerCase() === LEAD_LIST_TABLE_VIEW;
}

export function leadListNeedsWarmFollowUpConfig({ instantlyStatus, filters } = {}) {
    if (String(instantlyStatus || '').trim()) return true;
    if (!Array.isArray(filters)) return false;
    return filters.some((filter) => String(filter?.field || '').trim().toLowerCase() === 'instantly_status');
}

function mapRoleType(roleType) {
    if (typeof roleType === 'string' && roleType.startsWith('instantly:')) {
        return 'instantly_lead';
    }
    return roleType;
}

function mapLatestEvent(row) {
    if (!row.latest_event_type) return null;
    return {
        eventType: row.latest_event_type,
        replyCategory: row.latest_event_reply_category,
        messageText: row.latest_event_message_text,
        replyTextSnippet: row.latest_event_reply_text_snippet,
        eventTimestamp: row.latest_event_timestamp,
        emailAccount: row.latest_event_email_account
    };
}

function mapTableCampaigns(campaignsData) {
    if (!Array.isArray(campaignsData)) return [];
    return campaignsData.map((campaign) => ({
        campaignId: campaign.campaignId,
        campaignName: campaign.campaignName,
        leadStatus: campaign.leadStatus,
        interestStatus: campaign.interestStatus
    }));
}

function toNumberOrNull(value) {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/** Store Leads company fields; null when the domain was never synced. */
export function mapLeadStore(row) {
    if (!row.storeleads_synced_at) return null;
    return {
        estMonthlySalesUsd: toNumberOrNull(row.est_monthly_sales_usd),
        countryCode: row.country_code ?? null,
        platform: row.store_platform ?? null,
        plan: row.store_plan ?? null,
        state: row.store_state ?? null,
        apps: Array.isArray(row.store_apps) ? row.store_apps : [],
        technologies: Array.isArray(row.store_technologies) ? row.store_technologies : [],
        syncedAt: row.storeleads_synced_at
    };
}

/** Meta ad count for the lead's domain; null when it was never checked. */
export function mapLeadMetaAds(row) {
    if (row.meta_ads_checked_at == null && row.meta_ads_error == null) return null;
    return {
        activeAds: toNumberOrNull(row.meta_active_ads),
        checkedAt: row.meta_ads_checked_at ?? null,
        error: row.meta_ads_error ?? null
    };
}

/**
 * Store check verdict for the lead's domain (domain_qualification); null when
 * the domain was never checked. `rule` is set when a code rule decided it.
 */
export function mapLeadStoreCheck(row) {
    if (row.store_check_checked_at == null && row.store_check_error == null) return null;
    return {
        qualified: typeof row.store_check_qualified === 'boolean' ? row.store_check_qualified : null,
        score: toNumberOrNull(row.store_check_score),
        rule: row.store_check_rule ? String(row.store_check_rule).replace(/^Rule:\s*/, '') : null,
        checkedAt: row.store_check_checked_at ?? null,
        error: row.store_check_error ?? null
    };
}

export function mapLeadListRow(row, { tableView = false } = {}) {
    const lists = Array.isArray(row.lists) ? row.lists : [];
    const campaignsData = Array.isArray(row.campaigns_data) ? row.campaigns_data : [];

    const mapped = {
        id: row.id,
        domain: row.domain_normalized,
        email: row.email,
        founderName: row.full_name,
        status: row.email_status,
        verified: row.email_status === 'valid',
        emailFindCompletedAt: row.email_find_completed_at,
        emailVerifyCompletedAt: row.email_verify_completed_at,
        founderFindCompletedAt: row.founder_find_completed_at,
        campaignsData: tableView ? mapTableCampaigns(campaignsData) : campaignsData,
        lists,
        metaAds: mapLeadMetaAds(row),
        storeCheck: mapLeadStoreCheck(row)
    };

    if (tableView) return mapped;

    const phone = typeof row.phone === 'string' ? row.phone.trim() : '';

    return {
        ...mapped,
        roleType: mapRoleType(row.role_type),
        confidence: row.confidence,
        lastContactedAt: row.last_contacted_at,
        firstLine: row.personalization_first_line,
        // Lead lookup only, like the provenance fields below.
        firstLineCompletedAt: row.personalization_completed_at ?? null,
        jobId: row.job_id,
        // Provenance (lead lookup only): 'trykitt' | 'enrow' | 'csv' | 'self_hosted' | null (legacy / unknown).
        emailSource: row.email_source ?? null,
        emailVerifySource: row.email_verify_source ?? null,
        enrowFindAttemptedAt: row.enrow_find_attempted_at ?? null,
        enrowVerifyAttemptedAt: row.enrow_verify_attempted_at ?? null,
        phone: phone || null,
        phoneCountry: phone ? (row.phone_country ?? null) : null,
        phoneStatus: row.phone_status ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        campaignCountAllTime: row.campaign_count_all_time,
        campaignCountActive: row.campaign_count_active,
        lastCampaignAddedAt: row.last_campaign_added_at,
        latestEvent: mapLatestEvent(row),
        store: mapLeadStore(row),
        insights: {
            annualRevenueText: row.annual_revenue_text,
            annualRevenueMin: row.annual_revenue_min,
            annualRevenueMax: row.annual_revenue_max,
            usesKlaviyo: row.uses_klaviyo,
            klaviyoPercent: row.klaviyo_percent,
            discoveryCallHeld: row.discovery_call_held,
            lastDiscoveryCallAt: row.last_discovery_call_at,
            source: row.insight_source,
            notes: row.insight_notes,
            attributes: row.insight_attributes || {}
        }
    };
}
