import test from 'node:test';
import assert from 'node:assert/strict';
import {
    draftStillWantedSql,
    plainTextToHtml,
    cancelNonInterestedAutoResponderDrafts,
    cancelStalePendingReviewDraftsForClient,
    isEligiblePostAutoresponderReplyCategory,
    leadReplyMessageAsksOrEngages,
    resolveInstantlyReplySubject,
    humanizeDomainAsCompanyName,
    buildActiveFungiStoryUrl,
    applyActiveFungiStoryUrlToTemplateVars,
    normalizeRegenerateInstructions,
    prependPriorityInstructions,
    resolveLeadWebsite,
    applyReplyLinkPlaceholders,
    withAuditUrlVars,
    buildVulcanShoppingAuditUrl,
    campaignUsesEssenceStorePreview,
    resolveReplyPreviewBehavior,
    essenceStorePreviewToolDefinition,
    draftAuditUrl,
    stripForeignAuditLinks,
    ESSENCE_STORE_PREVIEW_TOOL_NAME
} from '../interestedAutoResponder.js';

test('automatic draft cancellation queries preserve reply-agent review events', async () => {
    const calls = [];
    const db = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; } };
    await cancelNonInterestedAutoResponderDrafts(db, 123, 456);
    await cancelStalePendingReviewDraftsForClient(db, 789);
    assert.equal(calls.length, 2);
    for (const { sql, params } of calls) {
        assert.match(sql, /AND cl\.id = d\.client_id/);
        assert.ok(sql.includes(`NOT ${draftStillWantedSql(`$${params.length}`)}`));
        assert.ok(params.at(-1).includes('reply_agent_needs_action'));
        assert.ok(!params.at(-1).includes('lead_not_interested'));
    }
});

test('isEligiblePostAutoresponderReplyCategory accepts positive and neutral while interested', () => {
    assert.equal(isEligiblePostAutoresponderReplyCategory('positive', 1), true);
    assert.equal(isEligiblePostAutoresponderReplyCategory('neutral', 1), true);
    assert.equal(isEligiblePostAutoresponderReplyCategory('other', 1), true);
});

test('isEligiblePostAutoresponderReplyCategory rejects negative or non-interested leads', () => {
    assert.equal(isEligiblePostAutoresponderReplyCategory('negative', 1), false);
    assert.equal(isEligiblePostAutoresponderReplyCategory('positive', -1), false);
    assert.equal(isEligiblePostAutoresponderReplyCategory('positive', null), false);
});

test('isEligiblePostAutoresponderReplyCategory accepts only the client\'s own warm follow-up status', () => {
    assert.equal(isEligiblePostAutoresponderReplyCategory('other', 51, 51), true);
    assert.equal(isEligiblePostAutoresponderReplyCategory('other', 51, '51'), true);
    assert.equal(isEligiblePostAutoresponderReplyCategory('negative', 51, 51), false);
    assert.equal(isEligiblePostAutoresponderReplyCategory('other', 51, null), false);
    assert.equal(isEligiblePostAutoresponderReplyCategory('other', 51, 60), false);
    assert.equal(isEligiblePostAutoresponderReplyCategory('other', null, null), false);
    for (const status of [-2, -1, 0, 2, 3, 4, null]) {
        assert.equal(isEligiblePostAutoresponderReplyCategory('other', status, 51), false, String(status));
    }
});

test('plainTextToHtml leaves punctuation after a URL outside the link', () => {
    const link = (url) => `<a href="${url}" style="color:#2563eb;">${url}</a>`;
    assert.ok(plainTextToHtml('See https://example.com, and more').includes(`See ${link('https://example.com')}, and more`));
    for (const mark of ['.', ')', '?', '!']) {
        assert.ok(plainTextToHtml(`See https://example.com/a${mark}`).includes(`${link('https://example.com/a')}${mark}</p>`), mark);
    }
    assert.ok(plainTextToHtml('https://example.com/?a=1&b=2').includes(link('https://example.com/?a=1&amp;b=2')));
    assert.ok(plainTextToHtml('"https://example.com"').includes(`&quot;${link('https://example.com')}&quot;`));
    assert.ok(plainTextToHtml('a <b>\nhttps://example.com').includes(`a &lt;b&gt;<br>${link('https://example.com')}`));
});

