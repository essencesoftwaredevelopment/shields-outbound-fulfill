#!/usr/bin/env node
/**
 * Runs the production site-opener module (services/personalization/siteOpener) on a list of
 * stores and writes a sheet to mark: which tier each line came from, and the line.
 *
 *   node src/spikes/opener-lab/site-opener-test.js [--domains a.com,b.com] [--label name]
 * Default domains: the 30 reaction-test stores.
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { resolveKeys } from './keys.js';
import { createSiteOpener } from '../../services/personalization/siteOpener/index.js';
import { personalizationCostUsd } from '../../services/aiModels.js';
import { SERVER_ROOT } from './config.js';

const args = Object.fromEntries(
    process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const DEFAULT = 'aminoz.com.au autoforgo.com cliosilks.com colibriusa.com drinksashet.com easternleaves.com exploreroam.com fairwellcollective.com ginaitalian.com gladhud.nu inanyc.com inspiredesignsshop.com kondorpickleball.com laek.co mainandmerseyhomestore.ca maisonemali.fr mindfulvessel.com missionessentialgear.com pcmautomotive.com pelliabeauty.com rappid.run realpowerofmovement.com roofspace.de sagespacetechnologies.com shopenergize.com suburban.com.hk uprooted.com.au vinearts.ca yellowbirdfs.com znutty.com'.split(' ');
const domains = args.domains ? args.domains.split(',') : DEFAULT;
const model = args.model || 'gpt-6-luna';
const OUT = path.join(SERVER_ROOT, 'tmp', 'opener-lab', 'site-opener', args.label || 'run');

const keys = await resolveKeys();
const usage = { input: 0, output: 0, calls: 0 };
const opener = createSiteOpener({ apiKey: keys.openai, model, log: (m) => console.log(m), usage });
const limit = pLimit(20);
const t0 = Date.now();
const results = await Promise.all(
    domains.map((d, i) =>
        limit(async () => {
            const r = await opener(d).catch((err) => ({ line: null, tier: null, error: err.message, tried: [], statuses: {} }));
            return { n: i + 1, domain: d, ...r };
        })
    )
);

const tiers = { about: 0, homepage: 0, products: 0, none: 0 };
for (const r of results) tiers[r.tier || 'none'] += 1;
const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const csv = [
    ['n', 'domain', 'opening_line', 'send (yes/no)', 'note', 'from', 'detail', 'tried', 'statuses'].join(','),
    ...results.map((r) =>
        [r.n, r.domain, r.line || '', '', '', r.tier || 'none', r.detail || '', r.tried.join('>'), JSON.stringify(r.statuses)].map(esc).join(',')
    )
].join('\n');
await fs.mkdir(OUT, { recursive: true });
await fs.writeFile(path.join(OUT, 'sheet.csv'), csv);
await fs.writeFile(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));

console.log('\n--- lines ---');
for (const r of results) console.log(`${String(r.n).padStart(2)} ${r.domain.padEnd(28)} [${(r.tier || 'none').padEnd(8)}] ${r.line || ''}`);
console.log('\ntiers', tiers, `| ${usage.calls} model calls | $${personalizationCostUsd(model, usage.input, usage.output).toFixed(4)} | ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log('sheet:', path.join(OUT, 'sheet.csv'));
