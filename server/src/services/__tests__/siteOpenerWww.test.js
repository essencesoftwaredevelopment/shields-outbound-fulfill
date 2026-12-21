import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSiteOpener } from '../personalization/siteOpener/index.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const LINE = 'Saw that you hand pour every candle in small batches in your Vermont barn.';
const HOME = `<html><head><title>Barn Candles</title></head><body><h1>Hand poured candles</h1><p>${'We hand pour every candle in small batches in our Vermont barn. '.repeat(8)}</p></body></html>`;
const FEED = JSON.stringify({ products: [{ title: 'Cedar Candle', product_type: 'Candles', body_html: '<p>Hand poured in our Vermont barn with soy wax and a cotton wick.</p>', variants: [{ price: '24.00' }] }] });

/** `hosts` maps a host to its handler; any other host refuses the connection. */
function stub(hosts) {
    const asked = [];
    const prompts = [];
    globalThis.fetch = async (input, init) => {
        const { hostname, pathname } = new URL(String(input?.url || input));
        if (hostname === 'api.openai.com') {
            prompts.push(String(init?.body));
            return new Response(JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ opening_line: LINE, detail: 'hand poured' }) } }],
                usage: { prompt_tokens: 10, completion_tokens: 10 }
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        asked.push(hostname + pathname);
        if (!hosts[hostname]) throw new TypeError('fetch failed');
        return hosts[hostname](pathname);
    };
    const opener = createSiteOpener({ apiKey: 'test', model: 'gpt-5-mini', usage: { input: 0, output: 0, calls: 0 } });
    return { opener, asked, prompts };
}

describe('first lines for stores that only work on www', () => {
    it('writes the line from the www homepage, still under the bare domain', async () => {
        const { opener, prompts } = stub({ 'www.acme.com': () => new Response(HOME) });
        const result = await opener('acme.com');
        assert.equal(result.line, LINE);
        assert.equal(result.tier, 'homepage');
        assert.deepEqual(result.statuses, { home: 'error', wwwHome: 200 });
        assert.match(prompts[0], /Store: acme\.com/);
    });

    it('reads the product feed on www too', async () => {
        const { opener, asked } = stub({
            'www.acme.com': (path) => (path === '/products.json' ? new Response(FEED) : new Response('', { status: 403 }))
        });
        const result = await opener('acme.com');
        assert.equal(result.tier, 'products');
        assert.deepEqual(asked, ['acme.com/', 'www.acme.com/', 'www.acme.com/products.json']);
    });

    it('leaves www alone when the bare domain answers, even with an error page', async () => {
        const ok = stub({ 'acme.com': () => new Response(HOME) });
        await ok.opener('acme.com');
        assert.ok(ok.asked.every((url) => !url.startsWith('www.')));
        const blocked = stub({ 'acme.com': () => new Response('', { status: 403 }) });
        await blocked.opener('acme.com');
        assert.ok(blocked.asked.every((url) => !url.startsWith('www.')));
    });

    it('gives no line and makes no paid call when neither address connects', async () => {
        const { opener, prompts } = stub({});
        const result = await opener('acme.com');
        assert.equal(result.line, null);
        assert.equal(prompts.length, 0);
    });
});