test('leadReplyMessageAsksOrEngages detects questions and substantive follow-ups', () => {
    const billFollowUp = [
        'She will not be on the call. We get these at least 30 times per week for',
        'every aspect of marketing. I cannot get her involved in this until I have',
        'an idea what it does then she decides if we wants a follow up'
    ].join('\n');

    assert.equal(leadReplyMessageAsksOrEngages('Can you send more details?'), true);
    assert.equal(leadReplyMessageAsksOrEngages(billFollowUp), true);
    assert.equal(leadReplyMessageAsksOrEngages('Thanks!'), false);
    assert.equal(leadReplyMessageAsksOrEngages('ok'), false);
});

test('resolveInstantlyReplySubject always returns a non-empty subject for Instantly', () => {
    assert.equal(resolveInstantlyReplySubject('Re: Demo request'), 'Re: Demo request');
    assert.equal(resolveInstantlyReplySubject('  '), 'Re:');
    assert.equal(resolveInstantlyReplySubject(null), 'Re:');
});

test('humanizeDomainAsCompanyName turns a domain into a display label', () => {
    assert.equal(humanizeDomainAsCompanyName('wildorchard.com'), 'Wildorchard');
    assert.equal(humanizeDomainAsCompanyName('naked-sundays.com'), 'Naked Sundays');
    assert.equal(humanizeDomainAsCompanyName(null), '');
});

test('buildActiveFungiStoryUrl fills name, company, and favicon logo', () => {
    const url = new URL(buildActiveFungiStoryUrl({
        name: 'Jason',
        company: 'Merged',
        domain: 'merged.ca'
    }));
    assert.equal(url.origin + url.pathname, 'https://active-fungi.vercel.app/');
    assert.equal(url.searchParams.get('name'), 'Jason');
    assert.equal(url.searchParams.get('company'), 'Merged');
    assert.equal(
        url.searchParams.get('logo'),
        'https://www.google.com/s2/favicons?domain=merged.ca&sz=128'
    );
    assert.equal(url.searchParams.get('goal'), null);
    assert.equal(url.searchParams.get('cta'), null);
});

test('buildActiveFungiStoryUrl humanizes company from domain and accepts goal', () => {
    const url = new URL(buildActiveFungiStoryUrl({
        name: 'Erin',
        domain: 'maulirituals.com',
        goal: 'focus'
    }));
    assert.equal(url.searchParams.get('company'), 'Maulirituals');
    assert.equal(url.searchParams.get('goal'), 'focus');
});

test('applyActiveFungiStoryUrlToTemplateVars adds story_url from template fields', () => {
    const vars = applyActiveFungiStoryUrlToTemplateVars(
        { first_name: 'Jason', companyName: 'Merged', company_domain: 'merged.ca' },
        {}
    );
    assert.match(vars.story_url, /^https:\/\/active-fungi\.vercel\.app\/\?/);
    assert.match(vars.story_url, /name=Jason/);
    assert.match(vars.story_url, /company=Merged/);
});

test('normalizeRegenerateInstructions trims, drops blanks, and caps length', () => {
    assert.equal(normalizeRegenerateInstructions('  keep it shorter  '), 'keep it shorter');
    assert.equal(normalizeRegenerateInstructions('   '), null);
    assert.equal(normalizeRegenerateInstructions(null), null);
    const long = 'x'.repeat(5000);
    assert.equal(normalizeRegenerateInstructions(long)?.length, 4000);
});

test('prependPriorityInstructions puts reviewer notes above the campaign system prompt', () => {
    const result = prependPriorityInstructions('Be a helpful sales assistant.', 'Keep it under 80 words.');
    assert.match(result, /^HIGHEST PRIORITY/);
    assert.ok(result.indexOf('Keep it under 80 words.') < result.indexOf('Be a helpful sales assistant.'));
    assert.equal(
        prependPriorityInstructions('Be a helpful sales assistant.', '   '),
        'Be a helpful sales assistant.'
    );
});

test('resolveLeadWebsite prefers company domain then falls back to email domain', () => {
    assert.deepEqual(
        resolveLeadWebsite('wildorchard.com', 'erin@gmail.com'),
        { domain: 'wildorchard.com', url: 'https://wildorchard.com' }
    );
    assert.deepEqual(
        resolveLeadWebsite(null, 'jason@merged.ca'),
        { domain: 'merged.ca', url: 'https://merged.ca' }
    );
    assert.deepEqual(
        resolveLeadWebsite('https://www.naked-sundays.com/about', 'x@example.com'),
        { domain: 'naked-sundays.com', url: 'https://naked-sundays.com' }
    );
    assert.deepEqual(resolveLeadWebsite(null, 'not-an-email'), { domain: null, url: null });
});

