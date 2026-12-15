/**
 * Store pages → the text the site-opener prompt sees. Plain HTML (no JavaScript run), parsed down to
 * what a founder would recognise as their own words. Menus, search, cart, banners, pop-ups, footers,
 * prices and buttons are dropped. Ported from spikes/fetch-spike/vercel/lib/parse.js (Dec 2026).
 */
import { parse } from 'node-html-parser';

const MAX_PRODUCTS = 12;
const MAX_DESCRIPTION_CHARS = 400;
const MAX_HOMEPAGE_CHARS = 2500;
const MAX_ABOUT_CHARS = 4000;
const MAX_FEATURED = 12;

// Whole elements that never carry the store's own copy.
const DROP_TAGS = 'script,style,noscript,svg,template,iframe,header,nav,footer,form,dialog,button,select,input,label,picture,video,img';
const DROP_ROLES = '[role=navigation],[role=dialog],[role=banner],[role=search],[role=contentinfo],[aria-hidden=true],[hidden]';
// Class or id words for menus, cart, banners, pop-ups and app widgets.
const DROP_CLASS = /(^|[\s_-])(announcement|cart|drawer|menu|megamenu|mega-menu|navigation|navbar|search|predictive|popup|pop-up|modal|newsletter|signup|cookie|consent|currency|localization|country|breadcrumbs?|sticky|toast|klaviyo|rewards|loyalty|chat|skip|visually-hidden|sr-only|price|badge|rating|reviews?-badge|swatch|variant|quantity|qty|pagination|slider-buttons|slideshow-controls|countdown|marquee|ticker|social|share|payment)([\s_-]|$)/i;
// Lines that are interface text, not copy.
const UI_LINE = /^(skip to (content|main)|search|clear|log ?in|sign ?in|sign ?up|account|my account|cart|bag|basket|checkout|menu|close|open|shop|shop now|shop all|buy now|learn more|read more|discover|explore|view all|view more|see all|see more|load more|add to cart|add to bag|choose options|select options|quick (view|add|shop)|sold out|notify me|in stock|out of stock|sale|new|unit price|regular price|sale price|price|quantity|per|previous|next|prev|pause( slideshow)?|play( slideshow)?|slide \d+( of \d+)?|default title|translation missing.*|subscribe|submit|continue shopping|your cart is empty|free shipping.*|\d+ (items?|reviews?))$/i;
// Sale and reward banners that survive inside the page body.
const PROMO_LINE = /(\d+\s?% off|\bsale\b|\bdiscount|free shipping|\brewards?\b|\bpoints\b|\bsavings?\b|\bcoupon|\bpromo|use code|\bdeals?\b|limited time|ends (today|tonight|soon))/i;
const PRICE_LINE = /^(from |now |was |regular price |sale price )?[\p{Sc}]\s?[\d.,]+|^[\d.,]+\s?[\p{Sc}]|^[\d.,]+\s?(usd|eur|gbp|aud|cad|inr)$/iu;

