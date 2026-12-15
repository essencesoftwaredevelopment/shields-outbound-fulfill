/** DNS results written per statement. Also the most a timed-out step can lose. */
export const DNS_STATUS_FLUSH_SIZE = 500;

/**
 * Collects DNS results and writes them while the lookups are still running, one
 * statement at a time (the lookup loop is concurrent; the pool is small). A step
 * that times out keeps what was written, and its retry checks only the rest.
 */
export function createDnsResultWriter(write, flushSize = DNS_STATUS_FLUSH_SIZE) {
    let buckets = { live: [], dead: [], unknown: [] };
    let buffered = 0;
    let chain = Promise.resolve();
    let failure = null;

    const flush = () => {
        if (buffered > 0) {
            const batch = buckets;
            buckets = { live: [], dead: [], unknown: [] };
            buffered = 0;
            chain = chain.then(() => write(batch)).catch((err) => {
                failure = failure || err;
            });
        }
        return chain;
    };

    return {
        /** Resolves once the result is safely queued; waits on the write when a batch is full. */
        async add(result) {
            if (failure) throw failure;
            const bucket = buckets[result?.status];
            if (!bucket || !result.domain) return;
            bucket.push(result.domain);
            buffered += 1;
            if (buffered >= flushSize) {
                await flush();
                if (failure) throw failure;
            }
        },
        /** Write whatever is left and surface any write error. */
        async close() {
            await flush();
            if (failure) throw failure;
        }
    };
}
