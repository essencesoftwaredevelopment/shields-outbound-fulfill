import { promises as dns } from 'dns';
import { DNS_QUERY_TIMEOUT_MS } from './domainPrepConfig.js';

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
 * One OS lookup, then MX only when the name itself is missing.
 * Four parallel c-ares queries at high concurrency flooded the resolver and
 * came back as timeouts, which were then saved as "unknown" for live stores.
 */
export async function checkDomainDns(domain) {
    try {
        const addresses = await withDnsTimeout(dns.lookup(domain, { all: true }), DNS_QUERY_TIMEOUT_MS);
        if (Array.isArray(addresses) && addresses.length > 0) return { domain, status: 'live' };
    } catch (error) {
        if (!isDnsMiss(error)) {
            return { domain, status: 'unknown', codes: [String(error?.code || 'ERR')] };
        }
    }

    try {
        const mx = await withDnsTimeout(dns.resolveMx(domain), DNS_QUERY_TIMEOUT_MS);
        if (Array.isArray(mx) && mx.length > 0) return { domain, status: 'live' };
        return { domain, status: 'dead' };
    } catch (error) {
        if (isDnsMiss(error)) return { domain, status: 'dead' };
        return { domain, status: 'unknown', codes: [String(error?.code || 'ERR')] };
    }
}
