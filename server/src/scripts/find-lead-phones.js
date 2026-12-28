/**
 * Find phone numbers for a list of leads (one-off, run locally).
 *
 *   1. Load the client's contacts for the emails in the CSV; leads that
 *      already have a phone are left alone.
 *   2. Research each remaining lead's own LinkedIn (name + domain via Serper,
 *      OpenAI picks the profile). Results are cached next to the CSV so
 *      --apply pays for exactly the profiles the dry run showed.
 *   3. --apply: Enrow phone search by LinkedIn only (40 credits each, found or
 *      not), saved on the contact, then the Close lead is created / topped up
 *      by the same sync the reply path uses.
 *
 * Without --apply nothing is billed by Enrow and nothing is written; the dry
 * run only spends Serper + OpenAI on the LinkedIn research.
 *
 * Usage:
 *   node src/scripts/find-lead-phones.js <emails.csv> --agency <id> --client <id> [--apply] [--refresh]
 *     --refresh  redo the LinkedIn research instead of reading the cache
 */

import fs from 'fs';
import { pool } from '../config/db.js';
import { getAgencySettings, apiKeysFromSettings, enrowPhoneLookupEnabled } from '../services/db/agencySettings.js';
import { founderExtractModelFromFeatures } from '../services/aiModels.js';
import { findPersonLinkedin } from '../services/linkedinPersonSearch.js';
import { findPhoneForContact, normalizeLinkedinProfileUrl } from '../services/phoneFinder.js';
import { syncCloseLeadForContact } from '../services/closeLeadSync.js';

const MIN_CONFIDENCE = 0.6;
const CREDITS_PER_SEARCH = 40;
const RESEARCH_CONCURRENCY = 4;
const ENROW_TIMEOUT_MS = 180_000;

function parseArgs(argv) {
    const out = { csv: null, agency: null, client: null, apply: false, refresh: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--apply') out.apply = true;
        else if (a === '--refresh') out.refresh = true;
        else if (a === '--agency') out.agency = argv[++i];
        else if (a === '--client') out.client = argv[++i];
        else if (!out.csv) out.csv = a;
    }
    if (!out.csv || !out.agency || !out.client) {
        console.error('Usage: node src/scripts/find-lead-phones.js <emails.csv> --agency <id> --client <id> [--apply] [--refresh]');
        process.exit(1);
    }
    return out;
}

/** Every email-looking cell in the CSV, lowercased and deduped. */
function readEmails(csvPath) {
    const text = fs.readFileSync(csvPath, 'utf8');
    const found = text.match(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
    return [...new Set(found.map((e) => e.toLowerCase()))];
}

async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    }));
    return results;
}

