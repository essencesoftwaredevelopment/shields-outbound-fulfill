/**
 * Turns a cached brand bundle into the text a candidate prompt sees. Every
 * prompt gets exactly this text, so comparisons stay consistent.
 */
import { stripHtml } from '../../services/personalization/strategies/ecom.js';

const MAX_PRODUCTS = 12;
const MAX_DESCRIPTION_CHARS = 400;
const MAX_PAGE_CHARS = 3500;

/** Markdown page → readable text: no images, links reduced to their text, nav noise trimmed. */
export function pageText(markdown, maxChars = MAX_PAGE_CHARS) {
    const seen = new Set();
    const lines = String(markdown || '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter((l) => {
            if (l.replace(/[#*_>\-|\s]/g, '').length < 3) return false;
            const key = l.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    let out = '';
    for (const line of lines) {
        if (out.length + line.length + 1 > maxChars) break;
        out += `${line}\n`;
    }
    return out.trim();
}

function priceRange(variants = []) {
    const prices = variants.map((v) => Number(v.price)).filter((n) => Number.isFinite(n) && n > 0);
    if (!prices.length) return '';
    const lo = Math.min(...prices);
    const hi = Math.max(...prices);
    return lo === hi ? `$${lo}` : `$${lo}–$${hi}`;
}

export function buildContext(bundle) {
    const parts = [`Store: ${bundle.domain}`];

    const products = (bundle.products?.items || []).slice(0, MAX_PRODUCTS);
    if (products.length) {
        parts.push('## Products');
        products.forEach((p, i) => {
            const meta = [p.product_type, priceRange(p.variants)].filter(Boolean).join(' · ');
            const desc = stripHtml(p.body_html || '').slice(0, MAX_DESCRIPTION_CHARS);
            parts.push(`${i + 1}. ${p.title}${meta ? ` (${meta})` : ''}${desc ? `\n${desc}` : ''}`);
        });
    }

    const home = pageText(bundle.web?.homepage?.markdown);
    if (home) parts.push(`## Homepage\n${home}`);

    const about = pageText(bundle.web?.about?.markdown);
    if (about) parts.push(`## About page (${bundle.web.about.url})\n${about}`);

    return parts.join('\n\n');
}
