/**
 * The human labels: every labelled line from the calibration sheets
 * (opener_calibration_labels.csv, labels-edits.csv, labels-round*.csv), with
 * its store information and whether it passes the code checks.
 */
import fs from 'fs/promises';
import path from 'path';
import { parse } from 'csv-parse/sync';
import { PATHS } from './config.js';
import { buildContext } from './context.js';
import { codeChecks } from './checks.js';

export const FOLDS = 5;
export const CAL_DIR = path.join(PATHS.out, 'calibration');

export async function loadLabelledLines({ log = () => {} } = {}) {
    const sheets = (await fs.readdir(CAL_DIR))
        .filter((f) => f === 'opener_calibration_labels.csv' || f === 'labels-edits.csv' || /^labels-round\d+\.csv$/.test(f))
        .sort();
    const rows = [];
    for (const f of sheets) rows.push(...parse(await fs.readFile(path.join(CAL_DIR, f)), { columns: true, trim: true }));
    log(`Sheets: ${sheets.join(', ')}`);
    const labelled = rows.filter((r) => /^(y|n|yes|no|pass|fail)$/i.test(r.pass));
    if (labelled.length < rows.length) log(`Skipping ${rows.length - labelled.length} unlabelled lines`);
    const lines = [];
    for (const r of labelled) {
        const bundle = JSON.parse(await fs.readFile(path.join(PATHS.cache, `${r.domain}.json`), 'utf8'));
        lines.push({
            id: r.id,
            domain: r.domain,
            line: r.opening_line,
            label: /^(y|yes|pass)$/i.test(r.pass),
            feedback: r.feedback || '',
            codeOk: !codeChecks({ opening_line: r.opening_line }).failures.length,
            context: buildContext(bundle)
        });
    }
    return lines;
}

export function seededShuffle(arr, seed) {
    let a = [...seed].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 2654435761) >>> 0, 1779033703);
    const rand = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

/** Brand-grouped folds, balanced on pass count first, then line count. */
export function assignFolds(lines) {
    const byDomain = new Map();
    for (const l of lines) byDomain.set(l.domain, [...(byDomain.get(l.domain) || []), l]);
    const groups = seededShuffle([...byDomain.values()], 'opener-lab-judge-folds-v1').sort(
        (a, b) => b.filter((l) => l.label).length - a.filter((l) => l.label).length || b.length - a.length
    );
    const folds = Array.from({ length: FOLDS }, () => ({ passes: 0, lines: 0 }));
    for (const g of groups) {
        const passes = g.filter((l) => l.label).length;
        const f = folds
            .map((x, i) => ({ ...x, i }))
            .sort((x, y) => (passes ? x.passes - y.passes : 0) || x.lines - y.lines)[0].i;
        folds[f].passes += passes;
        folds[f].lines += g.length;
        for (const l of g) l.fold = f;
    }
    return folds;
}
