/**
 * Whose inbox is this? Compares a contact's stored name with their email address
 * and reads the real name off the lead's own reply. Pure: no DB / network.
 */
import { stripQuotedHistory } from './threadMessages.js';

function plain(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function words(value) {
    return plain(value).split(/[^a-z]+/).filter(Boolean);
}

function localPart(email) {
    return String(email || '').split('@')[0].split('+')[0];
}

/** "Matt Stoker" / "Matthew Stoker" / "M Stoker" fit matt@, mstoker@ and ms@; "David Joseph" does not. */
export function nameFitsEmail(fullName, email) {
    const name = words(fullName);
    const local = words(localPart(email));
    if (!name.length || !local.length) return false;
    const joined = local.join('');
    if (joined === name.map((w) => w[0]).join('')) return true;
    return name.some((n) => n.length >= 3 && joined.includes(n))
        || name.some((n) => local.some((l) => l.length >= 3 && n.startsWith(l)));
}

/**
 * The name that belongs to this address, or null to leave the stored one alone.
 * Only speaks up when the stored name does not fit the email, and only with a
 * name whose first name is in the address: the line the lead signed with, else
 * the first name our campaign greeted them by.
 *
 * @param {{ fullName?: string | null, email?: string | null, replyText?: string | null, campaignFirstName?: string | null }} args
 * @returns {string | null}
 */
export function correctedContactName({ fullName, email, replyText, campaignFirstName }) {
    if (nameFitsEmail(fullName, email)) return null;
    const first = words(localPart(email))[0];
    if (!first || first.length < 3) return null;

    const own = stripQuotedHistory(String(replyText || '')
        .replace(/<br\s*\/?>|<\/(?:p|div|td|tr|li)>/gi, '\n')
        .replace(/<\/?[a-z][^>]*>/gi, ''));
    for (const raw of own.split(/\r?\n/)) {
        const line = raw.replace(/[*_]/g, '').trim().replace(/[,.]$/, '');
        // Two or three capitalised words and nothing else: a signature line.
        if (!/^\p{Lu}[\p{L}'’-]+(?: \p{Lu}\.?)?(?: \p{Lu}[\p{L}'’-]+){1,2}$/u.test(line)) continue;
        if (words(line)[0] === first) return line;
    }

    const greeted = String(campaignFirstName || '').trim();
    return greeted && words(greeted)[0] === first ? greeted : null;
}