test('applyReplyLinkPlaceholders swaps AUDIT_URL tokens for the real audit href', () => {
    const auditUrl = 'https://vulcan-shopping-audit.vercel.app/?domain=tenfoldfairtrade.com';
    const html = '<p>Hi Martha, sure, here it is: <a href="[AUDIT_URL]">take a look</a></p>';
    assert.equal(
        applyReplyLinkPlaceholders(html, { auditUrl }),
        '<p>Hi Martha, sure, here it is: <a href="https://vulcan-shopping-audit.vercel.app/?domain=tenfoldfairtrade.com">take a look</a></p>'
    );
    assert.equal(
        applyReplyLinkPlaceholders('<a href="AUDIT_URL">take a look</a>', { auditUrl }),
        `<a href="${auditUrl}">take a look</a>`
    );
    assert.equal(
        applyReplyLinkPlaceholders(
            '<a href="https://shields-outbound-fulfill.vercel.app/interested-autoresponder/[AUDIT_URL]">take a look</a>',
            { auditUrl }
        ),
        `<a href="${auditUrl}">take a look</a>`
    );
    assert.equal(applyReplyLinkPlaceholders(html, {}), html);
    assert.equal(applyReplyLinkPlaceholders(html, { auditUrl: '' }), html);
    assert.equal(
        applyReplyLinkPlaceholders('<p><a href="">take a look</a></p>', { auditUrl }),
        `<p><a href="${auditUrl}">take a look</a></p>`
    );
    const essencePreview = 'https://essence-ai.app/preview-popup?domain=nomad.coffee';
    assert.equal(
        applyReplyLinkPlaceholders('<a href="PREVIEW_URL">Take a look here</a>', { auditUrl: essencePreview }),
        `<a href="${essencePreview}">Take a look here</a>`
    );
});

test('applyReplyLinkPlaceholders leaves real vulcan audit links untouched', () => {
    const auditUrl = 'https://vulcan-shopping-audit.vercel.app/?domain=voomcart.com';
    const html = `<a href="${auditUrl}">take a look</a>`;
    assert.equal(applyReplyLinkPlaceholders(html, { auditUrl }), html);
});

test('withAuditUrlVars adds audit_url for {{audit_url}} prompt substitution', () => {
    assert.deepEqual(
        withAuditUrlVars({ first_name: 'Martha' }, 'https://vulcan-shopping-audit.vercel.app/?domain=tenfoldfairtrade.com'),
        {
            first_name: 'Martha',
            audit_url: 'https://vulcan-shopping-audit.vercel.app/?domain=tenfoldfairtrade.com'
        }
    );
    assert.deepEqual(withAuditUrlVars({ first_name: 'Martha' }, null), { first_name: 'Martha' });
});

test('campaignUsesEssenceStorePreview is opt-in via PREVIEW_URL or campaign name', () => {
    assert.equal(
        campaignUsesEssenceStorePreview({
            campaignName: 'ESSENCE AI Email Generation',
            systemPrompt: 'Send PREVIEW_URL only if they ask to see it first.'
        }),
        true
    );
    assert.equal(
        campaignUsesEssenceStorePreview({
            campaignName: 'ESSENCE AI Email Generation',
            systemPrompt: 'Book a call. No preview placeholder.'
        }),
        true
    );
    assert.equal(
        campaignUsesEssenceStorePreview({
            campaignName: 'Cut Klaviyo Bill',
            systemPrompt: 'Default CTA is Calendly. Use PREFILLED_CALENDLY_URL. No store preview.'
        }),
        false
    );
    assert.equal(
        campaignUsesEssenceStorePreview({
            campaignName: 'Cut Klaviyo Bill',
            systemPrompt: 'https://calendly.com/essencesoftwaredevelopment/essence-retention-meeting'
        }),
        false
    );
});

