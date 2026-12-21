/**
 * Store qualification: is this domain a direct-to-consumer online store worth
 * spending founder, email and verification lookups on?
 *
 * One store → up to 700 characters of signals → one Decisions API predicate.
 * Two plain GETs per store, made together:
 *   - /products.json  (Shopify's public product feed): what is sold, at what price
 *   - the homepage    : language, currency, what the buttons ask for, WhatsApp links
 * Either one alone is enough to judge. When the bare domain does not connect at
 * all, both are tried again on www. When neither can be read, Context.dev
 * scrapes the homepage as markdown (needs the agency's key).
 * A store none of them can read is "unknown" (an error), never "not qualified".
 * Clear-cut cases are decided by rules in code (RULES, ruleVerdict) without asking the model.
 *
 * 429s from a store are retried with backoff (Retry-After when the store sends
 * it). The Dec 2026 fetch spike showed blocks arrive per egress IP when one
 * instance fetches hundreds of stores at once, so callers keep concurrency low.
 */
import { parseDocument, parseHomepage, copyLines, fit } from './personalization/siteOpener/parse.js';
import { scrapeMarkdown } from './metaAds.js';
import { DECISIONS_URL, DECISIONS_MODEL, parseDecisionsResponse } from './founderGrounding.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 3_000_000;
/**
 * Products read from the feed. The feed lists newest first, and brands often add
 * a run of wholesale cases last, so a short sample can miss the whole consumer range.
 */
const PRODUCT_SAMPLE = 40;
/**
 * Shopify shows each visitor their own country's storefront: its currency (in
 * the product feed too) and, on multi-language stores, its language. Asking for
 * the US one makes the verdict the same wherever the request comes from.
 */
const US_STOREFRONT = 'country=US';

/** Extra tries after a 429, and the longest single wait. */
const MAX_429_RETRIES = 3;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 20_000;

/** What the predicate sees, in characters (the store line is extra). */
export const SIGNAL_BUDGET = 700;
/** A homepage with less than this to say goes to the next source. */
const MIN_HOMEPAGE_SIGNAL_CHARS = 80;

/** Homepage answers that mean the platform shut the store: judged closed without asking the model. */
const CLOSED_STATUSES = new Set([402, 423]);
/** Homepage answers worth a Context.dev try (blocked, or too slow for a plain GET). */
const SCRAPE_STATUSES = new Set([403, 429, 430, 'timeout']);

const CONTEXT_DEV_WAIT_MS = 3_000;
/** Extra tries after Context.dev rate-limits a scrape, and the longest single wait. */
const MAX_SCRAPE_RETRIES = 3;
const SCRAPE_RETRY_MAX_MS = 30_000;
const DECISIONS_TIMEOUT_MS = 20_000;
const DECISIONS_MAX_ATTEMPTS = 3;

export const QUALIFY_QUESTION = 'is_dtc_ecommerce_store';
export const QUALIFY_PREDICATE = `Is this an English-language online store that sells products shoppers can order on the site? Digital products count. Prices in any currency and at any level are fine. A brand that also sells wholesale packs, or that is taking early-access orders before launch, still counts. False when the site sells only to businesses or wholesale buyers, mainly offers services, bookings, courses or content, or is not a real store: a placeholder, parked or test site.`;

/**
 * Rules decided in code, before the model is asked. Each is a plain fact about
 * the store that needs no judgement, so it gives the same answer every time.
 */
export const RULES = {
    /** A store whose typical product costs this many US dollars or less is out. */
    minTypicalPriceUsd: 5,
    /** Sold over WhatsApp, not on the site: prices this high, with this many WhatsApp links, and this little copy. */
    whatsappPriceUsd: 1000,
    whatsappLinks: 3,
    whatsappMaxWords: 100,
    /** "Get in touch" is the main ask: a contact button this early, and this many contact links on the page. */
    contactWithinFirstButtons: 3,
    contactLinks: 3,
    /** A bare, low-effort store: this many of the six signs in bareStoreSigns. */
    bareSigns: 5
};

/**
 * Signs that almost no work went into a store. Each is common on its own (a
 * one-product brand, a minimal homepage); a real store rarely shows five. Needs
 * both the product feed and the homepage, so the list is empty without either.
 *
 * @returns {string[]}
 */
