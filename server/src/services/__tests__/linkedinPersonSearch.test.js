import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    brandFromDomain,
    buildLinkedinQueries,
    profileCandidates,
    findPersonLinkedin
} from '../linkedinPersonSearch.js';

describe('buildLinkedinQueries', () => {
    it('searches the person by name first, the founder last', () => {
        assert.deepEqual(buildLinkedinQueries({ fullName: 'Fan "Fred" Yang', domain: 'simplehuman.com' }), [
            '"Fan Fred Yang" simplehuman site:linkedin.com/in',
            '"Fan Fred Yang" simplehuman.com linkedin',
            'simplehuman.com founder linkedin'
        ]);
    });

    it('falls back to the founder query when there is no name', () => {
        assert.deepEqual(buildLinkedinQueries({ fullName: '  ', domain: 'daleaudrey.com' }), ['daleaudrey.com founder linkedin']);
    });

    it('turns a domain into brand words', () => {
        assert.equal(brandFromDomain('www.utu-sun.com'), 'utu sun');
    });
});

describe('profileCandidates', () => {
    it('keeps person profiles only, once each', () => {
        const out = profileCandidates([
            { link: 'https://www.linkedin.com/company/acme' },
            { link: 'https://uk.linkedin.com/in/jane-doe', title: 'Jane Doe - Acme' },
            { link: 'https://www.linkedin.com/in/Jane-Doe?trk=x' },
            { link: 'https://acme.com/about' }
        ]);
        assert.deepEqual(out, [{ link: 'https://uk.linkedin.com/in/jane-doe', title: 'Jane Doe - Acme', snippet: '' }]);
    });
});

describe('findPersonLinkedin', () => {
    const base = { fullName: 'Jane Doe', email: 'jane@acme.com', serperKey: 's', openaiKey: 'o' };

    it('stops at the first query with profiles and returns the pick', async () => {
        const queries = [];
        const res = await findPersonLinkedin({
            ...base,
            deps: {
                serperSearch: async (q) => {
                    queries.push(q);
                    return queries.length === 1 ? [] : [{ link: 'https://www.linkedin.com/in/jane-doe', title: 'Jane Doe – Founder – Acme' }];
                },
                pickProfile: async ({ person, candidates }) => {
                    assert.equal(person.domain, 'acme.com');
                    assert.equal(candidates.length, 1);
                    return { url: 'https://www.linkedin.com/in/jane-doe', name_matches: true, ties_to_company: true, confidence: 0.92, reason: 'name + company' };
                }
            }
        });
        assert.equal(queries.length, 2);
        assert.equal(res.url, 'https://www.linkedin.com/in/jane-doe');
        assert.equal(res.confidence, 0.92);
        assert.equal(res.query, '"Jane Doe" acme.com linkedin');
    });

    it('returns no url when the model rejects every profile or fails', async () => {
        const serperSearch = async () => [{ link: 'https://www.linkedin.com/in/john-roe' }];
        const none = await findPersonLinkedin({
            ...base,
            deps: { serperSearch, pickProfile: async () => ({ url: null, confidence: 0.1, reason: 'different person' }) }
        });
        assert.equal(none.url, null);
        assert.equal(none.confidence, 0);

        const failed = await findPersonLinkedin({
            ...base,
            deps: { serperSearch, pickProfile: async () => { throw new Error('429'); } }
        });
        assert.equal(failed.url, null);
    });

    it('rejects a name-only match with nothing tying it to the company', async () => {
        const res = await findPersonLinkedin({
            ...base,
            deps: {
                serperSearch: async () => [{ link: 'https://www.linkedin.com/in/jane-doe-2' }],
                pickProfile: async () => ({ url: 'https://www.linkedin.com/in/jane-doe-2', name_matches: true, ties_to_company: false, confidence: 0.9, reason: 'name only' })
            }
        });
        assert.equal(res.url, null);
        assert.equal(res.confidence, 0);
    });

    it('does not call the model when no query finds a profile', async () => {
        let picked = false;
        const res = await findPersonLinkedin({
            ...base,
            deps: { serperSearch: async () => [], pickProfile: async () => { picked = true; } }
        });
        assert.equal(picked, false);
        assert.equal(res.url, null);
    });
});
