import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { addPhoneToCloseContact } from '../close.js';

it("puts the lead's own number first and keeps the others", async () => {
    const writes = [];
    mock.method(globalThis, 'fetch', async (url, init = {}) => {
        if (init.method === 'PUT') writes.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: 'cont_1', phones: [{ phone: '+34600000000', type: 'mobile' }] }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
        });
    });
    await addPhoneToCloseContact('key', 'cont_1', '+18015550188', { first: true });
    await addPhoneToCloseContact('key', 'cont_1', '+18015550188');
    assert.deepEqual(writes.map((w) => w.phones.map((p) => p.phone)), [
        ['+18015550188', '+34600000000'],
        ['+34600000000', '+18015550188']
    ]);
    mock.restoreAll();
});