test('resolveReplyPreviewBehavior skips up-front store preview except Vulcan', () => {
    const essenceSettings = { shoppingAuditReply: false, useActiveFungiStoryUrl: false, skipPopupPreview: false };
    const klaviyo = resolveReplyPreviewBehavior({
        settings: essenceSettings,
        campaignName: 'Cut Klaviyo Bill',
        systemPrompt: 'Use PREFILLED_CALENDLY_URL as the only CTA.'
    });
    assert.equal(klaviyo.skipPopupPreview, true);
    assert.equal(klaviyo.systemPromptOwnsCta, true);
    assert.equal(klaviyo.usesEssenceStorePreview, false);
    assert.equal(klaviyo.canGenerateEssenceStorePreview, false);

    const essenceAi = resolveReplyPreviewBehavior({
        settings: essenceSettings,
        campaignName: 'ESSENCE AI Email Generation',
        systemPrompt: 'Optional CTA: PREVIEW_URL'
    });
    assert.equal(essenceAi.skipPopupPreview, true);
    assert.equal(essenceAi.systemPromptOwnsCta, true);
    assert.equal(essenceAi.usesEssenceStorePreview, true);
    assert.equal(essenceAi.canGenerateEssenceStorePreview, true);

    const vulcan = resolveReplyPreviewBehavior({
        settings: { shoppingAuditReply: true, useActiveFungiStoryUrl: false, skipPopupPreview: false },
        campaignName: 'General Ads',
        systemPrompt: 'Use AUDIT_URL from the user message.'
    });
    assert.equal(vulcan.skipPopupPreview, false);
    assert.equal(vulcan.systemPromptOwnsCta, false);
    assert.equal(vulcan.useShoppingAuditReply, true);
    assert.equal(vulcan.canGenerateEssenceStorePreview, false);
});

test('essenceStorePreviewToolDefinition exposes generate_store_preview', () => {
    const tool = essenceStorePreviewToolDefinition();
    assert.equal(tool.type, 'function');
    assert.equal(tool.function.name, ESSENCE_STORE_PREVIEW_TOOL_NAME);
    assert.equal(ESSENCE_STORE_PREVIEW_TOOL_NAME, 'generate_store_preview');
    assert.match(tool.function.description, /only when the campaign system prompt says the preview is the right CTA/i);
});

test('buildVulcanShoppingAuditUrl matches the public audit page', () => {
    assert.equal(
        buildVulcanShoppingAuditUrl('tenfoldfairtrade.com'),
        'https://vulcan-shopping-audit.vercel.app/?domain=tenfoldfairtrade.com'
    );
    assert.equal(buildVulcanShoppingAuditUrl('not a domain'), null);
});


test('draftAuditUrl only builds the Vulcan URL for shopping-audit agencies', () => {
    const vulcanDraft = {
        agency_shopping_audit_reply: true,
        company_domain: 'snydergolfusa.com',
        lead_email: 'andreas@snydergolfusa.com'
    };
    assert.equal(
        draftAuditUrl(vulcanDraft),
        'https://vulcan-shopping-audit.vercel.app/?domain=snydergolfusa.com'
    );

    // Essence Retention shares no audit flag — it must never get the audit link,
    // which is what put a shopping-audit URL into a retention reply.
    const retentionDraft = {
        agency_shopping_audit_reply: false,
        company_domain: 'maddleboards.com',
        lead_email: 'julien@maddleboards.com'
    };
    assert.equal(draftAuditUrl(retentionDraft), null);
    assert.equal(draftAuditUrl({ company_domain: 'maddleboards.com' }), null);
    assert.equal(draftAuditUrl(null), null);
});

test('a non-audit draft with an empty href is never filled with the audit URL', () => {
    const draft = {
        agency_shopping_audit_reply: false,
        company_domain: 'maddleboards.com',
        lead_email: 'julien@maddleboards.com'
    };
    const html = '<p>Our founder can walk you through it. <a href="">Book a time here</a>.</p>';
    const out = applyReplyLinkPlaceholders(html, { auditUrl: draftAuditUrl(draft) });
    assert.equal(out, html);
    assert.ok(!/vulcan-shopping-audit/.test(out));
});

test('stripForeignAuditLinks swaps a stale audit link for the booking URL', () => {
    const html = '<p><a href="https://vulcan-shopping-audit.vercel.app/?domain=maddleboards.com">'
        + 'Book a time here</a></p>';
    const booking = 'https://essenceretention.com/booking?firstname=Julien';
    assert.equal(
        stripForeignAuditLinks(html, { fallbackUrl: booking }),
        `<p><a href="${booking}">Book a time here</a></p>`
    );
});

test('stripForeignAuditLinks unwraps the anchor when there is no fallback URL', () => {
    const html = '<p>Sure — <a href="https://vulcan-shopping-audit.vercel.app/?domain=x.com">'
        + 'Book a time here</a>.</p>';
    assert.equal(stripForeignAuditLinks(html), '<p>Sure — Book a time here.</p>');
});

test('stripForeignAuditLinks leaves clean copy untouched', () => {
    const html = '<p><a href="https://essenceretention.com/booking">Book a time here</a></p>';
    assert.equal(stripForeignAuditLinks(html, { fallbackUrl: null }), html);
    assert.equal(stripForeignAuditLinks('', {}), '');
    assert.equal(stripForeignAuditLinks(null, {}), '');
});