/** Already paid Enrow for this lead's LinkedIn profile, or a search is still open. */
function alreadySearchedByLinkedin(c) {
    return (c.phone_status === 'not_found' && c.phone_search_input === 'linkedin')
        || ((c.phone_status === 'pending' || c.phone_status === 'timeout') && c.phone_search_id);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const emails = readEmails(args.csv);
    const cachePath = `${args.csv}.linkedin.json`;
    const tag = '[find-lead-phones]';

    const settings = await getAgencySettings(args.agency);
    if (!enrowPhoneLookupEnabled(settings, args.client)) {
        throw new Error('Enrow phone lookup is not enabled for this agency/client (flag, enrowClients or enrow_key).');
    }
    const keys = apiKeysFromSettings(settings);

    const { rows: contacts } = await pool.query(
        `SELECT c.id, c.email, c.full_name, c.phone, c.phone_status, c.phone_search_input,
                c.phone_search_id, c.close_lead_id,
                co.domain_normalized AS company_domain,
                d.campaign_name, d.previous_lead_message
         FROM contacts c
         LEFT JOIN companies co ON co.id = c.company_id
         LEFT JOIN LATERAL (
             SELECT ic.name AS campaign_name, ad.previous_lead_message
             FROM interested_autoresponder_drafts ad
             LEFT JOIN instantly_campaigns ic ON ic.id = ad.campaign_id
             WHERE ad.contact_id = c.id
             ORDER BY ad.created_at DESC
             LIMIT 1
         ) d ON TRUE
         WHERE c.agency_id = $1 AND c.client_id = $2 AND LOWER(c.email) = ANY($3)
         ORDER BY c.email`,
        [args.agency, Number(args.client), emails]
    );

    const byEmail = new Map(contacts.map((c) => [c.email.toLowerCase(), c]));
    const missing = emails.filter((e) => !byEmail.has(e));
    const havePhone = contacts.filter((c) => String(c.phone || '').trim());
    const paidBefore = contacts.filter((c) => !String(c.phone || '').trim() && alreadySearchedByLinkedin(c));
    const todo = contacts.filter((c) => !String(c.phone || '').trim() && !alreadySearchedByLinkedin(c));

    console.log(`${tag} ${emails.length} emails · ${contacts.length} in client ${args.client} · ${havePhone.length} already have a phone · ${paidBefore.length} already searched by LinkedIn · ${todo.length} to research`);
    for (const e of missing) console.log(`${tag}   not in this client: ${e}`);
    for (const c of paidBefore) console.log(`${tag}   already searched by LinkedIn (${c.phone_status}): ${c.email}`);

    // LinkedIn research, cached per contact id.
    const cache = !args.refresh && fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : {};
    await mapLimit(todo, RESEARCH_CONCURRENCY, async (c) => {
        if (cache[c.id]) return;
        cache[c.id] = await findPersonLinkedin({
            fullName: c.full_name,
            email: c.email,
            companyDomain: c.company_domain,
            serperKey: keys.serper,
            openaiKey: keys.openai,
            model: founderExtractModelFromFeatures(settings?.features),
            logger: (m) => console.log(`${tag}   ${c.email}: ${m}`)
        });
        fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2));
    });

    const confident = [];
    console.log(`\n${tag} LinkedIn research (cached in ${cachePath}):`);
    for (const c of todo) {
        const m = cache[c.id] || {};
        const url = normalizeLinkedinProfileUrl(m.url);
        const ok = url && (m.confidence || 0) >= MIN_CONFIDENCE;
        if (ok) confident.push({ contact: c, url });
        console.log(`  ${ok ? '✓' : '·'} ${c.email.padEnd(40)} ${(c.full_name || '-').padEnd(24)} ${url || '-'}  ${(m.confidence ?? 0).toFixed(2)}  ${m.reason || ''}`);
    }
    console.log(`\n${tag} ${confident.length}/${todo.length} with a confident LinkedIn → ${confident.length} Enrow searches ≈ ${confident.length * CREDITS_PER_SEARCH} credits`);

    if (!args.apply) {
        console.log(`${tag} dry run — nothing billed or written. Re-run with --apply to search Enrow and update Close.`);
        return;
    }

    const tally = {};
    for (const { contact: c, url } of confident) {
        // A name + domain miss isn't final any more: the LinkedIn search is a different (and far better) input.
        if (c.phone_status === 'not_found' && c.phone_search_input === 'name') {
            await pool.query(
                `UPDATE contacts SET phone_status = NULL, phone_search_id = NULL, updated_at = NOW()
                 WHERE id = $1 AND phone_status = 'not_found' AND phone_search_input = 'name'`,
                [c.id]
            );
        }
        const phone = await findPhoneForContact({
            agencyId: args.agency,
            contactId: c.id,
            clientId: args.client,
            linkedinUrl: url,
            timeoutMs: ENROW_TIMEOUT_MS,
            logger: () => {}
        });
        tally[phone.status] = (tally[phone.status] || 0) + 1;

        let close = null;
        if (phone.status === 'found') {
            close = await syncCloseLeadForContact({
                agencyId: args.agency,
                contactId: c.id,
                clientId: args.client,
                campaignName: c.campaign_name,
                replyText: c.previous_lead_message,
                logger: () => {}
            });
        }
        console.log(`${tag} ${c.email} → ${phone.status}${phone.number ? ` ${phone.number}` : ''}${phone.reason ? ` (${phone.reason})` : ''}${close ? ` · Close ${close.status}${close.url ? ` ${close.url}` : ''}${close.reason ? ` (${close.reason})` : ''}` : ''}`);

        if (phone.reason === 'ENROW_CREDIT_EXHAUSTED') {
            console.log(`${tag} Enrow is out of credits — stopping.`);
            break;
        }
    }
    console.log(`${tag} done`, tally);
}

main()
    .catch((error) => {
        console.error('[find-lead-phones] failed:', error);
        process.exitCode = 1;
    })
    .finally(() => pool.end());
