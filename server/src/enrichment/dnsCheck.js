import { Resolver } from 'dns/promises';
import { DNS_QUERY_TIMEOUT_MS } from './domainPrepConfig.js';

// dns.lookup asks Vercel's resolver for IPv4 and IPv6 together, and that
// answer takes about 2s. One IPv4 query to 1.1.1.1 does not. It follows a CNAME.
const resolver = new Resolver();
resolver.setServers(['1.1.1.1', '1.0.0.1']);

function withDnsTimeout(promise, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            const err = new Error(`DNS lookup timeout after ${timeoutMs}ms`);
            err.code = 'DNS_TIMEOUT';
            reject(err);
        }, timeoutMs);
        promise.then(
            (value) => { clearTimeout(timeout); resolve(value); },
            (error) => { clearTimeout(timeout); reject(error); }
        );
    });
}

/** A name that does not exist. Timeouts and resolver failures are not misses. */
export function isDnsMiss(error) {
    const code = String(error?.code || '').toUpperCase();
    return ['ENOTFOUND', 'ENODATA', 'ENONAME', 'EAI_NONAME', 'NXDOMAIN', 'NOTFOUND', 'NODATA'].includes(code);
}

/**
 * One IPv4 query. A timeout or resolver failure stays unknown; only a real miss is dead.
 */
export async function checkDomainDns(domain) {
    try {
        const addresses = await withDnsTimeout(resolver.resolve4(domain), DNS_QUERY_TIMEOUT_MS);
        if (Array.isArray(addresses) && addresses.length > 0) return { domain, status: 'live' };
        return { domain, status: 'dead' };
    } catch (error) {
        if (isDnsMiss(error)) return { domain, status: 'dead' };
        return { domain, status: 'unknown', codes: [String(error?.code || 'ERR')] };
    }
}
