#!/usr/bin/env node
/**
 * Opener lab, step 1: sample brands, fetch and cache their inputs, tier them,
 * split them. Safe to re-run: each part is skipped once it is cached, and the
 * split is frozen once written.
 *
 * From server/:
 *   npm run opener-lab:data                 sample, fetch products, fetch website, tier, split
 *   npm run opener-lab:data -- --no-web     skip Context.dev (products only)
 *   npm run opener-lab:data -- --no-products  skip Shopify retries (website only)
 *   npm run opener-lab:data -- --resplit    rebuild the split (only before any labelling)
 *
 * Outputs:
 *   tmp/opener-lab/candidates.json      sampled brands in draw order (includes the last production line)
 *   tmp/opener-lab/cache/<domain>.json  one context bundle per brand
 *   tmp/opener-lab/data-report.json     counts, failures, credits, tier mix
 *   src/spikes/opener-lab/datasets/split.json   frozen optimisation/holdout split
 */
import axios from 'axios';
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { CONTEXT_DEV, DEFAULT_CLIENT_ID, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { fetchShopifyCatalogSample } from '../../services/shoppingAudit/shopifyCatalog.js';

const SEED = 'opener-lab-v1';
const TARGET_BRANDS = 100;
const HOLDOUT_BRANDS = 30;
const THIN_TARGET = 33;
const CANDIDATE_POOL = 200;        // drawn up front; failures are replaced from here
const BASE_WEB_BRANDS = 110;       // website content for the first 110 usable brands, then only thin-looking ones
const PRODUCTS_PER_BRAND = 30;     // production uses the first 3; the rest is extra context
const MAX_MONTHLY_SALES = 250_000;
const SPLIT_PATH = path.join(PATHS.datasets, 'split.json');
const CANDIDATES_PATH = path.join(PATHS.out, 'candidates.json');
const REPORT_PATH = path.join(PATHS.out, 'data-report.json');

function parseArgs(argv) {
    return {
        web: !argv.includes('--no-web'),
        products: !argv.includes('--no-products'),
        resplit: argv.includes('--resplit'),
        client: argv.includes('--client') ? argv[argv.indexOf('--client') + 1] : DEFAULT_CLIENT_ID
    };
}

const log = (...a) => console.log(`[opener-lab:data]`, ...a);
const cachePath = (domain) => path.join(PATHS.cache, `${domain}.json`);

async function readJson(file, fallback = null) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
        return fallback;
    }
}

async function writeJson(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value, null, 2));
}

// ── 1. Sample ──────────────────────────────────────────────────────────────

/**
 * Brands this client actually emailed with the current production prompt in
 * the last 60 days, under $250k/month. Ordered by a seeded hash so the draw is
 * reproducible.
 */
