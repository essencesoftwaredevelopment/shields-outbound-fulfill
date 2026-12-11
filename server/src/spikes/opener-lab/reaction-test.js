#!/usr/bin/env node
/**
 * Opener lab: one-off test of a reaction prompt (default prompts/v8-reactions.md), no loop.
 *
 * From server/: node src/spikes/opener-lab/reaction-test.js [--prompt v8-reactions] [--stores 30] [--efforts minimal,low]
 *     [--model gpt-6-luna] [--source cache|live] [--label name]
 *
 * --source live fetches each store now with plain GETs and the fetch spike's parser
 * (src/spikes/fetch-spike/vercel/lib/parse.js) instead of the cached Context.dev text; the store text
 * each line was written from is saved under contexts/.
 *
 * Stores: the 15 optimisation stores used for the v6 test (spread across the alphabet), then the
 * rest spread across the remaining optimisation stores. One gpt-5-mini call per line, as production
 * would make it: system = the prompt, user = the store data plus a last reminder. The model returns
 * the detail and the letter of the kind it chose before the line. Each reasoning effort runs on the
 * same stores and the report puts them side by side.
 *
 * Before any check runs, em dashes in the line become commas (production would do the same).
 * Hard checks: the shared code checks plus a 24-word cap, no quotation marks and no spaced dashes.
 * The compliment check is reported separately.
 *
 * Writes tmp/opener-lab/reaction-test/<prompt>/{results.json, report.md}.
 */
import fs from 'fs/promises';
import path from 'path';
import pLimit from 'p-limit';
import { OpenAI } from 'openai';
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';
import { buildContext } from './context.js';
import { codeChecks, normaliseForMatch, wordCount } from './checks.js';
import { costOf } from './generate.js';
import { initJudge, isCompliment } from './judge.js';

const args = Object.fromEntries(
    process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const PROMPT = args.prompt || 'v8-reactions';
const TOTAL = Number(args.stores || 30);
const EFFORTS = (args.efforts || 'minimal,low').split(',');
const MODEL = args.model || OPENAI.generatorModel;
const SOURCE = args.source || 'cache';
const FIRST = 15; // the v6 test's stores
const ANGLES = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const MAX_WORDS = 24;
const REMINDER = 'Reminder: English only, no dashes, no quotation marks, 24 words max.';
const OUT = path.join(PATHS.out, 'reaction-test', args.label ? `${PROMPT}-${args.label}` : PROMPT);

const SCHEMA = {
    name: 'opener',
    strict: true,
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['detail', 'angle', 'opening_line'],
        properties: {
            detail: { type: 'string' },
            angle: { type: 'string', enum: ANGLES },
            opening_line: { type: ['string', 'null'] }
        }
    }
};

const log = (...a) => console.log('[opener-lab:reaction-test]', ...a);

/** Em dashes become commas: " — " and "—" alike. */
const dashToComma = (line) => line.replace(/\s*—\s*/g, ', ').replace(/ ,/g, ',');

