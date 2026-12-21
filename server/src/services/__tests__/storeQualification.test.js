import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    SIGNAL_BUDGET,
    QUALIFY_QUESTION,
    RULES,
    backoffMs,
    productFacts,
    homepageFacts,
    buildSignals,
    ruleVerdict,
    shopUsdRate,
    bareStoreSigns,
    isEmptyFeed,
    signalsFromMarkdown,
    buildQualifyRequest,
    fetchStoreSignals,
    retryRateLimitedScrape
} from '../storeQualification.js';
import {
    sanitizeStoreQualifyInput,
    storeQualifyEnabled,
    storeQualifyJobState
} from '../../enrichment/storeQualifyOptions.js';

const product = (title, price = '24.00', extra = {}) => ({
    title,
    vendor: 'Acme Candles',
    product_type: 'Candles',
    variants: [{ price, requires_shipping: true, available: true }],
    images: [{ src: 'a.jpg' }, { src: 'b.jpg' }, { src: 'c.jpg' }],
    body_html: `<p>${'Hand-poured soy candle with a cotton wick and a cedar scent. '.repeat(4)}</p>`,
    ...extra
});
const feed = (...products) => JSON.stringify({ products });

const page = ({ lang = 'en', currency = '{"active":"USD","rate":"1.0"}', body = '' } = {}) => `<html lang="${lang}"><head>
    <meta property="og:site_name" content="Acme Candles">
    <meta name="description" content="Hand-poured soy candles made in small batches in Portland, Oregon.">
    <script src="https://cdn.shopify.com/s/files/theme.js"></script>
    <script>Shopify.currency = ${currency};</script></head>
    <body><header><a href="/pages/contact">Contact</a></header><main><h1>Candles that smell like the woods</h1>
    <p>Every candle is poured by hand in our Portland studio using soy wax and cotton wicks.</p>
    ${body}</main><footer><a href="/pages/contact">Contact us</a></footer></body></html>`;
const SHOP_BODY = '<a href="/collections/all">Shop now</a><a href="/products/cedar-candle">Cedar Candle</a><span>$24.00</span>';

describe('store qualification facts', () => {
    it('reads a product feed: one price per product, wholesale packs left out of prices and titles', () => {
        const facts = productFacts(feed(
            product('Cedar Candle', '24.00'),
            product('Fig Candle', '32.50', { variants: [{ price: '32.50', requires_shipping: true, available: false }, { price: '90.00' }] }),
            product('Wholesale case of 24 candles', '300.00')
        ));
        assert.equal(facts.count, '3');
        assert.equal(facts.typical, 24);
        assert.equal(facts.low, 24);
        assert.equal(facts.high, 90);
        assert.deepEqual(facts.titles, ['Cedar Candle', 'Fig Candle']);
        assert.equal(facts.shipped, true);
        assert.equal(facts.bulkTitles, 1);
        assert.deepEqual(facts.types, ['Candles']);
    });

    it('describes the wholesale packs when a store lists nothing else', () => {
        const facts = productFacts(feed(product('Wholesale case of 24 candles', '300.00'), product('Bulk wicks', '80.00')));
        assert.equal(facts.typical, 80);
        assert.equal(facts.bulkTitles, 2);
        assert.match(buildSignals({ products: facts }), /every listing is a wholesale or bulk pack/);
    });

    it('returns null for anything that is not a feed with products', () => {
        assert.equal(productFacts('<html>password</html>'), null);
        assert.equal(productFacts('{"products":[]}'), null);
        assert.equal(productFacts('{"errors":"Not Found"}'), null);
        assert.equal(isEmptyFeed('{"products":[]}'), true);
        assert.equal(isEmptyFeed('<html></html>'), false);
        assert.equal(isEmptyFeed(feed(product('A'))), false);
    });

    it('converts the currency the visitor is shown to US dollars, ignoring the shop rate', () => {
        assert.equal(shopUsdRate('Shopify.currency = {"active":"USD","rate":"1.0"};'), 1);
        // A Pakistani shop seen by a US visitor: the feed is already in dollars.
        assert.equal(shopUsdRate('Shopify.currency = {"active":"USD","rate":"0.0036"};'), 1);
        // A US shop seen by a European visitor: the feed is in euros.
        assert.equal(shopUsdRate('Shopify.currency = {"active":"EUR","rate":"0.92"};'), 1.08);
        assert.equal(shopUsdRate('<html>no currency here</html>'), null);
        assert.equal(shopUsdRate('Shopify.currency = {"active":"XXX","rate":"1.0"};'), null);
    });

    it('reads language, buttons by wording or destination, and WhatsApp links, ignoring menus and footer', () => {
        const home = homepageFacts(page({
            body: `${SHOP_BODY}<a href="https://wa.me/123">Chat</a><a href="/pages/contact-us">Reach out</a>
                <a href="/cart">Cart</a><form action="/localization"><button>Canada</button></form>`
        }), 'https://acme.example/');
        assert.equal(home.language, 'en');
        assert.equal(home.usdPerUnit, 1);
        assert.equal(home.platform, 'Shopify');
        assert.equal(home.whatsapp, 1);
        assert.equal(home.buttons.shop, 2);
        assert.equal(home.buttons.contact, 2);
        assert.deepEqual(home.buttons.first, ['Shop now', 'Cedar Candle', 'Chat', 'Reach out']);
        assert.equal(home.locked, false);
    });

    it('rejects an empty shell and flags a password page', () => {
        assert.equal(homepageFacts('<html><body><div id="root"></div></body></html>', 'https://acme.example/'), null);
        assert.equal(homepageFacts('', 'https://acme.example/'), null);
        const locked = homepageFacts('<html><body><main><h1>Opening soon</h1></main></body></html>', 'https://acme.example/password');
        assert.equal(locked.locked, true);
    });
});

