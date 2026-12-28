import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { phoneFromReply } from '../replyPhone.js';

describe('phoneFromReply', () => {
    it('reads the number under the signature', () => {
        assert.equal(phoneFromReply("I'd love to discuss.\n\nMatt\n(801) 555-0188\n\nOn Mon, Dec 28, 2026 at 7:41 AM Megan <\nm@x.com> wrote:\n\n> Hey"), '+18015550188');
        assert.equal(phoneFromReply('<div>Matt</div><div>801.555.0188</div>'), '+18015550188');
        assert.equal(phoneFromReply('*818-555-0163*'), '+18185550163');
        assert.equal(phoneFromReply('Phone:  +61 (0) 439 555 190'), '+61439555190');
        assert.equal(phoneFromReply('UK +44 (0)207 555 2528'), '+442075552528');
    });

    it('prefers a cell and ignores office, fax and toll-free lines', () => {
        assert.equal(phoneFromReply('Phone: 812-555-3551\nCell: 812-555-2673'), '+18125552673');
        assert.equal(phoneFromReply('W: 905.555.4279\nM: 416.555.6359'), '+14165556359');
        assert.equal(phoneFromReply('817-555-0017 o\n817-555-4922 c'), '+18175554922');
        assert.equal(phoneFromReply('Office:  +1(323) 555 2017'), null);
        assert.equal(phoneFromReply('Fax: 323-555-2017'), null);
        assert.equal(phoneFromReply('(866) 555-2826'), null);
    });

    it('ignores desk lines written as Tel', () => {
        assert.equal(phoneFromReply('t: +49 611 555 856 90'), null);
        assert.equal(phoneFromReply('Tel: UK +44 (0)207 555 2528'), null);
    });

    it('ignores our own quoted number and things that only look like numbers', () => {
        assert.equal(phoneFromReply('Yes please\n\nOn Mon, Dec 28, 2026 Megan wrote:\n> Call 801-555-0188'), null);
        assert.equal(phoneFromReply('On Mon, Dec 28, 2026 Megan wrote:\nCall 801-555-0188'), null);
        assert.equal(phoneFromReply('https://facebook.com/people/x/100090345723076/'), null);
        assert.equal(phoneFromReply('Order 8015550188'), null);
        assert.equal(phoneFromReply('Free 12/28/2026 at 10:30, IL 60089-6332'), null);
        assert.equal(phoneFromReply('Ph: 0414 555 844'), null);
        assert.equal(phoneFromReply(null), null);
    });
});
