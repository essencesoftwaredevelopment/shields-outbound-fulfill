/**
 * Normalize domain text for consistent deduping and joins.
 * Canonical form:
 * - lowercase + trimmed
 * - protocol removed (http/https/etc)
 * - path/query/hash removed
 * - trailing dot and port removed
 * - leading "www." removed
 */
export function normalizeDomain(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return '';

    // If a full email is provided by mistake, use the domain part.
    const emailDomain = raw.includes('@') ? raw.split('@').pop() : raw;

    // Remove scheme/protocol and protocol-relative prefix.
    const withoutScheme = String(emailDomain || '')
        .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
        .replace(/^\/\//, '');

    // Keep only host-like part before path/query/hash.
    let host = withoutScheme.split(/[/?#]/, 1)[0] || '';
    host = host.replace(/\.$/, ''); // drop trailing dot
    host = host.replace(/:\d+$/, ''); // drop :port
    host = host.trim();

    if (!host) return '';
    return host.startsWith('www.') ? host.slice(4) : host;
}

/** Personal mailbox domains: an email here says nothing about the company. */
export const FREE_EMAIL_DOMAINS = new Set([
    'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'live.nl', 'msn.com', 'yahoo.com',
    'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'hey.com'
]);

/** The email's domain when it is a company domain, else '' (free mail or no domain). */
export function companyEmailDomain(email) {
    const raw = String(email || '').trim().toLowerCase();
    const at = raw.lastIndexOf('@');
    if (at < 1) return '';
    const domain = raw.slice(at + 1);
    if (!domain.includes('.') || FREE_EMAIL_DOMAINS.has(domain)) return '';
    return domain;
}
