/**
 * The phone number a lead typed in their own reply, usually their signature.
 * Pure: no DB / network.
 */
import { stripQuotedHistory } from './threadMessages.js';

// +<country> number, or a 10-digit US/Canada number written 3-3-4.
const NUMBER_RE = /(?<![\d+/=])(?:\+(?!1[ \t().-]*\d{3})\d(?:[ \t().-]*\d){7,14}|(?:\+?1[ \t.-]*)?(?:\([2-9]\d{2}\)|[2-9]\d{2})[ \t.-]*[2-9]\d{2}[ \t.-]*\d{4})(?!\d|[ \t.-]\d)/g;
const TOLL_FREE_RE = /^\+18(?:00|33|44|55|66|77|88)/;
const MOBILE_LABEL_RE = /(?:\b(?:cell|cellular|mobile|mob|whatsapp|text)\b|(?:^|[^\w'’])[cm](?=[ \t]*[:.|)]))[^\w]*(?:\w{2}[^\w]*)?$/i;
// Not the lead's own phone: a desk or shop line, a fax, or an id that looks like a number.
const OTHER_LABEL_RE = /(?:\b(?:office|work|tel|main|store|shop|landline|fax|toll[ -]?free|mex|vat|ein|order|invoice|tracking|ticket|account|company number)\b|(?:^|[^\w'’])[woft](?=[ \t]*[:.|)]))[^\d]*$/i;
const MOBILE_SUFFIX_RE = /^[ \t]*[-(|]?[ \t]*(?:c|m|cell|mobile)\b/i;
const OTHER_SUFFIX_RE = /^[ \t]*[-(|]?[ \t]*(?:o|w|f|office|work|fax)\b/i;

function toPlainText(text) {
    return String(text || '')
        .replace(/<br\s*\/?>|<\/(?:p|div|td|tr|li)>/gi, '\n')
        .replace(/<\/?[a-z][^>]*>/gi, '')
        .replace(/&nbsp;|\u00a0/g, ' ')
        .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
        // Markdown bold from HTML-to-text mail clients.
        .replace(/\*/g, '');
}

function toE164(raw) {
    const international = raw.trim().startsWith('+');
    // "+44 (0)20 …": the 0 is only dialled inside the country.
    const digits = (international ? raw.replace(/\(0\)/, '') : raw).replace(/\D/g, '');
    if (international) return `+${digits}`;
    return digits.length === 10 ? `+1${digits}` : `+${digits}`;
}

/**
 * A number labelled cell/mobile wins, then the first unlabelled one. Office,
 * fax and toll-free numbers are ignored, and so is a local number from outside
 * the US/Canada (no country code to dial it with).
 *
 * @param {string | null | undefined} replyText the lead's reply, quoted history included
 * @returns {string | null} E.164
 */
export function phoneFromReply(replyText) {
    const own = stripQuotedHistory(toPlainText(replyText));
    let fallback = null;
    for (const line of own.split(/\r?\n/)) {
        if (/^\s*>/.test(line)) continue;
        // Quoting starts at the very top: everything below is our own email.
        if (/^\s*On .+wrote:\s*$/.test(line)) break;
        let from = 0;
        for (const match of line.matchAll(NUMBER_RE)) {
            const before = line.slice(from, match.index);
            const after = line.slice(match.index + match[0].length);
            from = match.index + match[0].length;
            const number = toE164(match[0]);
            if (TOLL_FREE_RE.test(number)) continue;
            if (MOBILE_LABEL_RE.test(before) || MOBILE_SUFFIX_RE.test(after)) return number;
            if (OTHER_LABEL_RE.test(before) || OTHER_SUFFIX_RE.test(after)) continue;
            fallback ||= number;
        }
    }
    return fallback;
}
