/**
 * Store qualification: is this domain a direct-to-consumer online store worth
 * spending founder, email and verification lookups on?
 *
 * One store → about 500 characters of signals → one Decisions API predicate.
 * The signals come from the first source that answers:
 *   1. /products.json   (Shopify's public product feed)
 *   2. the homepage     (plain GET, parsed in code)
 *   3. Context.dev      (homepage scraped as markdown; needs the agency's key)
 * A store none of them can read is "unknown" (an error), never "not qualified".
 * The one verdict made without the model: a storefront its platform has closed.
 *
 * 429s from a store are retried with backoff (Retry-After when the store sends
 * it). The Dec 2026 fetch spike showed blocks arrive per egress IP when one
 * instance fetches hundreds of stores at once, so callers keep concurrency low.
 */
import { parseHomepage, copyLines, fit } from './personalization/siteOpener/parse.js';
import { scrapeMarkdown } from './metaAds.js';
import { DECISIONS_URL, DECISIONS_MODEL, parseDecisionsResponse } from './founderGrounding.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 3_000_000;
const PRODUCT_SAMPLE = 12;

/** Extra tries after a 429, and the longest single wait. */
const MAX_429_RETRIES = 3;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 20_000;

/** What the predicate sees, in characters (the store line is extra). */
export const SIGNAL_BUDGET = 500;
/** A homepage with less than this to say goes to the next source. */
const MIN_HOMEPAGE_SIGNAL_CHARS = 80;

/** Homepage answers that mean the platform shut the store: judged closed without asking the model. */
const CLOSED_STATUSES = new Set([402, 423]);
/** Homepage answers worth a Context.dev try (blocked, or too slow for a plain GET). */
const SCRAPE_STATUSES = new Set([403, 429, 430, 'timeout']);

const CONTEXT_DEV_WAIT_MS = 3_000;
const DECISIONS_TIMEOUT_MS = 20_000;
const DECISIONS_MAX_ATTEMPTS = 3;

export const QUALIFY_QUESTION = 'is_dtc_ecommerce_store';
export const QUALIFY_PREDICATE = `Is this an online store whose main business is selling products directly to consumers (direct-to-consumer e-commerce)? True when shoppers can buy the store's products on the site. False when the site mainly sells to businesses or wholesale buyers, mainly offers services, bookings, software, courses or content, or is not really trading: a placeholder, password-locked, parked or empty store, or one whose products are only tests, samples or filler.`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (ms) => ms + Math.floor(Math.random() * 500);
const squeeze = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const cut = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** Wait before retry number `attempt` (0-based): the store's Retry-After, else 2s, 4s, 8s. */
export function backoffMs(attempt, retryAfterHeader) {
    const seconds = Number.parseInt(retryAfterHeader, 10);
    const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : BACKOFF_BASE_MS * 2 ** attempt;
    return Math.min(wait, BACKOFF_MAX_MS);
}

