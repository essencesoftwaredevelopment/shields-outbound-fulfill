/**
 * Site openers (features.siteOpeners): a first line written from the store's own website, tried
 * in order until one passes the checks:
 *   1. the about page (found from the homepage's links)
 *   2. the homepage (headline, featured products, copy)
 *   3. /products.json
 * No line from any tier → 'invalid', which leaves the lead without a first line, as before.
 *
 * A bare domain that does not connect is tried again on www.
 * Pages are plain GETs (no JavaScript run). The Dec 2026 fetch spike measured ~93% usable
 * homepages and ~53% about pages at 50–100 in flight per instance; keep concurrency modest.
 */
import OpenAI from 'openai';
import { parseHomepage, parseAboutPage, productsText, findAboutUrl, factsText, homepageText } from './parse.js';
import { SYSTEM_PROMPT, REMINDER, RESPONSE_FORMAT } from './prompt.js';
import { checkLine } from './checks.js';
import { isOpenAiCreditsError } from '../../openaiCredits.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 3_000_000;
// Below this much page text a tier is skipped without calling the model.
const MIN_ABOUT_CHARS = 150;
const MIN_HOMEPAGE_CHARS = 100;

export const SITE_OPENER_CONCURRENCY = Math.max(1, parseInt(process.env.SITE_OPENER_CONCURRENCY || '20', 10));

async function get(url, accept) {
    try {
        const res = await fetch(url, {
            headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-US,en;q=0.9' },
            redirect: 'follow',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (!res.ok) {
            res.body?.cancel().catch(() => {});
            return { status: res.status, url: res.url, body: '' };
        }
        const body = await res.text();
        return { status: res.status, url: res.url, body: body.length > MAX_BODY_BYTES ? body.slice(0, MAX_BODY_BYTES) : body };
    } catch (err) {
        return { status: err?.name === 'TimeoutError' ? 'timeout' : 'error', body: '' };
    }
}

/** Em dashes become commas: " — " and "—" alike. */
const dashToComma = (line) => line.replace(/\s*—\s*/g, ', ').replace(/ ,/g, ',');

function effortFor(model) {
    return /^gpt-6-luna/.test(model) ? 'none' : 'low';
}

/**
 * @returns {(domain: string) => Promise<{ line: string|null, tier: string|null, detail: string|null, tried: string[], statuses: object }>}
 */
export function createSiteOpener({ apiKey, model, log, usage }) {
    const openai = new OpenAI({ apiKey });
    const reasoningEffort = effortFor(model);

    const generate = async (context, attempt = 0) => {
        try {
            const completion = await openai.chat.completions.create({
                model,
                reasoning_effort: reasoningEffort,
                messages: [
                    { role: 'system', content: SYSTEM_PROMPT },
                    { role: 'user', content: `${context}\n\n${REMINDER}` }
                ],
                response_format: RESPONSE_FORMAT
            });
            usage.input += completion.usage?.prompt_tokens || 0;
            usage.output += completion.usage?.completion_tokens || 0;
            usage.calls += 1;
            return JSON.parse(completion.choices?.[0]?.message?.content || 'null');
        } catch (err) {
            if (isOpenAiCreditsError(err)) throw err;
            const status = Number(err?.status || 0);
            if ((status === 429 || status >= 500) && attempt < 3) {
                await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt + Math.random() * 500));
                return generate(context, attempt + 1);
            }
            throw err;
        }
    };

    /** One tier: a line that passes the checks, or null. */
    const tryTier = async (domain, tier, text, tried) => {
        tried.push(tier);
        const out = await generate(`Store: ${domain}\n\n${text}`);
        const raw = typeof out?.opening_line === 'string' ? out.opening_line.trim() : '';
        if (!raw) return null;
        const line = dashToComma(raw);
        const failures = checkLine(line);
        if (failures.length) {
            log?.(`Site opener ${domain} [${tier}] rejected (${failures.join(', ')}): ${line}`);
            return null;
        }
        return { line, detail: out.detail || null };
    };

    return async function siteOpener(domain) {
        const tried = [];
        const statuses = {};
        let host = domain;
        let home = await get(`https://${host}/`, 'text/html');
        statuses.home = home.status;
        // Some live stores only work on www: the bare domain has no DNS record or no
        // certificate, so it fails before it could redirect there.
        if (home.status === 'error' && !domain.startsWith('www.')) {
            const www = await get(`https://www.${domain}/`, 'text/html');
            statuses.wwwHome = www.status;
            if (www.status !== 'error') {
                host = `www.${domain}`;
                home = www;
            }
        }
        const parsedHome = home.body ? parseHomepage(home.body) : null;
        const facts = factsText(parsedHome?.facts);
        const withFacts = (section) => [facts, section].filter(Boolean).join('\n\n');

        // 1. About page
        const aboutUrl = home.body ? findAboutUrl(home.body, home.url || `https://${host}/`) : null;
        if (aboutUrl) {
            const about = await get(aboutUrl, 'text/html');
            statuses.about = about.status;
            const aboutText = about.body ? parseAboutPage(about.body).text : '';
            if (aboutText.length >= MIN_ABOUT_CHARS) {
                const hit = await tryTier(domain, 'about', withFacts(`## About page\n${aboutText}`), tried);
                if (hit) return { ...hit, tier: 'about', tried, statuses };
            }
        }

        // 2. Homepage
        const homeText = homepageText(parsedHome);
        if (homeText.length >= MIN_HOMEPAGE_CHARS) {
            const hit = await tryTier(domain, 'homepage', withFacts(`## Homepage\n${homeText}`), tried);
            if (hit) return { ...hit, tier: 'homepage', tried, statuses };
        }

        // 3. Shopify products
        const products = await get(`https://${host}/products.json?limit=12`, 'application/json');
        statuses.products = products.status;
        const prodText = products.body ? productsText(products.body).text : '';
        if (prodText) {
            const hit = await tryTier(domain, 'products', withFacts(`## Products\n${prodText}`), tried);
            if (hit) return { ...hit, tier: 'products', tried, statuses };
        }

        return { line: null, detail: null, tier: null, tried, statuses };
    };
}
