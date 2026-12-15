import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    SIGNAL_BUDGET,
    QUALIFY_QUESTION,
    backoffMs,
    signalsFromProducts,
    signalsFromHomepage,
    signalsFromMarkdown,
    buildQualifyRequest
} from '../storeQualification.js';
import {
    sanitizeStoreQualifyInput,
    storeQualifyEnabled,
    storeQualifyJobState
} from '../../enrichment/storeQualifyOptions.js';

const product = (title, extra = {}) => ({
    title,
    vendor: 'Acme Candles',
    product_type: 'Candles',
    variants: [{ price: '24.00', requires_shipping: true, available: true }],
    ...extra
});

describe('store qualification signals', () => {
    it('summarises a product feed', () => {
        const text = signalsFromProducts(JSON.stringify({
            products: [product('Cedar Candle'), product('Fig Candle', { variants: [{ price: '32.50', requires_shipping: true, available: false }] })]
        }));
        assert.match(text, /^Source: Shopify product feed/);
        assert.match(text, /Products: 2 listed, prices 24 to 32\.5, shipped physical goods, in stock/);
        assert.match(text, /Brands: 1 \(Acme Candles\)/);
        assert.match(text, /Product types: Candles/);
        assert.match(text, /Titles: Cedar Candle; Fig Candle/);
    });

    it('says when nothing ships and nothing is priced', () => {
        const text = signalsFromProducts(JSON.stringify({
            products: [product('Consulting call', { variants: [{ price: '0.00', requires_shipping: false, available: true }] })]
        }));
        assert.match(text, /no prices set, nothing needs shipping/);
    });

    it('returns null for anything that is not a feed with products', () => {
        assert.equal(signalsFromProducts('<html>password</html>'), null);
        assert.equal(signalsFromProducts('{"products":[]}'), null);
        assert.equal(signalsFromProducts('{"errors":"Not Found"}'), null);
    });

    it('never exceeds the budget', () => {
        const many = Array.from({ length: 12 }, (_, i) => product(`A very long product title number ${i} `.repeat(4), { vendor: `Vendor ${i}`, product_type: `Type ${i}` }));
        const text = signalsFromProducts(JSON.stringify({ products: many }));
        assert.ok(text.length <= SIGNAL_BUDGET, `got ${text.length}`);
        assert.match(text, /Products: 12 or more listed/);
    });

    it('reads checks and copy from a homepage', () => {
        const html = `<html><head><meta property="og:site_name" content="Acme Candles">
            <meta name="description" content="Hand-poured soy candles made in small batches in Portland, Oregon.">
            <script src="https://cdn.shopify.com/s/files/theme.js"></script></head>
            <body><main><h1>Candles that smell like the woods</h1>
            <p>Every candle is poured by hand in our Portland studio using soy wax and cotton wicks.</p>
            <a href="/products/cedar-candle">Cedar Candle</a><span>$24.00</span>
            <p>We also offer wholesale pricing for shops and cafes that want to stock our range.</p>
            <form action="/cart/add"><button>Add to cart</button></form></main></body></html>`;
        const text = signalsFromHomepage(html, 'https://acme.example/');
        assert.match(text, /^Source: homepage\nChecks: built on Shopify, cart or checkout present, 1 product links, prices shown, wholesale or B2B wording present/);
        assert.match(text, /Name: Acme Candles/);
        assert.match(text, /Headline: Candles that smell like the woods/);
        assert.ok(text.length <= SIGNAL_BUDGET);
    });

    it('flags a password-locked storefront and rejects an empty shell', () => {
        const locked = signalsFromHomepage('<html><body><main><h1>Opening soon</h1></main></body></html>', 'https://acme.example/password');
        assert.match(locked, /storefront is password-locked/);
        assert.equal(signalsFromHomepage('<html><body><div id="root"></div></body></html>', 'https://acme.example/'), null);
        assert.equal(signalsFromHomepage('', 'https://acme.example/'), null);
    });

    it('reads a Context.dev markdown page', () => {
        const md = `# Acme Candles\n\n![hero](https://cdn.shopify.com/a.jpg)\n\nEvery candle is poured by hand in our Portland studio using soy wax and cotton wicks.\n\n[Cedar Candle](https://acme.example/products/cedar-candle) $24.00\n\n[Add to cart](https://acme.example/cart)\n\nFree returns on every order placed within thirty days of delivery.`;
        const text = signalsFromMarkdown(md);
        assert.match(text, /^Source: homepage \(rendered\)\nChecks: built on Shopify, cart or checkout present, 1 product links, prices shown/);
        assert.match(text, /Headline: Acme Candles/);
        assert.equal(signalsFromMarkdown('# Hi'), null);
    });

    it('builds a single-predicate Decisions request', () => {
        const req = buildQualifyRequest('acme.example', 'Source: homepage');
        assert.equal(req.input, 'Store: acme.example\nSource: homepage');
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