async function getOnce(url, accept) {
    try {
        const res = await fetch(url, {
            headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-US,en;q=0.9' },
            redirect: 'follow',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (!res.ok) {
            res.body?.cancel().catch(() => {});
            return { status: res.status, url: res.url, body: '', retryAfter: res.headers.get('retry-after') };
        }
        const body = await res.text();
        return { status: res.status, url: res.url, body: body.length > MAX_BODY_BYTES ? body.slice(0, MAX_BODY_BYTES) : body };
    } catch (err) {
        return { status: err?.name === 'TimeoutError' ? 'timeout' : 'error', url, body: '' };
    }
}

/** GET that waits and retries on 429. `tally.rateLimited` counts every 429 seen. */
async function getWithBackoff(url, accept, tally) {
    for (let attempt = 0; ; attempt += 1) {
        const res = await getOnce(url, accept);
        if (res.status !== 429) return res;
        tally.rateLimited += 1;
        if (attempt >= MAX_429_RETRIES) return res;
        await sleep(jitter(backoffMs(attempt, res.retryAfter)));
    }
}

/** Join labelled lines, never past the budget; the last line that fits is cut to fit. */
function pack(lines) {
    let out = '';
    for (const line of lines.filter(Boolean)) {
        const room = SIGNAL_BUDGET - out.length - (out ? 1 : 0);
        if (room < 20) break;
        out += `${out ? '\n' : ''}${cut(line, room)}`;
    }
    return out;
}

/** "a; b; c" from as many items as fit in `max` characters. */
function joinWithin(items, max, each = 60) {
    let out = '';
    for (const item of items) {
        const next = cut(squeeze(item), each);
        if (!next) continue;
        if (out.length + next.length + 2 > max) break;
        out += `${out ? '; ' : ''}${next}`;
    }
    return out;
}

/**
 * /products.json → signals, or null when it is not a product feed with at
 * least one product (not Shopify, feed switched off, empty store, HTML page).
 */
export function signalsFromProducts(json) {
    let items;
    try {
        items = JSON.parse(json)?.products;
    } catch {
        return null;
    }
    if (!Array.isArray(items) || !items.length) return null;

    const variants = items.flatMap((p) => p.variants || []);
    const prices = variants.map((v) => Number(v.price)).filter((n) => n > 0);
    const priceText = !prices.length
        ? 'no prices set'
        : Math.min(...prices) === Math.max(...prices)
            ? `price ${prices[0]}`
            : `prices ${Math.min(...prices)} to ${Math.max(...prices)}`;
    const shipped = variants.some((v) => v.requires_shipping === true);
    const inStock = variants.some((v) => v.available === true);
    const vendors = [...new Set(items.map((p) => squeeze(p.vendor)).filter(Boolean))];
    const types = [...new Set(items.map((p) => squeeze(p.product_type)).filter(Boolean))];
    const count = items.length >= PRODUCT_SAMPLE ? `${PRODUCT_SAMPLE} or more` : String(items.length);

    return pack([
        'Source: Shopify product feed',
        `Products: ${count} listed, ${priceText}, ${shipped ? 'shipped physical goods' : 'nothing needs shipping (digital or service)'}, ${inStock ? 'in stock' : 'none in stock'}`,
        vendors.length ? `Brands: ${vendors.length} (${joinWithin(vendors, 60, 30)})` : null,
        types.length ? `Product types: ${joinWithin(types, 90, 30)}` : null,
        `Titles: ${joinWithin(items.map((p) => p.title), 260)}`
    ]);
}

const WHOLESALE_RE = /\b(wholesale|b2b|distributors?|trade (account|pricing|program)|bulk orders?|request a quote|get a quote|minimum order)\b/i;
const SERVICE_RE = /\b(book (a|an|now|online|your)|appointments?|schedule (a|your) (call|demo|consultation)|free consultation|request a demo|our services)\b/i;
const CART_RE = /\b(add to (cart|bag|basket)|\/cart\b|checkout)\b/i;
const PRICE_RE = /[$€£]\s?\d|\d\s?(usd|eur|gbp)\b/i;

function platformOf(html) {
    if (/cdn\.shopify\.com|Shopify\.theme|myshopify\.com/i.test(html)) return 'Shopify';
    if (/woocommerce/i.test(html)) return 'WooCommerce';
    if (/bigcommerce/i.test(html)) return 'BigCommerce';
    if (/squarespace/i.test(html)) return 'Squarespace';
    if (/wixstatic\.com|wix\.com/i.test(html)) return 'Wix';
    return null;
}

/** Yes/no facts read by pattern, so they survive however little copy fits. */
function checksLine({ platform, cart, productLinks, prices, wholesale, service, locked }) {
    return `Checks: ${[
        platform ? `built on ${platform}` : 'store platform not recognised',
        locked ? 'storefront is password-locked' : null,
        `cart or checkout ${cart ? 'present' : 'not found'}`,
        `${productLinks} product links`,
        `prices ${prices ? 'shown' : 'not shown'}`,
        wholesale ? 'wholesale or B2B wording present' : null,
        service ? 'booking or services wording present' : null
    ].filter(Boolean).join(', ')}`;
}

/**
 * Homepage HTML → signals, or null when the page says too little to judge
 * (blank shell that needs JavaScript, error page).
 *
 * @param {string} html
 * @param {string} [finalUrl] where the request ended up after redirects
 */
export function signalsFromHomepage(html, finalUrl = '') {
    const raw = String(html || '');
    if (!raw) return null;
    const home = parseHomepage(raw);
    const locked = /\/password\/?$/i.test(String(finalUrl).split('?')[0]);
    const productLinks = (raw.match(/href="[^"]*\/products\/[^"]+"/gi) || []).length;
    const said = [home.facts?.description, home.headline, home.featured?.join(' '), home.text].filter(Boolean).join(' ');
    if (!locked && said.length < MIN_HOMEPAGE_SIGNAL_CHARS) return null;

    return pack([
        'Source: homepage',
        checksLine({
            platform: platformOf(raw),
            cart: CART_RE.test(raw),
            productLinks,
            prices: PRICE_RE.test(raw),
            wholesale: WHOLESALE_RE.test(said),
            service: SERVICE_RE.test(said),
            locked
        }),
        home.facts?.name ? `Name: ${cut(home.facts.name, 60)}` : null,
        home.facts?.description ? `Description: ${cut(home.facts.description, 160)}` : null,
        home.headline ? `Headline: ${cut(home.headline, 80)}` : null,
        home.featured?.length ? `Featured products: ${joinWithin(home.featured, 120, 40)}` : null,
        home.text ? `Copy: ${squeeze(home.text.replace(/^#+\s*/gm, ''))}` : null
    ]);
}

/** Context.dev markdown of the homepage → signals, or null when it says too little. */
export function signalsFromMarkdown(markdown) {
    const raw = String(markdown || '');
    if (!raw.trim()) return null;
    const productLinks = (raw.match(/\]\([^)]*\/products\/[^)]+\)/gi) || []).length;
    // Images go, links keep their words, then the same copy filter the site opener uses.
    const text = raw.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const copy = copyLines(text.split('\n').map((l) => l.replace(/[*_`>|]/g, ' ').replace(/\s+/g, ' ').trim()));
    const body = fit(copy, 1200);
    if (body.length < MIN_HOMEPAGE_SIGNAL_CHARS) return null;
    const headline = copy.find((l) => l.startsWith('#'))?.replace(/^#+\s*/, '') || null;

    return pack([
        'Source: homepage (rendered)',
        checksLine({
            platform: platformOf(raw),
            cart: CART_RE.test(raw),
            productLinks,
            prices: PRICE_RE.test(raw),
            wholesale: WHOLESALE_RE.test(body),
            service: SERVICE_RE.test(body),
            locked: false
        }),
        headline ? `Headline: ${cut(headline, 80)}` : null,
        `Copy: ${squeeze(body.replace(/^#+\s*/gm, ''))}`
    ]);
}

/** Decisions API request: one predicate over the store's signals. */
export function buildQualifyRequest(domain, signals) {
    return {
        model: DECISIONS_MODEL,
        input: `Store: ${domain}\n${signals}`,
        questions: [{ type: 'predicate', name: QUALIFY_QUESTION, instructions: QUALIFY_PREDICATE }]
    };
}

/** @returns {Promise<{ probability: number | null, inputTokens: number, error: string | null }>} */
async function askDecisions(domain, signals, apiKey) {
    const body = JSON.stringify(buildQualifyRequest(domain, signals));
    let lastError = null;
    for (let attempt = 0; attempt < DECISIONS_MAX_ATTEMPTS; attempt += 1) {
        try {
            const res = await fetch(DECISIONS_URL, {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
                body,
                signal: AbortSignal.timeout(DECISIONS_TIMEOUT_MS)
            });
            const text = await res.text();
            if (res.ok) {
                const parsed = parseDecisionsResponse(JSON.parse(text));
                if (parsed.probability !== null) return { probability: parsed.probability, inputTokens: parsed.inputTokens, error: null };
                return { probability: null, inputTokens: parsed.inputTokens, error: parsed.refused ? 'Decisions API refused to answer' : 'Decisions API returned no probability' };
            }
            lastError = `Decisions API HTTP ${res.status} ${text.slice(0, 200)}`;
            if (res.status !== 429 && res.status < 500) break;
            await sleep(jitter(backoffMs(attempt, res.headers.get('retry-after'))));
        } catch (err) {
            lastError = `Decisions API ${err?.cause?.code || err?.message || err}`;
            await sleep(jitter(backoffMs(attempt)));
        }
    }
    return { probability: null, inputTokens: 0, error: lastError };
}

/**
 * Read one store's signals from the first source that answers.
 *
 * @param {string} domain
 * @param {{ scrape?: ((url: string) => Promise<{ markdown: string, credits: number }>) | null }} [opts]
 *   `scrape` is the Context.dev fallback; leave it out to stop after the homepage.
 * @returns {Promise<{ signals: string | null, source: 'products' | 'homepage' | 'contextdev' | null,
 *   statuses: Record<string, string | number>, rateLimited: number, credits: number, scrapeError: Error | null,
 *   closed: boolean }>}
 */
export async function fetchStoreSignals(domain, { scrape = null } = {}) {
    const tally = { rateLimited: 0 };
    const statuses = {};
    const done = (signals, source, extra = {}) => ({
        signals,
        source,
        statuses,
        rateLimited: tally.rateLimited,
        credits: 0,
        scrapeError: null,
        closed: false,
        ...extra
    });

    const products = await getWithBackoff(`https://${domain}/products.json?limit=${PRODUCT_SAMPLE}`, 'application/json', tally);
    statuses.products = products.status;
    const fromProducts = products.body ? signalsFromProducts(products.body) : null;
    if (fromProducts) return done(fromProducts, 'products');

    const home = await getWithBackoff(`https://${domain}/`, 'text/html', tally);
    statuses.home = home.status;
    const fromHome = home.body ? signalsFromHomepage(home.body, home.url) : null;
    if (fromHome) return done(fromHome, 'homepage');

    // The platform has closed the storefront (Shopify: 402 unpaid, 423 locked).
    if (CLOSED_STATUSES.has(home.status)) {
        return done(`Source: homepage\nStorefront is closed by its platform (HTTP ${home.status})`, 'homepage', { closed: true });
    }
    // Context.dev is for stores that block or need JavaScript. A dead domain
    // (DNS, TLS, connection refused, 404) would only burn a credit.
    const worthScraping = home.status === 200 || SCRAPE_STATUSES.has(home.status) || Number(home.status) >= 500;
    if (!scrape || !worthScraping) return done(null, null);
    try {
        const { markdown, credits } = await scrape(`https://${domain}/`);
        const fromMarkdown = signalsFromMarkdown(markdown);
        statuses.contextdev = fromMarkdown ? 'ok' : 'thin';
        return done(fromMarkdown, fromMarkdown ? 'contextdev' : null, { credits });
    } catch (err) {
        statuses.contextdev = err?.code || err?.status || 'error';
        return done(null, null, { credits: Number(err?.credits) || 0, scrapeError: err });
    }
}

/** Context.dev scrape of a homepage, shaped for `fetchStoreSignals`' `scrape` option. */
export function homepageScraper(apiKey) {
    return (url) => scrapeMarkdown({ url, apiKey, waitForMs: CONTEXT_DEV_WAIT_MS, includeLinks: true, tag: 'store-qualify' });
}

/**
 * Qualify one store.
 *
 * @param {string} domain
 * @param {{ openaiKey: string, threshold?: number, scrape?: Function | null }} opts
 * @returns {Promise<{ domain: string, status: 'checked' | 'error', qualified: boolean | null,
 *   probability: number | null, source: string | null, signals: string | null, error: string | null,
 *   statuses: object, rateLimited: number, credits: number, inputTokens: number, scrapeError: Error | null }>}
 */
export async function qualifyStore(domain, { openaiKey, threshold = 0.5, scrape = null }) {
    const fetched = await fetchStoreSignals(domain, { scrape });
    const base = {
        domain,
        source: fetched.source,
        signals: fetched.signals,
        statuses: fetched.statuses,
        rateLimited: fetched.rateLimited,
        credits: fetched.credits,
        scrapeError: fetched.scrapeError,
        inputTokens: 0
    };
    if (!fetched.signals) {
        const tried = Object.entries(fetched.statuses).map(([k, v]) => `${k} ${v}`).join(', ');
        return { ...base, status: 'error', qualified: null, probability: null, error: `Store could not be read (${tried})` };
    }
    if (fetched.closed) {
        return { ...base, status: 'checked', qualified: false, probability: 0, error: null };
    }
    const decision = await askDecisions(domain, fetched.signals, openaiKey);
    if (decision.probability === null) {
        return { ...base, status: 'error', qualified: null, probability: null, error: decision.error, inputTokens: decision.inputTokens };
    }
    return {
        ...base,
        status: 'checked',
        qualified: decision.probability >= threshold,
        probability: decision.probability,
        error: null,
        inputTokens: decision.inputTokens
    };
}
