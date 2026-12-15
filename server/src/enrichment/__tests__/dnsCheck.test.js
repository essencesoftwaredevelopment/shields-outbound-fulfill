import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDnsMiss } from '../dnsCheck.js';

describe('isDnsMiss', () => {
    it('treats a missing name as a miss', () => {
        assert.equal(isDnsMiss({ code: 'ENOTFOUND' }), true);
        assert.equal(isDnsMiss({ code: 'ENODATA' }), true);
    });

    it('does not treat a timeout or resolver failure as a miss', () => {
        assert.equal(isDnsMiss({ code: 'DNS_TIMEOUT' }), false);
        assert.equal(isDnsMiss({ code: 'ESERVFAIL' }), false);
        assert.equal(isDnsMiss({ code: 'EAI_AGAIN' }), false);
    });
});
