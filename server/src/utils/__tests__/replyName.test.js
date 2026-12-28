import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { correctedContactName, nameFitsEmail } from '../replyName.js';

describe('nameFitsEmail', () => {
    it('accepts the ways a name shows up in an address', () => {
        for (const email of ['matt@x.com', 'mstoker@x.com', 'matt.stoker@x.com', 'ms@x.com']) {
            assert.equal(nameFitsEmail('Matthew Stoker', email), true, email);
        }
        assert.equal(nameFitsEmail('Frédéric Fekkai', 'frederic@x.com'), true);
        assert.equal(nameFitsEmail('David Joseph', 'matt@x.com'), false);
    });
});

describe('correctedContactName', () => {
    const wrong = { fullName: 'David Joseph', email: 'matt@x.com' };

    it('takes the signature that matches the address', () => {
        assert.equal(correctedContactName({ ...wrong, replyText: "I'd love to.\n\nMatt Stoker\n(801) 555-0188", campaignFirstName: 'Matt' }), 'Matt Stoker');
        assert.equal(correctedContactName({ ...wrong, replyText: '<div>Yes</div><div>*Matt Stoker*</div>' }), 'Matt Stoker');
    });

    it('falls back to the first name the campaign used', () => {
        assert.equal(correctedContactName({ ...wrong, replyText: 'Sure', campaignFirstName: 'Matt' }), 'Matt');
    });

    it('leaves the name alone without proof', () => {
        assert.equal(correctedContactName({ ...wrong, replyText: 'Sure\n\nAnna Smith', campaignFirstName: 'David' }), null);
        assert.equal(correctedContactName({ fullName: 'David Joseph', email: 'info@x.com', replyText: 'Matt Stoker', campaignFirstName: 'Matt' }), null);
        assert.equal(correctedContactName({ fullName: 'Matthew Stoker', email: 'matt@x.com', replyText: 'Matt Stoker' }), null);
        assert.equal(correctedContactName({ ...wrong, replyText: 'Ok\n\nOn Mon, Dec 28, 2026 Megan wrote:\n> Matt Stoker' }), null);
    });
});