describe('store qualification signals', () => {
    it('combines feed and homepage, with prices in US dollars', () => {
        const text = buildSignals({
            products: productFacts(feed(product('Cedar Candle', '100.00'), product('Fig Candle', '300.00'))),
            home: homepageFacts(page({ lang: 'da', currency: '{"active":"DKK","rate":"1.0"}', body: SHOP_BODY }), 'https://acme.example/')
        });
        assert.match(text, /^Read from: product feed and homepage\n/);
        assert.match(text, /Products: 2 listed, typical price about \$14 \(range \$14 to \$44\), shipped physical goods, in stock/);
        assert.match(text, /Site: language da, built on Shopify, \d+ words of copy/);
        assert.match(text, /Homepage links: 2 to products or shopping, 0 to contact or a quote, 0 to WhatsApp/);
        assert.match(text, /First buttons on the homepage: Shop now; Cedar Candle/);
        assert.match(text, /Titles: Cedar Candle; Fig Candle/);
    });

    it('works from the feed alone and says the currency is unknown', () => {
        const text = buildSignals({ products: productFacts(feed(product('Cedar Candle'))) });
        assert.match(text, /^Read from: product feed\nProducts: 1 listed, typical price 24 in an unknown currency/);
    });

    it('works from the homepage alone and says when the feed is empty', () => {
        const text = buildSignals({ home: homepageFacts(page({ body: SHOP_BODY }), 'https://acme.example/'), feedEmpty: true });
        assert.match(text, /^Read from: homepage\nProducts: none listed in the store's product feed\n/);
        assert.match(text, /Shop signs: cart or checkout not found, prices shown/);
        assert.equal(buildSignals({}), null);
    });

    it('never exceeds the budget', () => {
        const many = Array.from({ length: 40 }, (_, i) => product(`A very long product title number ${i} `.repeat(4), '24.00', { product_type: `Type ${i}` }));
        const text = buildSignals({
            products: productFacts(feed(...many)),
            home: homepageFacts(page({ body: `${SHOP_BODY}<p>${'Plenty of copy about candles and wicks. '.repeat(40)}</p>` }), 'https://acme.example/')
        });
        assert.ok(text.length <= SIGNAL_BUDGET, `got ${text.length}`);
        assert.match(text, /Products: 40 or more listed/);
    });

    it('reads a Context.dev markdown page', () => {
        const md = `# Acme Candles\n\n![hero](https://cdn.shopify.com/a.jpg)\n\nEvery candle is poured by hand in our Portland studio using soy wax and cotton wicks.\n\n[Cedar Candle](https://acme.example/products/cedar-candle) $24.00\n\n[Get in touch](https://acme.example/pages/contact)\n\n[Add to cart](https://acme.example/cart)\n\nFree returns on every order placed within thirty days of delivery.`;
        const text = signalsFromMarkdown(md);
        assert.match(text, /^Read from: homepage \(rendered in a browser\)\n/);
        assert.match(text, /Homepage links: 2 to products or shopping, 1 to contact or a quote, 0 to WhatsApp/);
        assert.match(text, /First buttons on the homepage: Cedar Candle; Get in touch; Add to cart/);
        assert.match(text, /Headline: Acme Candles/);
        assert.equal(signalsFromMarkdown('# Hi'), null);
    });

    it('builds a single-predicate Decisions request', () => {
        const req = buildQualifyRequest('acme.example', 'Read from: homepage');
        assert.equal(req.input, 'Store: acme.example\nRead from: homepage');
        assert.equal(req.questions.length, 1);
        assert.equal(req.questions[0].type, 'predicate');
        assert.equal(req.questions[0].name, QUALIFY_QUESTION);
    });

    it('backs off 2s, 4s, 8s, honours Retry-After, and caps the wait', () => {
        assert.equal(backoffMs(0), 2000);
        assert.equal(backoffMs(1), 4000);
        assert.equal(backoffMs(2), 8000);
        assert.equal(backoffMs(0, '5'), 5000);
        assert.equal(backoffMs(0, '600'), 20000);
        assert.equal(backoffMs(1, 'soon'), 4000);
    });
});

describe('store qualification rules', () => {
    const home = (opts) => homepageFacts(page({ body: SHOP_BODY, ...opts }), 'https://acme.example/');
    const cheap = productFacts(feed(product('Sticker', '1.99'), product('Card', '5.00'), product('Poster', '12.00')));
    const normal = productFacts(feed(product('Cedar Candle', '24.00'), product('Fig Candle', '32.00')));

    it('lets an ordinary English shop through to the model', () => {
        assert.equal(ruleVerdict({ products: normal, home: home() }), null);
        assert.equal(ruleVerdict({ products: normal }), null);
        assert.equal(ruleVerdict({}), null);
    });

    it('rejects a store that is not in English', () => {
        assert.match(ruleVerdict({ products: normal, home: home({ lang: 'de' }) }), /not in English \(language "de"\)/);
        assert.equal(ruleVerdict({ products: normal, home: home({ lang: 'en-GB' }) }), null);
    });

    it('lets a non-English page through when the store publishes an English version', () => {
        const withEnglish = home({ lang: 'fr', body: `${SHOP_BODY}<link rel="alternate" hreflang="en" href="https://acme.example/en">` });
        assert.equal(withEnglish.englishVersion, true);
        assert.equal(ruleVerdict({ products: normal, home: withEnglish }), null);
        assert.match(buildSignals({ products: normal, home: withEnglish }), /language fr, with an English version/);
    });

    it('rejects a bare store only when nearly every sign of one is present', () => {
        const bareProducts = productFacts(feed(product('Vape A', '12.00', { images: [{ src: 'a.jpg' }], body_html: '<p>Great vape.</p>' })));
        const barePage = homepageFacts('<html lang="en"><body><main><h1>Vapes for you</h1><p>All your favourite flavours in one place, shipped fast to your door every single day.</p><a href="/collections/all">Shop now</a></main></body></html>', 'https://acme.example/');
        assert.equal(bareStoreSigns({ products: bareProducts, home: barePage }).length, 6);
        assert.match(ruleVerdict({ products: bareProducts, home: barePage }), /a bare store with almost nothing built \(1 product, /);
        // One product and a short homepage alone are a normal small brand.
        assert.ok(bareStoreSigns({ products: productFacts(feed(product('Cedar Candle'))), home: home() }).length < RULES.bareSigns);
        assert.equal(ruleVerdict({ products: productFacts(feed(product('Cedar Candle'))), home: home() }), null);
        assert.deepEqual(bareStoreSigns({ products: bareProducts }), []);
    });

    it('rejects a typical price of 5 dollars or less, in US dollars', () => {
        assert.equal(RULES.minTypicalPriceUsd, 5);
        assert.match(ruleVerdict({ products: cheap, home: home() }), /typical product costs about \$5, which is \$5 or less/);
        // 24 rupees is cents; 24 dollars is not.
        assert.match(ruleVerdict({ products: normal, home: home({ currency: '{"active":"INR","rate":"1.0"}' }) }), /typical product costs about \$0\.29/);
        // No currency known: the rule cannot tell, so the model decides.
        assert.equal(ruleVerdict({ products: cheap }), null);
    });

    it('judges size-priced products on their dearest option, not the pocket size', () => {
        const sizes = [{ price: '1.00' }, { price: '3.00' }, { price: '5.50' }];
        const transfers = productFacts(feed(product('Santa transfer', '1.00', { variants: sizes }), product('Tree transfer', '1.00', { variants: sizes })));
        assert.equal(transfers.typical, 3);
        assert.equal(transfers.typicalTop, 5.5);
        assert.equal(ruleVerdict({ products: transfers, home: home() }), null);
    });

    it('ignores $1 placeholder prices next to real ones, but keeps genuinely cheap stores cheap', () => {
        const rugs = productFacts(feed(
            product('Rug A', '1.00'), product('Rug B', '1.00'), product('Rug C', '1.00'), product('Rug D', '1.00'),
            product('Rug E', '3275.00'), product('Rug F', '4500.00'), product('Rug G', '20000.00')
        ));
        assert.equal(rugs.typical, 4500);
        assert.equal(rugs.low, 3275);
        const cards = productFacts(feed(
            product('Card A', '0.10'), product('Card B', '0.25'), product('Card C', '0.50'), product('Card D', '1.00'),
            product('Card E', '3.00'), product('Card F', '4.00'), product('Card G', '20.00')
        ));
        assert.equal(cards.typical, 1);
        assert.match(ruleVerdict({ products: cards, home: home() }), /\$5 or less/);
    });

    it('rejects high prices sold over WhatsApp with little copy', () => {
        const pricey = productFacts(feed(product('Arcade machine', '1500.00'), product('Arcade deluxe', '3000.00')));
        const wa = '<a href="https://wa.me/1">Chat</a>'.repeat(3);
        assert.match(ruleVerdict({ products: pricey, home: home({ body: SHOP_BODY + wa }) }), /3 WhatsApp links and little copy/);
        assert.equal(ruleVerdict({ products: pricey, home: home() }), null);
        assert.equal(ruleVerdict({ products: normal, home: home({ body: SHOP_BODY + wa }) }), null);
    });

    it('rejects a homepage whose main ask is to get in touch', () => {
        const contactLed = '<a href="/collections/all">Our range</a><a href="/pages/contact">Get in touch</a>'
            + '<a href="/pages/contact">Contact us</a><a href="/pages/contact">Get in Touch</a>';
        assert.match(ruleVerdict({ products: normal, home: home({ body: contactLed }) }), /main ask is to get in touch \(3 contact links/);
        // A shop with one contact link far down the page is fine.
        assert.equal(ruleVerdict({ products: normal, home: home({ body: `${SHOP_BODY}<a href="/products/a">A</a><a href="/products/b">B</a><a href="/pages/contact">Contact us</a>` }) }), null);
    });

    it('rejects a password-locked storefront', () => {
        const locked = homepageFacts('<html lang="en"><body><main><h1>Opening soon</h1></main></body></html>', 'https://acme.example/password');
        assert.match(ruleVerdict({ home: locked }), /password-locked/);
    });
});

describe('store qualification job options', () => {
    it('sanitizes the payload', () => {
        assert.deepEqual(sanitizeStoreQualifyInput('{"enabled":true}'), { enabled: true });
        assert.deepEqual(sanitizeStoreQualifyInput({ enabled: true, extra: 1 }), { enabled: true });
        assert.deepEqual(sanitizeStoreQualifyInput('true'), { enabled: true });
        assert.equal(sanitizeStoreQualifyInput({ enabled: false }), null);
        assert.equal(sanitizeStoreQualifyInput('nope'), null);
        assert.equal(sanitizeStoreQualifyInput(undefined), null);
    });

    it('is off for ads-only runs', () => {
        assert.equal(storeQualifyEnabled({ storeQualify: { enabled: true } }), true);
        assert.equal(storeQualifyEnabled({ storeQualify: { enabled: true }, metaAds: { enabled: true, only: true } }), false);
        assert.equal(storeQualifyEnabled({}), false);
    });

    it('builds the card state', () => {
        assert.equal(storeQualifyJobState({}), null);
        const state = storeQualifyJobState({ storeQualify: { enabled: true }, storeQualifyStats: { qualified: 7, notQualified: '2', lastError: 'x' } });
        assert.equal(state.qualified, 7);
        assert.equal(state.notQualified, 2);
        assert.equal(state.errors, 0);
        assert.equal(state.lastError, 'x');
    });
});

describe('store qualification page parsing', () => {
    // somethinggreek.com, Dec 2026: icons whose <path> is never closed made the HTML library nest without
    // end, froze the batch for minutes and left the job stuck. 1,500 of them take over a minute unstripped.
    it('reads a page full of unclosed icon drawings quickly', async () => {
        const { parseHomepage } = await import('../personalization/siteOpener/parse.js');
        const script = '<div class="item"><span><svg class="icon"><path d="M8 1a5 5 0 010 1z" fill="currentColor">\n</svg></span></div>'.repeat(1500);
        const html = `<html><head><meta name="description" content="Greek life apparel"><script type="application/ld+json">{"@type":"Organization","foundingDate":"2009"}</script></head><body><main>${script}<h1>Custom sorority shirts made to order</h1><p>We print every order by hand in our own shop.</p></main></body></html>`;
        const started = Date.now();
        const page = parseHomepage(html);
        assert.ok(Date.now() - started < 2000);
        assert.equal(page.headline, 'Custom sorority shirts made to order');
        assert.equal(page.facts.description, 'Greek life apparel');
        assert.equal(page.facts.founded, '2009');
        assert.match(page.text, /print every order by hand/);
    });

    it('reads JSON-LD when @graph is one object instead of a list', async () => {
        const { parseHomepage } = await import('../personalization/siteOpener/parse.js');
        const html = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@graph":{"@type":"Organization","foundingDate":"2014","name":"Acme"}}</script><script type="application/ld+json">{"@graph":1}</script></head><body><main><h1>Candles</h1><p>Hand poured in Portland.</p></main></body></html>`;
        const page = parseHomepage(html);
        assert.equal(page.facts.founded, '2014');
    });
});

describe('store qualification www fallback', () => {
    /** Replaces fetch with a map of host → handler; a missing host refuses the connection. */
    async function withFetch(hosts, run) {
        const real = globalThis.fetch;
        const asked = [];
        globalThis.fetch = async (url) => {
            const { host, pathname } = new URL(url);
            asked.push(host + pathname);
            if (!hosts[host]) throw new TypeError('fetch failed');
            return hosts[host](pathname);
        };
        try {
            return { result: await run(), asked };
        } finally {
            globalThis.fetch = real;
        }
    }
    const shop = (path) => new Response(path === '/products.json' ? feed(product('Cedar Candle')) : page({ body: SHOP_BODY }));

    it('reads the store on www when the bare domain does not connect', async () => {
        const { result } = await withFetch({ 'www.acme.com': shop }, () => fetchStoreSignals('acme.com'));
        assert.equal(result.source, 'products');
        assert.match(result.signals, /Cedar Candle/);
        assert.deepEqual(result.statuses, { products: 'error', home: 'error', 'www products': 200, 'www home': 200 });
    });

    it('does not ask www when the bare domain answers, even with an error page', async () => {
        const ok = await withFetch({ 'acme.com': shop }, () => fetchStoreSignals('acme.com'));
        assert.equal(ok.asked.length, 2);
        const missing = await withFetch({ 'acme.com': () => new Response('', { status: 404 }) }, () => fetchStoreSignals('acme.com'));
        assert.equal(missing.asked.length, 2);
        assert.equal(missing.result.signals, null);
    });

    it('stays unreadable, without a paid scrape, when neither address connects', async () => {
        let scrapes = 0;
        const scrape = async () => { scrapes += 1; return { markdown: '', credits: 1 }; };
        const dead = await withFetch({}, () => fetchStoreSignals('acme.com', { scrape }));
        assert.equal(dead.result.signals, null);
        assert.equal(dead.asked.length, 4);
        assert.equal(scrapes, 0);
        const already = await withFetch({}, () => fetchStoreSignals('www.acme.com', { scrape }));
        assert.equal(already.asked.length, 2);
    });

    it('scrapes the www address when that is the one that blocks us', async () => {
        const urls = [];
        const scrape = async (url) => { urls.push(url); return { markdown: '', credits: 1 }; };
        await withFetch({ 'www.acme.com': () => new Response('', { status: 403 }) }, () => fetchStoreSignals('acme.com', { scrape }));
        assert.deepEqual(urls, ['https://www.acme.com/']);
    });
});

describe('store qualification Context.dev retries', () => {
    const limited = (retryAfterMs) => Object.assign(new Error('Context.dev rate limited'), { code: 'RATE_LIMITED', retryAfterMs });

    it('waits as long as Context.dev asks, capped, then succeeds', async () => {
        const waits = [];
        const answers = [limited(15_000), limited(600_000), null];
        const result = await retryRateLimitedScrape(async () => {
            const err = answers.shift();
            if (err) throw err;
            return 'page';
        }, { wait: async (ms) => waits.push(ms) });
        assert.equal(result, 'page');
        assert.ok(waits[0] >= 15_000 && waits[0] <= 15_500);
        assert.ok(waits[1] >= 30_000 && waits[1] <= 30_500);
    });

    it('gives up after three retries, and never retries other failures', async () => {
        let calls = 0;
        const wait = async () => {};
        await assert.rejects(retryRateLimitedScrape(async () => { calls += 1; throw limited(1); }, { wait }), { code: 'RATE_LIMITED' });
        assert.equal(calls, 4);
        calls = 0;
        const broke = Object.assign(new Error('out of credits'), { code: 'CREDIT_EXHAUSTED', fatal: true });
        await assert.rejects(retryRateLimitedScrape(async () => { calls += 1; throw broke; }, { wait }), { code: 'CREDIT_EXHAUSTED' });
        assert.equal(calls, 1);
    });
});