export function bareStoreSigns({ products = null, home = null }) {
    if (!products || !home) return [];
    return [
        products.sampled <= 3 && `${products.sampled} product${products.sampled === 1 ? '' : 's'}`,
        products.imagesPerProduct <= 1 && 'one photo or none per product',
        products.descriptionChars < 150 && 'almost no product description',
        !home.description && 'no site description',
        home.social === 0 && 'no social links',
        home.words < 60 && `${home.words} words on the homepage`
    ].filter(Boolean);
}

/**
 * The first rule the store breaks, as a sentence, or null when none applies
 * and the model should judge.
 *
 * @param {{ products?: ReturnType<typeof productFacts>, home?: ReturnType<typeof homepageFacts> }} facts
 * @returns {string | null}
 */
export function ruleVerdict({ products = null, home = null }) {
    if (home?.locked) return 'the storefront is password-locked';
    // A store that publishes an English version serves it to English-language visitors.
    if (home?.language && !/^en/.test(home.language) && !home.englishVersion) {
        return `the site is not in English (language "${home.language}")`;
    }
    const bare = bareStoreSigns({ products, home });
    if (bare.length >= RULES.bareSigns) return `a bare store with almost nothing built (${bare.join(', ')})`;
    const typicalUsd = products?.typical != null && home?.usdPerUnit ? products.typical * home.usdPerUnit : null;
    // Judged on each product's dearest option: too cheap means even that is $5 or less.
    const topUsd = products?.typicalTop != null && home?.usdPerUnit ? products.typicalTop * home.usdPerUnit : null;
    if (topUsd !== null && topUsd <= RULES.minTypicalPriceUsd) {
        return `the typical product costs about ${money(topUsd)}, which is ${money(RULES.minTypicalPriceUsd)} or less`;
    }
    if (home && typicalUsd !== null && typicalUsd >= RULES.whatsappPriceUsd
        && home.whatsapp >= RULES.whatsappLinks && home.words < RULES.whatsappMaxWords) {
        return `high prices (typically about ${money(typicalUsd)}) with ${home.whatsapp} WhatsApp links and little copy: sold by message, not on the site`;
    }
    if (home && home.buttons.contact >= RULES.contactLinks
        && home.buttons.first.slice(0, RULES.contactWithinFirstButtons).some((t) => CONTACT_BUTTON_RE.test(t))) {
        return `the homepage's main ask is to get in touch (${home.buttons.contact} contact links, one among its first buttons)`;
    }
    return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (ms) => ms + Math.floor(Math.random() * 500);
const squeeze = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// "Box of 10$350.00" -> "Box of 10 $350.00": tag-stripped product cards glue the price onto the name.
const unglue = (s) => String(s || '').replace(/([^\s(])(?=[$€£¥]\s?\d)/g, '$1 ');
// The trailing replace drops half an emoji left by the slice: a lone surrogate
// makes the Decisions API reject the whole request body as invalid JSON.
const cut = (s, max) => (s.length > max ? `${s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : s);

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

/** Rough USD value of one unit, for judging price level only (not for money). */
const USD_PER_UNIT = {
    USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.73, AUD: 0.66, NZD: 0.6, CHF: 1.13, SGD: 0.75, HKD: 0.13, AED: 0.27,
    SAR: 0.27, ILS: 0.27, PLN: 0.25, CZK: 0.043, DKK: 0.145, SEK: 0.095, NOK: 0.093, RON: 0.22, HUF: 0.0028,
    TRY: 0.03, INR: 0.012, PKR: 0.0036, JPY: 0.0067, CNY: 0.14, KRW: 0.00073, THB: 0.028, MYR: 0.22, IDR: 0.000062,
    PHP: 0.017, VND: 0.00004, MXN: 0.055, BRL: 0.18, ARS: 0.001, CLP: 0.0011, COP: 0.00025, ZAR: 0.055, NGN: 0.00065
};

/** Placeholder prices: this or less, with at least this many other products typically priced this high. */
const PLACEHOLDER_PRICE_MAX = 1;
const PLACEHOLDER_MIN_REAL = 3;
const PLACEHOLDER_REAL_TYPICAL_MIN = 50;

const money = (n) => `$${n < 10 ? Number(n.toFixed(2)) : Math.round(n)}`;
const median = (values) => {
    const sorted = [...values].sort((x, y) => x - y);
    return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};

/**
 * /products.json → facts, or null when it is not a product feed with at least
 * one product (not Shopify, feed switched off, empty store, HTML page).
 */
export function productFacts(json) {
    let items;
    try {
        items = JSON.parse(json)?.products;
    } catch {
        return null;
    }
    if (!Array.isArray(items) || !items.length) return null;
    const variants = items.flatMap((p) => p.variants || []);
    // Wholesale cases and bulk lots sit next to the consumer range on many brand
    // stores. Prices and titles describe the consumer range whenever there is one.
    const regular = items.filter((p) => !BULK_TITLE_RE.test(String(p.title || '')));
    const shown = regular.length ? regular : items;
    // One price per product, so a product with many variants counts once: its
    // middle option for "typical", its dearest for `typicalTop`. Size-priced
    // products (a $1 pocket print, $5.50 for the full size) are not $1 products.
    let priced = shown
        .map((p) => (p.variants || []).map((v) => Number(v.price)).filter((n) => n > 0).sort((x, y) => x - y))
        .filter((prices) => prices.length);
    // $1-or-less next to prices in the hundreds is a placeholder (sold item,
    // price on request), not what the store charges. A store of genuinely cheap
    // goods has no such gap and keeps every price.
    const real = priced.filter((prices) => prices[prices.length - 1] > PLACEHOLDER_PRICE_MAX);
    if (real.length >= PLACEHOLDER_MIN_REAL && real.length < priced.length
        && median(real.map((prices) => prices[prices.length - 1])) >= PLACEHOLDER_REAL_TYPICAL_MIN) {
        priced = real;
    }
    const middles = priced.map((prices) => median(prices));
    return {
        count: items.length >= PRODUCT_SAMPLE ? `${PRODUCT_SAMPLE} or more` : String(items.length),
        typical: median(middles),
        typicalTop: median(priced.map((prices) => prices[prices.length - 1])),
        low: priced.length ? Math.min(...priced.map((prices) => prices[0])) : null,
        high: priced.length ? Math.max(...priced.map((prices) => prices[prices.length - 1])) : null,
        shipped: variants.some((v) => v.requires_shipping === true),
        inStock: variants.some((v) => v.available === true),
        types: [...new Set(items.map((p) => squeeze(p.product_type)).filter(Boolean))],
        titles: shown.map((p) => p.title),
        // How much work went into the listings: photos and description length per product.
        imagesPerProduct: items.reduce((sum, p) => sum + (Array.isArray(p.images) ? p.images.length : 0), 0) / items.length,
        descriptionChars: Math.round(items.reduce((sum, p) => sum + squeeze(String(p.body_html || '').replace(/<[^>]+>/g, ' ')).length, 0) / items.length),
        sampled: items.length,
        bulkTitles: items.length - regular.length
    };
}

/** True when the body is a product feed with nothing in it. */
export function isEmptyFeed(json) {
    try {
        const items = JSON.parse(json)?.products;
        return Array.isArray(items) && items.length === 0;
    } catch {
        return false;
    }
}

/**
 * "typical price about $24 (range $18 to $120)". `usdPerUnit` converts the
 * feed's prices (the shop's own currency) to US dollars; null when not known.
 */
function priceText(products, usdPerUnit) {
    if (products.typical === null) return 'no prices set';
    if (!usdPerUnit) return `typical price ${products.typical} in an unknown currency (range ${products.low} to ${products.high})`;
    const range = products.low === products.high ? '' : ` (range ${money(products.low * usdPerUnit)} to ${money(products.high * usdPerUnit)})`;
    return `typical price about ${money(products.typical * usdPerUnit)}${range}`;
}

/**
 * US dollars per unit of the product feed's prices, from the storefront's
 * `Shopify.currency = { active }`. The feed and the page are both priced in the
 * currency this visitor is shown (`active`, which follows the visitor's
 * country), so the feed needs only USD-per-active. `rate` (shop currency →
 * active) must not be applied on top: that converted twice and turned a $75
 * dress into $0.25. Both requests ask for the US storefront, so `active` is USD
 * wherever the store sells in dollars. Null when the page does not say.
 */
export function shopUsdRate(html) {
    const block = String(html || '').match(/Shopify\.currency\s*=\s*\{([^}]*)\}/)?.[1] || '';
    const active = block.match(/"active"\s*:\s*"([A-Z]{3})"/)?.[1];
    return (active && USD_PER_UNIT[active]) || null;
}

const BULK_TITLE_RE = /\b(wholesale|bulk|pallets?|master case|(case|carton) of \d+|(shipping|foot) container|\d+\s?(pieces|pcs|units)\b)/i;
const WHOLESALE_RE = /\b(wholesale|b2b|distributors?|trade (account|pricing|program)|bulk orders?|request a quote|get a quote|minimum order)\b/i;
const SERVICE_RE = /\b(book (a|an|now|online|your)|appointments?|schedule (a|your) (call|demo|consultation)|free consultation|request a demo|our services)\b/i;
const SOCIAL_RE = /\b(instagram|facebook|tiktok|youtube|pinterest)\.com\/(?!sharer|share|tr\b|plugins|intent)[A-Za-z0-9_.@-]{2,}/gi;
const CART_RE = /\b(add to (cart|bag|basket)|\/cart\b|checkout)\b/i;
const PRICE_RE = /[$€£]\s?\d|\d\s?(usd|eur|gbp)\b/i;
const PRICE_ONLY_RE = /^[^a-z]*\d[\d.,\s]*[^a-z]*$/i;
const WHATSAPP_RE = /wa\.me\/|api\.whatsapp\.com|web\.whatsapp\.com|whatsapp:\/\//gi;
// Buttons and links: buying on the site vs asking the shopper to get in touch,
// told apart by wording or by where they lead.
const BUY_BUTTON_RE = /^(add to (cart|bag|basket)|buy( it)? now|shop\b.*|order now|view (product|products|all)|quick (add|shop|buy)|choose options|select options|pre-?order.*)$/i;
const CONTACT_BUTTON_RE = /^(get in touch|contact( us)?|request (a |an )?(quote|demo|sample|consultation).*|get (a |an |your )?(free )?quote.*|enquire.*|inquire.*|talk to .+|speak to .+|(chat|message|order) (us )?(on|via) whatsapp.*|whatsapp.*|call (us|now).*)$/i;
const SHOP_HREF_RE = /\/(products|collections)(\/|$)/i;
const CONTACT_HREF_RE = /(\/(pages\/)?contact[^/]*\/?$|wa\.me\/|api\.whatsapp\.com|^tel:|^mailto:)/i;
const FIRST_BUTTONS = 5;
// Interface controls that are not a call to action.
const UI_BUTTON_RE = /^(skip to .*|log ?in|sign ?in|sign ?up|account|my account|search|menu|close|open|cart|bag|basket|view cart|check ?out|continue shopping|shipping|play( video)?|pause|next|previous|prev|add|share|open media .*|(decrease|increase) quantity.*|subscribe|submit|accept|decline|ok|yes|no)$/i;
// Class or id words for overlays and controls that sit outside the page's own content.
const UI_CONTAINER_RE = /(^|[\s_-])(cart|drawer|modal|popup|pop-up|search|predictive|menu|announcement|cookie|consent|localization|localization-form|country|currency|language|locale|disclosure|skip|visually-hidden|sr-only|quantity|pagination|share|social)([\s_-]|$)/i;

function platformOf(html) {
    if (/cdn\.shopify\.com|Shopify\.theme|myshopify\.com/i.test(html)) return 'Shopify';
    if (/woocommerce/i.test(html)) return 'WooCommerce';
    if (/bigcommerce/i.test(html)) return 'BigCommerce';
    if (/squarespace/i.test(html)) return 'Squarespace';
    if (/wixstatic\.com|wix\.com/i.test(html)) return 'Wix';
    return null;
}

/** Strip arrows and exclamation marks buttons are decorated with. */
const buttonLabel = (text) => squeeze(String(text || '').replace(/[→›»!]+/g, ' '));

/**
 * Buttons and links in the page body (menus and footer excluded): how many
 * lead to shopping, how many to getting in touch, and the first few labels in
 * page order, which is where a homepage puts what it most wants visitors to do.
 */
function buttonFacts(html) {
    const root = parseDocument(html);
    const main = root.querySelector('main') || root.querySelector('[role=main]') || root.querySelector('body') || root;
    for (const el of main.querySelectorAll('header,nav,footer,script,style,noscript,template,dialog,[role=dialog],form[action*=localization],select')) el.remove();
    for (const el of main.querySelectorAll('[class],[id]')) {
        if (UI_CONTAINER_RE.test(`${el.getAttribute('class') || ''} ${el.getAttribute('id') || ''}`)) el.remove();
    }
    let shop = 0;
    let contact = 0;
    const first = [];
    for (const el of main.querySelectorAll('a,button')) {
        const text = buttonLabel(el.text);
        if (!text || text.length > 40 || PRICE_ONLY_RE.test(text) || UI_BUTTON_RE.test(text)) continue;
        const href = el.getAttribute('href') || '';
        if (CONTACT_BUTTON_RE.test(text) || CONTACT_HREF_RE.test(href)) contact += 1;
        else if (BUY_BUTTON_RE.test(text) || SHOP_HREF_RE.test(href)) shop += 1;
        if (first.length < FIRST_BUTTONS && !first.some((t) => t.toLowerCase() === text.toLowerCase())) first.push(text);
    }
    return { shop, contact, first };
}

/**
 * Homepage HTML → facts read by pattern, or null when the page says too little
 * to judge (blank shell that needs JavaScript, error page).
 *
 * @param {string} html
 * @param {string} [finalUrl] where the request ended up after redirects
 */
export function homepageFacts(html, finalUrl = '') {
    const raw = String(html || '');
    if (!raw) return null;
    const home = parseHomepage(raw);
    const locked = /\/password\/?$/i.test(String(finalUrl).split('?')[0]);
    const said = [home.facts?.description, home.headline, home.featured?.join(' '), home.text].filter(Boolean).join(' ');
    if (!locked && said.length < MIN_HOMEPAGE_SIGNAL_CHARS) return null;
    const copy = squeeze(String(home.text || '').replace(/^#+\s*/gm, ''));
    return {
        language: (raw.match(/<html[^>]*\blang\s*=\s*["']?([a-zA-Z]{2,3})/i)?.[1] || '').toLowerCase() || null,
        // The store publishes an English version (visitors with an English browser get it).
        englishVersion: /<link[^>]+hreflang\s*=\s*["']en(-[a-zA-Z]+)?["']/i.test(raw),
        social: new Set((raw.match(SOCIAL_RE) || []).map((u) => u.toLowerCase())).size,
        usdPerUnit: shopUsdRate(raw),
        platform: platformOf(raw),
        locked,
        cart: CART_RE.test(raw),
        pricesShown: PRICE_RE.test(raw),
        whatsapp: (raw.match(WHATSAPP_RE) || []).length,
        buttons: buttonFacts(raw),
        wholesale: WHOLESALE_RE.test(said),
        service: SERVICE_RE.test(said),
        words: copy ? copy.split(' ').length : 0,
        name: home.facts?.name || null,
        description: home.facts?.description || null,
        headline: home.headline || null,
        featured: (home.featured || []).map(unglue),
        copy
    };
}

/**
 * The text the predicate sees: product facts and homepage facts, whichever were
 * read. Yes/no facts come first so they survive however little copy fits.
 *
 * @param {{ products?: ReturnType<typeof productFacts>, home?: ReturnType<typeof homepageFacts>, feedEmpty?: boolean }} facts
 *   `feedEmpty`: the store answered its product feed with no products in it.
 * @returns {string | null}
 */
export function buildSignals({ products = null, home = null, feedEmpty = false }) {
    if (!products && !home) return null;
    const lines = [`Read from: ${[products && 'product feed', home && 'homepage'].filter(Boolean).join(' and ')}`];
    if (products) {
        lines.push(
            `Products: ${products.count} listed, ${priceText(products, home?.usdPerUnit)}, `
            + `${products.shipped ? 'shipped physical goods' : 'nothing needs shipping (digital or service)'}, `
            + `${products.inStock ? 'in stock' : 'none in stock'}`
            + (products.bulkTitles && products.bulkTitles < products.sampled
                ? `; also lists ${products.bulkTitles} wholesale or bulk packs alongside them` : '')
            + (products.bulkTitles && products.bulkTitles === products.sampled ? '; every listing is a wholesale or bulk pack' : '')
        );
    }
    if (!products && feedEmpty) lines.push('Products: none listed in the store\'s product feed');
    if (home) {
        const b = home.buttons;
        lines.push(`Site: ${[
            `language ${home.language || 'not stated'}${home.language && !/^en/.test(home.language) && home.englishVersion ? ', with an English version for English-speaking visitors' : ''}`,
            home.platform ? `built on ${home.platform}` : 'store platform not recognised',
            home.locked ? 'storefront is password-locked' : null,
            `${home.words} words of copy`
        ].filter(Boolean).join(', ')}`);
        lines.push(`Homepage links: ${b.shop} to products or shopping, ${b.contact} to contact or a quote, ${home.whatsapp} to WhatsApp`);
        if (b.first.length) lines.push(`First buttons on the homepage: ${b.first.map((t) => cut(unglue(t), 28)).join('; ')}`);
        if (!products) {
            lines.push(`Shop signs: cart or checkout ${home.cart ? 'present' : 'not found'}, prices ${home.pricesShown ? 'shown' : 'not shown'}`);
        }
        if (home.service) lines.push('Homepage wording: mentions booking or services');
        if (home.description) lines.push(`Description: ${cut(home.description, 140)}`);
    }
    if (products) {
        lines.push(`Titles: ${joinWithin(products.titles, home ? 140 : 300, 45)}`);
        if (products.types.length) lines.push(`Product types: ${joinWithin(products.types, 60, 25)}`);
    }
    if (home) {
        if (home.headline) lines.push(`Headline: ${cut(home.headline, 70)}`);
        if (!products && home.featured.length) lines.push(`Featured products: ${joinWithin(home.featured, 120, 40)}`);
        if (home.copy) lines.push(`Copy: ${home.copy}`);
    }
    return pack(lines);
}

/** Context.dev markdown of the homepage → signals, or null when it says too little. */
export function signalsFromMarkdown(markdown) {
    const raw = String(markdown || '');
    if (!raw.trim()) return null;
    let shop = 0;
    let contact = 0;
    const first = [];
    for (const m of raw.matchAll(/(?<!!)\[([^\]]{1,60})\]\(([^)\s]*)[^)]*\)/g)) {
        const text = buttonLabel(m[1]);
        if (!text || text.length > 40 || PRICE_ONLY_RE.test(text) || UI_BUTTON_RE.test(text)) continue;
        if (CONTACT_BUTTON_RE.test(text) || CONTACT_HREF_RE.test(m[2])) contact += 1;
        else if (BUY_BUTTON_RE.test(text) || SHOP_HREF_RE.test(m[2])) shop += 1;
        if (first.length < FIRST_BUTTONS && !first.some((t) => t.toLowerCase() === text.toLowerCase())) first.push(text);
    }
    // Images go, links keep their words, then the same copy filter the site opener uses.
    const text = raw.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const copy = copyLines(text.split('\n').map((l) => l.replace(/[*_`>|]/g, ' ').replace(/\s+/g, ' ').trim()));
    const body = fit(copy, 1200);
    if (body.length < MIN_HOMEPAGE_SIGNAL_CHARS) return null;
    const headline = copy.find((l) => l.startsWith('#'))?.replace(/^#+\s*/, '') || null;
    const flat = squeeze(body.replace(/^#+\s*/gm, ''));
    const wording = [SERVICE_RE.test(body) && 'booking or services'].filter(Boolean);
    const platform = platformOf(raw);

    return pack([
        'Read from: homepage (rendered in a browser)',
        `Site: language not stated, ${platform ? `built on ${platform}` : 'store platform not recognised'}, ${flat.split(' ').length} words of copy`,
        `Homepage links: ${shop} to products or shopping, ${contact} to contact or a quote, ${(raw.match(WHATSAPP_RE) || []).length} to WhatsApp`,
        first.length ? `First buttons on the homepage: ${first.map((t) => cut(unglue(t), 28)).join('; ')}` : null,
        `Shop signs: cart or checkout ${CART_RE.test(raw) ? 'present' : 'not found'}, prices ${PRICE_RE.test(raw) ? 'shown' : 'not shown'}`,
        wording.length ? `Homepage wording: mentions ${wording.join(' and ')}` : null,
        headline ? `Headline: ${cut(headline, 80)}` : null,
        `Copy: ${flat}`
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
 * Read one store's signals: product feed and homepage together, Context.dev when neither answers.
 *
 * @param {string} domain
 * @param {{ scrape?: ((url: string) => Promise<{ markdown: string, credits: number }>) | null }} [opts]
 *   `scrape` is the Context.dev fallback; leave it out to stop after the homepage.
 * @returns {Promise<{ signals: string | null, source: 'products' | 'homepage' | 'contextdev' | null,
 *   statuses: Record<string, string | number>, rateLimited: number, credits: number, scrapeError: Error | null,
 *   rule: string | null }>}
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
        rule: null,
        ...extra
    });

    const read = (host) => Promise.all([
        getWithBackoff(`https://${host}/products.json?limit=${PRODUCT_SAMPLE}&${US_STOREFRONT}`, 'application/json', tally),
        getWithBackoff(`https://${host}/?${US_STOREFRONT}`, 'text/html', tally)
    ]);
    let host = domain;
    let [productsRes, homeRes] = await read(host);
    statuses.products = productsRes.status;
    statuses.home = homeRes.status;
    // Many live stores only work on www: the bare domain has no DNS record or no
    // certificate, so it fails before it could redirect there.
    if (productsRes.status === 'error' && homeRes.status === 'error' && !domain.startsWith('www.')) {
        host = `www.${domain}`;
        [productsRes, homeRes] = await read(host);
        statuses['www products'] = productsRes.status;
        statuses['www home'] = homeRes.status;
    }
    const products = productsRes.body ? productFacts(productsRes.body) : null;
    const homeFacts = homeRes.body ? homepageFacts(homeRes.body, homeRes.url) : null;
    const signals = buildSignals({ products, home: homeFacts, feedEmpty: isEmptyFeed(productsRes.body) });
    if (signals) {
        const rule = ruleVerdict({ products, home: homeFacts });
        return done(rule ? pack([`Rule: ${rule}`, ...signals.split('\n')]) : signals, products ? 'products' : 'homepage', { rule });
    }
    const home = homeRes;

    // The platform has closed the storefront (Shopify: 402 unpaid, 423 locked).
    if (CLOSED_STATUSES.has(home.status)) {
        const rule = `the storefront is closed by its platform (HTTP ${home.status})`;
        return done(`Rule: ${rule}`, 'homepage', { rule });
    }
    // Context.dev is for stores that block or need JavaScript. A dead domain
    // (DNS, TLS, connection refused, 404) would only burn a credit.
    const worthScraping = home.status === 200 || SCRAPE_STATUSES.has(home.status) || Number(home.status) >= 500;
    if (!scrape || !worthScraping) return done(null, null);
    try {
        const { markdown, credits } = await scrape(`https://${host}/`);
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
 * Run a Context.dev scrape, waiting and trying again when it is rate limited.
 * Any other failure is thrown straight away.
 *
 * @template T
 * @param {() => Promise<T>} run
 * @param {{ wait?: (ms: number) => Promise<unknown> }} [opts]
 * @returns {Promise<T>}
 */
export async function retryRateLimitedScrape(run, { wait = sleep } = {}) {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await run();
        } catch (err) {
            if (err?.code !== 'RATE_LIMITED' || attempt >= MAX_SCRAPE_RETRIES) throw err;
            await wait(jitter(Math.min(err.retryAfterMs || BACKOFF_BASE_MS * 2 ** attempt, SCRAPE_RETRY_MAX_MS)));
        }
    }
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
        rule: fetched.rule,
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
    // A rule decided it: no need to ask the model.
    if (fetched.rule) {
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
