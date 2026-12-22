/**
 * Signed lead links for the Klaviyo assessment (essenceretention.com/klaviyo-assessment).
 *
 * A lead code is contacts.id plus an HMAC signature: `1041-55eWphgNnMSb_TyR`.
 * The signature stops anyone reaching other leads by changing the number, and
 * nothing is stored, so there is no column or migration behind it.
 *
 * Kept free of server-only packages: the Vercel workflows import this through
 * followUpSender.js and interestedAutoResponder.js.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

export const ASSESSMENT_URL = 'https://essenceretention.com/klaviyo-assessment';

const CODE_RE = /^([1-9]\d{0,17})-([\w-]{16})$/;
const ASSESSMENT_LINK_RE = /https?:\/\/(?:www\.)?essenceretention\.com\/klaviyo-assessment(?![\w-])[^\s"'<>()[\]{}]*/gi;

function sign(contactId, secret) {
    return createHmac('sha256', secret)
        .update(`assessment:${contactId}`)
        .digest('base64url')
        .slice(0, 16);
}

/** Code for a contact, or null when no secret is configured. */
export function makeLeadCode(contactId, secret = env.ASSESSMENT_LINK_SECRET) {
    const id = String(contactId ?? '');
    if (!secret || !/^[1-9]\d{0,17}$/.test(id)) return null;
    return `${id}-${sign(id, secret)}`;
}

/** Contact id from a code, or null when the code is malformed or not ours. */
export function readLeadCode(code, secret = env.ASSESSMENT_LINK_SECRET) {
    if (!secret || typeof code !== 'string') return null;
    const match = CODE_RE.exec(code.trim());
    if (!match) return null;
    const expected = Buffer.from(sign(match[1], secret));
    return timingSafeEqual(Buffer.from(match[2]), expected) ? match[1] : null;
}

/** Assessment link for a contact. Without a secret it is the plain page. */
export function buildAssessmentUrl(contactId, secret = env.ASSESSMENT_LINK_SECRET) {
    const code = makeLeadCode(contactId, secret);
    return code ? `${ASSESSMENT_URL}?lead=${code}` : ASSESSMENT_URL;
}

/**
 * Replace every assessment link in a draft with the one from its prompt. The
 * model copies the code by hand, and one wrong character breaks the link.
 */
export function pinAssessmentLinks(text, prompt) {
    const source = text == null ? '' : String(text);
    const trim = (link) => link.replace(/[.,;:!?]+$/, '');
    const signed = (String(prompt || '').match(ASSESSMENT_LINK_RE) || [])
        .map(trim)
        .find((link) => link.includes('?lead='));
    if (!signed) return source;
    return source.replace(ASSESSMENT_LINK_RE, (link) => signed + link.slice(trim(link).length));
}

/** Drop lead codes from assessment links, for an email going to someone other than the lead. */
export function unsignAssessmentLinks(text) {
    return (text == null ? '' : String(text)).replace(/(\/klaviyo-assessment)\?lead=[1-9]\d{0,17}-[\w-]{16}/gi, '$1');
}
