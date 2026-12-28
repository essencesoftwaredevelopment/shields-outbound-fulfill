/**
 * Find the LinkedIn profile of one specific person (the lead who replied), not
 * just the company's founder. The phone lookup only pays Enrow for a number
 * when this finds a profile it is confident is that person.
 *
 * Serper, cheapest query first, stopping at the first that returns profiles:
 *   1. "<full name>" <brand> site:linkedin.com/in
 *   2. "<full name>" <domain> linkedin
 *   3. <domain> founder linkedin   (also the only query when there's no name)
 * Then one OpenAI call picks the profile that is this person, or none. The
 * pick only counts when the model says both the name and the company match.
 *
 * Never throws: a failed search or model call is a miss ({ url: null }).
 */
import axios from 'axios';
import { OpenAI } from 'openai';
import { DEFAULT_FOUNDER_EXTRACT_MODEL } from './aiModels.js';

const SERPER_URL = 'https://google.serper.dev/search';
const MAX_CANDIDATES = 8;

const INSTRUCTIONS = `You match a person to their LinkedIn profile.
You get the person (name if known, work email, company domain) and LinkedIn search results.
Pick the profile most likely to be this person, or url null if none is.
name_matches: the profile's name is this person's (a nickname or missing last name is fine).
ties_to_company: the title or snippet names this company or brand, or the domain is the person's own name.
confidence is 0-1 that the url is this person. Paying for the wrong person's phone number is worse than finding nothing.`;

const SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['url', 'name_matches', 'ties_to_company', 'confidence', 'reason'],
    properties: {
        url: { type: ['string', 'null'] },
        name_matches: { type: 'boolean' },
        ties_to_company: { type: 'boolean' },
        confidence: { type: 'number' },
        reason: { type: 'string' }
    }
};

/** "acme-co.com" → "acme co": the brand words Google matches in titles. */
export function brandFromDomain(domain) {
    const host = String(domain || '').toLowerCase().replace(/^www\./, '');
    const stem = host.split('.')[0] || '';
    return stem.replace(/[-_]+/g, ' ').trim();
}

/**
 * @param {{ fullName?: string | null, domain: string }} person
 * @returns {string[]}
 */
export function buildLinkedinQueries({ fullName, domain }) {
    const name = String(fullName || '').replace(/["\s]+/g, ' ').trim();
    const queries = [];
    if (name) {
        queries.push(`"${name}" ${brandFromDomain(domain)} site:linkedin.com/in`);
        queries.push(`"${name}" ${domain} linkedin`);
    }
    queries.push(`${domain} founder linkedin`);
    return queries;
}

/** Organic hits that are person profiles, deduped by profile path. */
export function profileCandidates(organic) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(organic) ? organic : []) {
        const link = String(item?.link || '');
        const match = link.match(/linkedin\.com\/in\/([^/?#]+)/i);
        if (!match) continue;
        const key = match[1].toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ link, title: item?.title || '', snippet: item?.snippet || '' });
        if (out.length >= MAX_CANDIDATES) break;
    }
    return out;
}

async function serperSearch(query, serperKey) {
    const res = await axios.post(
        SERPER_URL,
        { q: query, num: 10, gl: 'us' },
        { headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' }, timeout: 15_000 }
    );
    return res.data?.organic || [];
}

async function pickProfile({ person, candidates, openaiKey, model }) {
    const openai = new OpenAI({ apiKey: openaiKey });
    const res = await openai.responses.create({
        model,
        instructions: INSTRUCTIONS,
        input: JSON.stringify({ person, results: candidates }),
        reasoning: { effort: 'low' },
        text: { format: { type: 'json_schema', name: 'linkedin_match', strict: true, schema: SCHEMA } }
    });
    return JSON.parse(res.output_text || '{}');
}

const defaultDeps = { serperSearch, pickProfile };

/**
 * @param {{
 *   fullName?: string | null,
 *   email?: string | null,
 *   companyDomain?: string | null,
 *   serperKey: string,
 *   openaiKey: string,
 *   model?: string | null,
 *   logger?: (msg: string) => void,
 *   deps?: Partial<typeof defaultDeps>
 * }} args
 * @returns {Promise<{ url: string | null, confidence: number, reason: string, query: string | null }>}
 */
export async function findPersonLinkedin({
    fullName,
    email,
    companyDomain,
    serperKey,
    openaiKey,
    model = null,
    logger = () => {},
    deps = {}
}) {
    const d = { ...defaultDeps, ...deps };
    const domain = String(companyDomain || '').trim().toLowerCase()
        || String(email || '').split('@')[1]?.trim().toLowerCase()
        || '';
    if (!domain || !serperKey || !openaiKey) {
        return { url: null, confidence: 0, reason: 'missing domain or API key', query: null };
    }

    let candidates = [];
    let query = null;
    for (const q of buildLinkedinQueries({ fullName, domain })) {
        try {
            candidates = profileCandidates(await d.serperSearch(q, serperKey));
        } catch (err) {
            logger(`Serper failed for ${q}: ${err?.message || err}`);
            candidates = [];
        }
        if (candidates.length) {
            query = q;
            break;
        }
    }
    if (!candidates.length) return { url: null, confidence: 0, reason: 'no LinkedIn profiles in search results', query: null };

    try {
        const picked = await d.pickProfile({
            person: { name: String(fullName || '').trim() || null, email: email || null, domain },
            candidates,
            openaiKey,
            model: model || DEFAULT_FOUNDER_EXTRACT_MODEL
        });
        // Both checks are required: a name alone is too often someone else.
        const verified = picked?.name_matches === true && picked?.ties_to_company === true;
        const url = verified && typeof picked?.url === 'string' && /linkedin\.com\/in\//i.test(picked.url) ? picked.url : null;
        if (!verified && picked?.url) {
            logger(`rejected ${picked.url}: name_matches=${picked.name_matches} ties_to_company=${picked.ties_to_company}`);
        }
        return {
            url,
            confidence: url ? Number(picked.confidence) || 0 : 0,
            reason: String(picked?.reason || ''),
            query
        };
    } catch (err) {
        logger(`LinkedIn pick failed: ${err?.message || err}`);
        return { url: null, confidence: 0, reason: `model error: ${err?.message || err}`, query };
    }
}