/** Hard-check failures beyond the shared code checks. */
function extraChecks(line) {
    const failures = [];
    const n = wordCount(line);
    if (n > MAX_WORDS) failures.push(`over_24:${n}`);
    // Double quotation marks of any kind, or a single quote opening a quoted span (apostrophes are fine).
    if (/["“”„‟«»]|(^|\s)['‘]\S/.test(line)) failures.push('quote_marks');
    if (/\s[–-]\s/.test(line)) failures.push('dash');
    return failures;
}

// Words that carry no reaction on their own; a repeated phrase made only of these is ignored.
const GLUE = new Set(
    `a an the and or but of to in on at for with by from as into about than so it its is are was were be that this these
    those there here you your i me my we our they their them he she his her who which what how s t ve re d ll m not no`.split(/\s+/)
);

/** 1-3-word phrases and how many lines use each, skipping phrases made only of glue words. */
function repeatedPhrases(lines) {
    const counts = {};
    for (const line of lines) {
        const w = normaliseForMatch(line).split(' ').filter(Boolean);
        const seen = new Set();
        for (let n = 1; n <= 3; n++)
            for (let i = 0; i + n <= w.length; i++) {
                const g = w.slice(i, i + n);
                if (g.every((x) => GLUE.has(x) || /^\d+$/.test(x))) continue;
                seen.add(g.join(' '));
            }
        for (const p of seen) counts[p] = (counts[p] || 0) + 1;
    }
    return Object.entries(counts)
        .filter(([, c]) => c > 1)
        .sort((a, b) => b[1] - a[1] || b[0].split(' ').length - a[0].split(' ').length);
}

function summarise(rows) {
    const lines = rows.filter((r) => r.line);
    const failTally = {};
    for (const r of rows) for (const f of r.failures) failTally[f.split(':')[0]] = (failTally[f.split(':')[0]] || 0) + 1;
    const phrases = repeatedPhrases(lines.map((r) => r.line));
    const madeMe = lines.filter((r) => /\bmade me\b/i.test(r.line)).length;
    const smileOutsideB = lines.filter((r) => r.angle !== 'B' && /\b(smile|smiling|grin|grinning|laugh|laughing)\b/i.test(r.line)).length;
    return {
        pass: rows.filter((r) => !r.failures.length).length,
        failTally,
        complimentFalse: rows.filter((r) => r.compliment === false).length,
        dashesReplaced: rows.filter((r) => r.dashReplaced).length,
        angles: Object.fromEntries(ANGLES.map((a) => [a, rows.filter((r) => r.angle === a).length]).filter(([, n]) => n)),
        words: { min: Math.min(...lines.map((r) => r.words)), max: Math.max(...lines.map((r) => r.words)), mean: +(lines.reduce((s, r) => s + r.words, 0) / lines.length).toFixed(1) },
        madeMe,
        smileOutsideB,
        phrases: phrases.slice(0, 40)
    };
}

async function main() {
    const keys = await resolveKeys({ client: DEFAULT_CLIENT_ID });
    await keys.close();
    const client = new OpenAI({ apiKey: keys.openai, maxRetries: 4 });
    initJudge(keys.openai);
    const limit = pLimit(30);

    const split = JSON.parse(await fs.readFile(path.join(PATHS.datasets, 'split.json'), 'utf8'));
    const sorted = [...split.optimisation].sort((a, b) => a.domain.localeCompare(b.domain));
    const spread = (list, k) => Array.from({ length: k }, (_, i) => list[Math.round((i * (list.length - 1)) / Math.max(1, k - 1))]);
    const first = spread(sorted, FIRST);
    const firstSet = new Set(first.map((e) => e.domain));
    const picks = [...first, ...spread(sorted.filter((e) => !firstSet.has(e.domain)), TOTAL - FIRST)];
    const { fetchStoreContext } = SOURCE === 'live' ? await import('../fetch-spike/live.js') : {};
    const fetchLimit = pLimit(10);
    const stores = await Promise.all(
        picks.map((e) =>
            fetchLimit(async () => ({
                domain: e.domain,
                context:
                    SOURCE === 'live'
                        ? (await fetchStoreContext(e.domain)).context
                        : buildContext(JSON.parse(await fs.readFile(path.join(PATHS.cache, `${e.domain}.json`), 'utf8')))
            }))
        )
    );
    await fs.mkdir(path.join(OUT, 'contexts'), { recursive: true });
    for (const s of stores) await fs.writeFile(path.join(OUT, 'contexts', `${s.domain}.txt`), s.context);
    log(`Stores (${stores.length}): ${stores.map((s) => s.domain).join(', ')}`);

    const prompt = await fs.readFile(path.join(PATHS.prompts, `${PROMPT}.md`), 'utf8');
    let usd = 0;
    const byEffort = {};
    await Promise.all(
        EFFORTS.map(async (effort) => {
            byEffort[effort] = await Promise.all(
                stores.map((s, idx) =>
                    limit(async () => {
                        const completion = await client.chat.completions.create({
                            model: MODEL,
                            reasoning_effort: effort,
                            messages: [
                                { role: 'system', content: prompt },
                                { role: 'user', content: `${s.context}\n\n${REMINDER}` }
                            ],
                            response_format: { type: 'json_schema', json_schema: SCHEMA }
                        });
                        usd += costOf(completion.usage, MODEL).usd;
                        const out = JSON.parse(completion.choices[0].message.content);
                        const raw = out.opening_line?.trim() || null;
                        const line = raw ? dashToComma(raw) : null;
                        const checks = codeChecks({ opening_line: line });
                        const failures = checks.status === 'null' ? ['null'] : [...checks.failures, ...extraChecks(line)];
                        let compliment = null;
                        if (line) {
                            const c = await isCompliment(line);
                            usd += c.cost.usd;
                            compliment = c.compliment;
                        }
                        return {
                            n: idx + 1,
                            set: idx < FIRST ? 'same' : 'new',
                            domain: s.domain,
                            detail: out.detail,
                            angle: out.angle,
                            raw,
                            line,
                            dashReplaced: raw !== line,
                            words: line ? wordCount(line) : 0,
                            failures,
                            compliment
                        };
                    })
                )
            );
        })
    );

    const summaries = Object.fromEntries(EFFORTS.map((e) => [e, summarise(byEffort[e])]));
    await fs.mkdir(OUT, { recursive: true });
    await fs.writeFile(path.join(OUT, 'results.json'), JSON.stringify({ prompt: PROMPT, efforts: EFFORTS, summaries, byEffort, usd }, null, 2));

    const md = [`# ${PROMPT}: ${stores.length} stores, ${MODEL}, efforts ${EFFORTS.join(' vs ')}, store text from ${SOURCE === 'live' ? 'plain GET + parser' : 'cached Context.dev'}`, ''];
    md.push(`| | ${EFFORTS.join(' | ')} |`, `|---|${EFFORTS.map(() => '---').join('|')}|`);
    const row = (label, f) => md.push(`| ${label} | ${EFFORTS.map((e) => f(summaries[e])).join(' | ')} |`);
    row('Pass hard checks', (s) => `${s.pass}/${stores.length}`);
    row('Fail reasons', (s) => JSON.stringify(s.failTally));
    row('"made me"', (s) => `${s.madeMe}/${stores.length}`);
    row('smile/grin/laugh outside B', (s) => s.smileOutsideB);
    row('Compliment check false', (s) => s.complimentFalse);
    row('Em dashes replaced', (s) => s.dashesReplaced);
    row('Angles', (s) => JSON.stringify(s.angles));
    row('Words', (s) => `${s.words.min}–${s.words.max}, mean ${s.words.mean}`);
    row('Top phrases', (s) => s.phrases.slice(0, 12).map(([p, c]) => `${p} ${c}`).join(', '));
    md.push('');
    stores.forEach((s, i) => {
        md.push(`${i + 1}. [${i < FIRST ? 'same' : 'new'}] **${s.domain}**`);
        for (const e of EFFORTS) {
            const r = byEffort[e][i];
            md.push(
                `   - ${e} (${r.angle}: ${r.detail}; ${r.words}w): ${r.line ?? '(null)'}${r.failures.length ? `  [fails: ${r.failures.join(', ')}]` : ''}${r.compliment === false ? '  [compliment check: false]' : ''}${r.dashReplaced ? '  [em dash replaced]' : ''}`
            );
        }
    });
    await fs.writeFile(path.join(OUT, 'report.md'), md.join('\n'));

    // The review sheet: one row per line, with an empty send column for the labeller.
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    for (const e of EFFORTS) {
        const sheet = [['n', 'domain', 'opening_line', 'send (yes/no)', 'note', 'kind', 'detail', 'check_fails'].map(cell).join(',')];
        for (const r of byEffort[e])
            sheet.push([r.n, r.domain, r.line ?? '(null)', '', '', r.angle, r.detail, [...r.failures, ...(r.compliment === false ? ['compliment_check'] : [])].join(' ')].map(cell).join(','));
        await fs.writeFile(path.join(OUT, `sheet-${e}.csv`), `${sheet.join('\n')}\n`);
    }
    log(`Done; $${usd.toFixed(3)}. ${path.join(OUT, 'report.md')}`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
