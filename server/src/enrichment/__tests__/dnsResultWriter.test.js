import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDnsResultWriter } from '../dnsResultWriter.js';

const result = (i, status = 'live') => ({ domain: `store${i}.com`, status });

describe('createDnsResultWriter', () => {
    it('writes a full batch while results are still arriving', async () => {
        const written = [];
        const writer = createDnsResultWriter(async (batch) => { written.push(batch); }, 3);
        await writer.add(result(1));
        await writer.add(result(2, 'dead'));
        assert.equal(written.length, 0);
        await writer.add(result(3));
        assert.deepEqual(written, [{ live: ['store1.com', 'store3.com'], dead: ['store2.com'], unknown: [] }]);
    });

    it('writes the remainder on close', async () => {
        const written = [];
        const writer = createDnsResultWriter(async (batch) => { written.push(batch); }, 3);
        await writer.add(result(1, 'unknown'));
        await writer.close();
        assert.deepEqual(written, [{ live: [], dead: [], unknown: ['store1.com'] }]);
    });

    it('never runs two writes at once and loses nothing under concurrency', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const seen = [];
        const writer = createDnsResultWriter(async (batch) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 2));
            seen.push(...batch.live);
            inFlight -= 1;
        }, 4);
        await Promise.all(Array.from({ length: 50 }, (_, i) => writer.add(result(i))));
        await writer.close();
        assert.equal(maxInFlight, 1);
        assert.equal(new Set(seen).size, 50);
    });

    it('surfaces a failed write so the step fails and retries', async () => {
        const writer = createDnsResultWriter(async () => { throw new Error('db down'); }, 1);
        await assert.rejects(writer.add(result(1)), /db down/);
        await assert.rejects(writer.close(), /db down/);
    });

    it('ignores results without a domain or a known status', async () => {
        const written = [];
        const writer = createDnsResultWriter(async (batch) => { written.push(batch); }, 1);
        await writer.add({ status: 'live' });
        await writer.add({ domain: 'a.com', status: 'weird' });
        await writer.close();
        assert.equal(written.length, 0);
    });
});