// The HTML library slows to minutes on some pages' large inline scripts, which freezes every other store
// in the same batch. None of that markup is read here, so it is removed before parsing. JSON-LD stays.
const MAX_PARSE_CHARS = 1_500_000;
const UNREAD_MARKUP = [
    /<!--[\s\S]*?-->/g,
    /<script\b(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script\s*>/gi,
    /<style\b[^>]*>[\s\S]*?<\/style\s*>/gi,
    /<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi
];

/** Parse a page after dropping scripts, styles, drawings and comments. */
export function parseDocument(html) {
    let slim = String(html || '');
    for (const re of UNREAD_MARKUP) slim = slim.replace(re, ' ');
    return parse(slim.slice(0, MAX_PARSE_CHARS));
}

const decode = (s) =>
    String(s || '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (_, n) => safeChar(+n))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => safeChar(parseInt(n, 16)));
const safeChar = (n) => (n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ');
const clean = (s) => decode(s).replace(/\s+/g, ' ').trim();
const words = (s) => s.split(/\s+/).filter(Boolean).length;

/** Meta description, site name and any Organization facts the theme publishes for search engines. */
function siteFacts(root) {
    const meta = (sel) => clean(root.querySelector(sel)?.getAttribute('content'));
    const facts = {
        name: meta('meta[property="og:site_name"]') || null,
        description: meta('meta[name="description"]') || meta('meta[property="og:description"]') || null
    };
    for (const s of root.querySelectorAll('script[type="application/ld+json"]')) {
        let data;
        try {
            data = JSON.parse(s.rawText);
        } catch {
            continue;
        }
        // @graph is a list in valid JSON-LD. A store that publishes one object
        // (or a non-object) used to throw here and fail the whole qualify batch.
        const graph = data?.['@graph'];
        const graphNodes = Array.isArray(graph) ? graph : (graph && typeof graph === 'object' ? [graph] : []);
        for (const node of [data, ...(Array.isArray(data) ? data : []), ...graphNodes]) {
            const type = [].concat(node?.['@type'] || []);
            if (!type.some((t) => /Organization|Store|LocalBusiness/i.test(t))) continue;
            if (node.foundingDate) facts.founded = clean(node.foundingDate);
            const founder = [].concat(node.founder || []).map((f) => clean(f?.name || f)).filter(Boolean);
            if (founder.length) facts.founder = founder.join(', ');
            if (!facts.description && node.description) facts.description = clean(node.description);
        }
    }
    return facts;
}

const ABOUT_PATHS = [
    [/\/pages\/(about|about-us|our-story|story|who-we-are|mission|our-mission|meet-the-founders?|founders?|team|our-team)\/?$/i, 3],
    [/\/(about|about-us|our-story|story|who-we-are)\/?$/i, 3],
    [/\/pages\/[^/]*(about|story|founder|mission|team)[^/]*\/?$/i, 2]
];
const ABOUT_TEXT = /^(about( us)?|our story|the story|who we are|our mission|mission|meet the founders?|our team)$/i;

/** Best same-site about/story/founder link anywhere on the page (menus and footer included), or null. */
export function findAboutUrl(html, baseUrl) {
    const root = typeof html === 'string' ? parseDocument(html) : html;
    const base = new URL(baseUrl);
    const host = base.hostname.replace(/^www\./, '');
    let best = null;
    for (const a of root.querySelectorAll('a[href]')) {
        let url;
        try {
            url = new URL(decode(a.getAttribute('href')), base);
        } catch {
            continue;
        }
        if (url.hostname.replace(/^www\./, '') !== host) continue;
        if (/\/(blogs|products|collections|cart|account|search)\//i.test(url.pathname)) continue;
        url.hash = '';
        url.search = '';
        let score = 0;
        for (const [re, s] of ABOUT_PATHS) if (re.test(url.pathname)) score = Math.max(score, s);
        if (ABOUT_TEXT.test(clean(a.text))) score += 1;
        if (score > 0 && (!best || score > best.score)) best = { url: url.toString(), score };
    }
    return best?.url ?? null;
}

/** The page's main content with menus, banners, widgets, prices and buttons removed. */
function mainContent(root) {
    const main = root.querySelector('main#MainContent') || root.querySelector('main') || root.querySelector('[role=main]') || root.querySelector('body') || root;
    for (const el of main.querySelectorAll(`${DROP_TAGS},${DROP_ROLES}`)) el.remove();
    for (const el of main.querySelectorAll('[class],[id]')) {
        const tag = `${el.getAttribute('class') || ''} ${el.getAttribute('id') || ''}`;
        if (DROP_CLASS.test(tag)) el.remove();
    }
    return main;
}

/** Block-level text as lines, headings marked with #. */
function lines(el) {
    const html = el.innerHTML
        .replace(/<h([1-6])[^>]*>/gi, (_, n) => `\n${'#'.repeat(Math.min(+n, 3))} `)
        .replace(/<li[^>]*>/gi, '\n- ')
        .replace(/<\/?(p|div|section|article|ul|ol|li|h[1-6]|br|tr|table|blockquote|main|aside|details|summary|figure|figcaption)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');
    return decode(html)
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim());
}

/** Copy lines only: headings and real sentences, no interface text or prices, no repeats. */
export function copyLines(rawLines) {
    const seen = new Set();
    const out = [];
    for (const l of rawLines) {
        const text = l.replace(/^#+\s*/, '').replace(/^-\s*/, '');
        if (text.length < 3 || UI_LINE.test(text) || PRICE_LINE.test(text)) continue;
        const heading = l.startsWith('#');
        if (!heading && words(text) < 4) continue;
        if (words(text) < 15 && PROMO_LINE.test(text)) continue;
        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(heading ? `${l.match(/^#+/)[0]} ${text}` : text);
    }
    return out;
}

/** Fit lines into a budget, dropping the shortest non-heading lines first, keeping page order. */
export function fit(copy, maxChars) {
    let kept = copy.map((text, i) => ({ text, i }));
    const size = () => kept.reduce((s, x) => s + x.text.length + 1, 0);
    if (size() <= maxChars) return copy.join('\n');
    const droppable = kept.filter((x) => !x.text.startsWith('#')).sort((a, b) => words(a.text) - words(b.text));
    for (const d of droppable) {
        if (size() <= maxChars) break;
        kept = kept.filter((x) => x !== d);
    }
    // Headings left with nothing under them go too.
    kept = kept.filter((x, k) => !x.text.startsWith('#') || (kept[k + 1] && !kept[k + 1].text.startsWith('#')));
    let out = '';
    for (const x of kept) {
        if (out.length + x.text.length + 1 > maxChars) break;
        out += `${x.text}\n`;
    }
    return out.trim();
}

/** Homepage: headline, featured product names, and the page's own copy. */
export function parseHomepage(html) {
    const root = parseDocument(html);
    const facts = siteFacts(root);
    const main = mainContent(root);
    const featured = [];
    for (const a of main.querySelectorAll('a[href*="/products/"]')) {
        const name = clean(a.text);
        if (name && words(name) <= 14 && !UI_LINE.test(name) && !PRICE_LINE.test(name) && !featured.includes(name)) featured.push(name);
        if (featured.length >= MAX_FEATURED) break;
    }
    // Product cards are summarised as featured names; their texts don't repeat in the copy.
    for (const a of main.querySelectorAll('a[href*="/products/"]')) a.remove();
    for (const el of main.querySelectorAll('[class*="card"],[class*="product-item"],[class*="grid-product"],[class*="product-grid"]')) el.remove();
    const copy = copyLines(lines(main));
    const headline = copy.find((l) => l.startsWith('#'))?.replace(/^#+\s*/, '') || null;
    return { facts, headline, featured, text: fit(copy, MAX_HOMEPAGE_CHARS) };
}

/** About page: the page's own copy, with more room than the homepage. */
export function parseAboutPage(html) {
    const root = parseDocument(html);
    return { text: fit(copyLines(lines(mainContent(root))), MAX_ABOUT_CHARS) };
}

function stripHtml(html) {
    return clean(String(html || '').replace(/<[^>]+>/g, ' '));
}

/** /products.json → numbered product lines (title, type, price range, short description). */
export function productsText(json) {
    let items = [];
    try {
        items = JSON.parse(json).products || [];
    } catch {
        return { count: null, text: '' };
    }
    const out = items.slice(0, MAX_PRODUCTS).map((p, i) => {
        const prices = (p.variants || []).map((v) => Number(v.price)).filter((n) => n > 0);
        const range = prices.length ? (Math.min(...prices) === Math.max(...prices) ? `$${prices[0]}` : `$${Math.min(...prices)}–$${Math.max(...prices)}`) : '';
        const m = [p.product_type, range].filter(Boolean).join(' · ');
        const desc = stripHtml(p.body_html).slice(0, MAX_DESCRIPTION_CHARS);
        return `${i + 1}. ${p.title}${m ? ` (${m})` : ''}${desc ? `\n${desc}` : ''}`;
    });
    return { count: items.length, text: out.join('\n') };
}

/** "Name: …" lines from the site facts, or ''. */
export function factsText(facts = {}) {
    return [
        facts.name && `Name: ${facts.name}`,
        facts.description && `Description: ${facts.description}`,
        facts.founded && `Founded: ${facts.founded}`,
        facts.founder && `Founder: ${facts.founder}`
    ].filter(Boolean).join('\n');
}

/** Homepage section text: headline, featured products, copy. */
export function homepageText(home) {
    if (!home) return '';
    return [
        home.headline && `Headline: ${home.headline}`,
        home.featured?.length && `Featured on the homepage: ${home.featured.join('; ')}`,
        home.text
    ].filter(Boolean).join('\n');
}