async function sampleCandidates(clientId) {
    const { pool } = await import('../../config/db.js');
    const { rows } = await pool.query(
        `SELECT DISTINCT ON (co.domain_normalized)
                co.domain_normalized AS domain,
                co.est_monthly_sales_usd::float AS est_monthly_sales_usd,
                co.country_code,
                ct.personalization_first_line AS historical_line,
                ct.personalization_completed_at AS historical_line_at
           FROM contacts ct
           JOIN companies co ON co.id = ct.company_id
          WHERE ct.client_id = $1
            AND co.store_platform = 'shopify'
            AND co.est_monthly_sales_usd < $2
            AND ct.personalization_first_line ILIKE 'I was taking a look at%'
            AND ct.personalization_completed_at > now() - interval '60 days'
          ORDER BY co.domain_normalized, ct.personalization_completed_at DESC`,
        [clientId, MAX_MONTHLY_SALES]
    );
    const hash = (s) => {
        let h = 2166136261;
        for (const ch of `${SEED}:${s}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
        return h;
    };
    return rows
        .sort((a, b) => hash(a.domain) - hash(b.domain))
        .slice(0, CANDIDATE_POOL)
        .map((r, i) => ({ order: i, ...r }));
}

// ── 2. Products ────────────────────────────────────────────────────────────

function slimProduct(p) {
    return {
        id: p.id,
        title: p.title || '',
        handle: p.handle || '',
        product_type: p.product_type || '',
        vendor: p.vendor || '',
        tags: Array.isArray(p.tags) ? p.tags : String(p.tags || '').split(',').map((t) => t.trim()).filter(Boolean),
        body_html: p.body_html || '',
        published_at: p.published_at || null,
        created_at: p.created_at || null,
        image_count: Array.isArray(p.images) ? p.images.length : 0,
        variants: (p.variants || []).slice(0, 10).map((v) => ({
            title: v.title,
            price: v.price,
            compare_at_price: v.compare_at_price || null,
            available: v.available ?? null
        }))
    };
}

const TRANSIENT_PRODUCT_ERROR = /HTTP 429|HTTP 5\d\d|timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i;

/** Returns false on a transient failure so the next run retries the brand. */
async function fetchProducts(bundle) {
    const { products, error } = await fetchShopifyCatalogSample(bundle.domain, null, {
        limit: PRODUCTS_PER_BRAND,
        timeoutMs: 10_000,
        retries: 3
    });
    if (error && TRANSIENT_PRODUCT_ERROR.test(error)) {
        bundle.productAttempts = (bundle.productAttempts || 0) + 1;
        bundle.lastProductError = error;
        return false;
    }
    bundle.products = {
        fetchedAt: new Date().toISOString(),
        error,
        items: products.slice(0, PRODUCTS_PER_BRAND).map(slimProduct)
    };
    return true;
}

// ── 3. Website (Context.dev) ───────────────────────────────────────────────

class FatalContextDevError extends Error {}

// The spike key allows 60 requests a minute; start one request every 1.1s.
const MIN_REQUEST_GAP_MS = 1100;
let nextRequestAt = 0;
async function paced() {
    const now = Date.now();
    const at = Math.max(now, nextRequestAt);
    nextRequestAt = at + MIN_REQUEST_GAP_MS;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

async function scrape(url, apiKey, attempt = 0) {
    await paced();
    const res = await axios.post(
        CONTEXT_DEV.scrapeUrl,
        { url, formats: { markdown: true }, markdownParams: { includeLinks: true }, tags: ['opener-lab'] },
        { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 90_000, validateStatus: () => true }
    );
    const { status, data } = res;
    if ((status === 429 || /rate limit/i.test(data?.message || '')) && attempt < 5) {
        const retryAfter = Number.parseInt(res.headers?.['retry-after'], 10);
        const fromMessage = Number.parseInt(String(data?.message || '').match(/Retry in (\d+) seconds/i)?.[1], 10);
        const waitS = Number.isFinite(retryAfter) ? retryAfter : Number.isFinite(fromMessage) ? fromMessage : 20;
        await new Promise((r) => setTimeout(r, (waitS + 1) * 1000));
        return scrape(url, apiKey, attempt + 1);
    }
    const credits = Number(data?.key_metadata?.credits_consumed) || 0;
    if (status === 402 || data?.error_code === 'USAGE_EXCEEDED') {
        throw new FatalContextDevError('Context.dev is out of credits');
    }
    if (status === 401 || status === 403) {
        throw new FatalContextDevError(`Context.dev rejected the key (HTTP ${status})`);
    }
    if (status !== 200) return { error: data?.message || `HTTP ${status}`, credits };
    if (data?.markdown?.success === false) {
        return { error: data.markdown.message || 'page not scraped', credits };
    }
    const markdown = typeof data?.markdown === 'string' ? data.markdown : data?.markdown?.data;
    if (!markdown) return { error: 'empty page', credits };
    return { markdown, credits };
}

const ABOUT_PATHS = [
    [/\/pages\/(about|about-us|our-story|story|who-we-are|mission|our-mission|meet-the-founder|founder)s?\/?$/i, 3],
    [/\/(about|about-us|our-story|story|who-we-are)\/?$/i, 3],
    [/\/pages\/[^/]*(about|story|founder|mission)[^/]*\/?$/i, 2]
];
const ABOUT_TEXT = /^(about( us)?|our story|the story|who we are|our mission|meet the founders?)$/i;

/** Best same-site about/story link on the homepage, or null. */
export function findAboutUrl(markdown, homepageUrl) {
    const base = new URL(homepageUrl);
    const host = base.hostname.replace(/^www\./, '');
    let best = null;
    for (const m of markdown.matchAll(/\[([^\]]{0,80})\]\(([^)\s]+)/g)) {
        let url;
        try {
            url = new URL(m[2], base);
        } catch {
            continue;
        }
        if (url.hostname.replace(/^www\./, '') !== host) continue;
        if (/\/(blogs|products|collections|cart|account|search)\//i.test(url.pathname)) continue;
        let score = 0;
        for (const [re, s] of ABOUT_PATHS) if (re.test(url.pathname)) score = Math.max(score, s);
        if (ABOUT_TEXT.test(m[1].trim())) score += 1;
        if (score > 0 && (!best || score > best.score)) {
            best = { url: `${url.origin}${url.pathname}`, score };
        }
    }
    return best?.url || null;
}

async function fetchWebsite(bundle, apiKey) {
    const web = bundle.web || {};
    if (!web.homepage) {
        const url = `https://${bundle.domain}`;
        const r = await scrape(url, apiKey);
        web.credits = (web.credits || 0) + r.credits;
        if (r.error) {
            web.error = `homepage: ${r.error}`;
            bundle.web = web;
            return;
        }
        web.homepage = { url, fetchedAt: new Date().toISOString(), markdown: r.markdown };
        web.aboutUrl = findAboutUrl(r.markdown, url);
    }
    if (web.aboutUrl && web.about === undefined) {
        const r = await scrape(web.aboutUrl, apiKey);
        web.credits = (web.credits || 0) + r.credits;
        web.about = r.error
            ? null
            : { url: web.aboutUrl, fetchedAt: new Date().toISOString(), markdown: r.markdown };
        if (r.error) web.aboutError = r.error;
    } else if (!web.aboutUrl) {
        web.about = null;
    }
    delete web.error;
    web.done = true;
    bundle.web = web;
}

// ── 4. Tier and split ─────────────────────────────────────────────────────

const stripHtml = (html) => String(html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const visibleText = (md) =>
    String(md || '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();

function median(nums) {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
}

/** Product half of the tier score; known before any Context.dev spend. */
function productScore(bundle) {
    const items = bundle.products?.items || [];
    const medianDesc = median(items.map((p) => stripHtml(p.body_html).length));
    return Number(items.length >= 20) + Number(medianDesc >= 400);
}

/** One point each: ≥20 products, ≥400-char descriptions, ≥1,500-char about page, ≥6,000-char homepage. */
export function tierOf(bundle) {
    const items = bundle.products?.items || [];
    const signals = {
        products: items.length,
        medianDescriptionChars: median(items.map((p) => stripHtml(p.body_html).length)),
        aboutTextChars: visibleText(bundle.web?.about?.markdown).length,
        homepageTextChars: visibleText(bundle.web?.homepage?.markdown).length
    };
    // Cutoffs sit near the sample medians (checked on the first 110 brands).
    const score =
        productScore(bundle) +
        Number(signals.aboutTextChars >= 1500) +
        Number(signals.homepageTextChars >= 6000);
    const label = score <= 1 ? 'thin' : score === 2 ? 'medium' : 'rich';
    return { label, score, signals };
}

function seededRandom(seed) {
    let h = 1779033703 ^ seed.length;
    for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 3432918353);
    let a = h >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffle(arr, rand) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

/** Up to THIN_TARGET thin brands, the rest in draw order; then 70/30 by tier. */
function buildSplit(complete) {
    const thin = complete.filter((b) => b.tier.label === 'thin').slice(0, THIN_TARGET);
    const thinSet = new Set(thin.map((b) => b.domain));
    const rest = complete.filter((b) => !thinSet.has(b.domain)).slice(0, TARGET_BRANDS - thin.length);
    const chosen = [...thin, ...rest];
    if (chosen.length < TARGET_BRANDS) return null;

    const rand = seededRandom(SEED);
    const holdout = [];
    const optimisation = [];
    const byTier = ['thin', 'medium', 'rich'].map((t) => shuffle(chosen.filter((b) => b.tier.label === t), rand));
    // Largest-remainder allocation so the holdout is exactly HOLDOUT_BRANDS.
    const quotas = byTier.map((g) => (g.length * HOLDOUT_BRANDS) / TARGET_BRANDS);
    const alloc = quotas.map(Math.floor);
    let left = HOLDOUT_BRANDS - alloc.reduce((s, n) => s + n, 0);
    quotas
        .map((q, i) => [q - Math.floor(q), i])
        .sort((a, b) => b[0] - a[0])
        .forEach(([, i]) => {
            if (left > 0) {
                alloc[i] += 1;
                left -= 1;
            }
        });
    byTier.forEach((g, i) => {
        holdout.push(...g.slice(0, alloc[i]));
        optimisation.push(...g.slice(alloc[i]));
    });
    const entry = (b) => ({ domain: b.domain, tier: b.tier.label });
    return {
        seed: SEED,
        createdAt: new Date().toISOString(),
        counts: {
            optimisation: optimisation.length,
            holdout: holdout.length,
            tiers: Object.fromEntries(['thin', 'medium', 'rich'].map((t) => [t, chosen.filter((b) => b.tier.label === t).length]))
        },
        optimisation: optimisation.map(entry).sort((a, b) => a.domain.localeCompare(b.domain)),
        holdout: holdout.map(entry).sort((a, b) => a.domain.localeCompare(b.domain))
    };
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
    const args = parseArgs(process.argv.slice(2));
    await fs.mkdir(PATHS.cache, { recursive: true });

    let candidates = await readJson(CANDIDATES_PATH);
    if (!candidates) {
        log('Sampling candidates from the lead bank...');
        candidates = await sampleCandidates(args.client);
        await writeJson(CANDIDATES_PATH, candidates);
        log(`Sampled ${candidates.length} candidates`);
    }

    // Load or create one bundle per candidate.
    const bundles = [];
    for (const c of candidates) {
        const existing = await readJson(cachePath(c.domain));
        bundles.push(
            existing || {
                domain: c.domain,
                lead: {
                    estMonthlySalesUsd: c.est_monthly_sales_usd,
                    country: c.country_code,
                    historicalLine: c.historical_line,
                    historicalLineAt: c.historical_line_at
                }
            }
        );
    }
    const save = (b) => writeJson(cachePath(b.domain), b);

    // Products (free): every candidate until it succeeds or fails for good.
    // Shopify throttles per IP across all stores, so keep this slow.
    for (const b of bundles) {
        if (b.products?.error && TRANSIENT_PRODUCT_ERROR.test(b.products.error)) delete b.products;
    }
    const productLimit = pLimit(2);
    const needProducts = args.products ? bundles.filter((b) => !b.products) : [];
    if (needProducts.length) log(`Fetching products for ${needProducts.length} brands...`);
    await Promise.all(
        needProducts.map((b) =>
            productLimit(async () => {
                await fetchProducts(b);
                await save(b);
                await new Promise((r) => setTimeout(r, 400));
            })
        )
    );
    const productsPending = bundles.filter((b) => !b.products).length;
    const usable = bundles.filter((b) => (b.products?.items || []).length > 0);

    // Website (paid): the first BASE_WEB_BRANDS usable brands in draw order, then
    // only brands whose products already look thin, to raise the thin share.
    let webStopped = null;
    if (args.web) {
        const keys = await resolveKeys({ client: args.client });
        await keys.close();
        if (!keys.contextDev) throw new Error('No Context.dev key resolved');
        const webLimit = pLimit(4);
        let selected = usable.filter((b) => b.web?.done).length;
        const needWeb = [];
        for (const b of usable) {
            if (b.web?.done) continue;
            if (selected < BASE_WEB_BRANDS || productScore(b) === 0) {
                needWeb.push(b);
                selected += 1;
            }
        }
        if (needWeb.length) log(`Fetching website content for ${needWeb.length} brands...`);
        await Promise.all(
            needWeb.map((b) =>
                webLimit(async () => {
                    if (webStopped) return;
                    try {
                        await fetchWebsite(b, keys.contextDev);
                    } catch (err) {
                        if (err instanceof FatalContextDevError) {
                            webStopped = err.message;
                            return;
                        }
                        b.web = { ...(b.web || {}), error: err.message };
                    }
                    await save(b);
                })
            )
        );
        if (webStopped) log(`Website fetch stopped: ${webStopped}. Re-run once resolved; cached work is kept.`);
    }

    // Tier every brand with both inputs.
    const complete = [];
    for (const b of usable) {
        if (!b.web?.done) continue;
        b.tier = tierOf(b);
        await save(b);
        complete.push(b);
    }

    // Split once 100 complete brands exist.
    let split = await readJson(SPLIT_PATH);
    if (!split || args.resplit) {
        const built = buildSplit(complete);
        if (built) {
            split = built;
            await writeJson(SPLIT_PATH, split);
            log(`Split written: ${split.counts.optimisation} optimisation / ${split.counts.holdout} holdout`, split.counts.tiers);
        }
    }

    const productFailures = bundles.filter((b) => b.products && !b.products.items.length);
    const report = {
        updatedAt: new Date().toISOString(),
        candidates: bundles.length,
        products: {
            usable: usable.length,
            failed: productFailures.length,
            pendingRetry: productsPending,
            failureReasons: Object.entries(
                productFailures.reduce((acc, b) => {
                    const reason = b.products?.error || 'no products';
                    acc[reason] = (acc[reason] || 0) + 1;
                    return acc;
                }, {})
            ).sort((a, b) => b[1] - a[1])
        },
        web: {
            complete: complete.length,
            withAboutPage: complete.filter((b) => b.web.about?.markdown).length,
            failed: usable.filter((b) => b.web?.error && !b.web?.done).map((b) => ({ domain: b.domain, error: b.web.error })),
            creditsUsed: bundles.reduce((s, b) => s + (b.web?.credits || 0), 0),
            stopped: webStopped
        },
        tiers: Object.fromEntries(['thin', 'medium', 'rich'].map((t) => [t, complete.filter((b) => b.tier?.label === t).length])),
        split: split ? split.counts : `pending: ${complete.length}/${TARGET_BRANDS} complete brands`
    };
    await writeJson(REPORT_PATH, report);
    log('Report:', JSON.stringify(report, null, 2));
    if (!split) process.exitCode = 2;

    const { pool } = await import('../../config/db.js');
    await pool.end().catch(() => {});
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
