/**
 * Hard limits enforced in code: valid output, 8–30 words, at most two sentences, no
 * greeting or sign-off, no em dashes, English, none of the labeller's banned AI words.
 * A line that fails any check counts as a fail.
 * Factual grounding is judged by the Decisions predicate, not here.
 */

export const WORD_RANGE = [8, 30];
export const MAX_SENTENCES = 2;
const GREETING = /^(hi|hey|hello|dear|good (morning|afternoon|evening)|greetings)\b/i;
const SIGN_OFF = /\b(best|cheers|regards|thanks|sincerely),?\s*$/i;

// The labeller's list of words and phrases that read as AI-written (2026-12-10; 'just' later allowed), matched on
// normalised text (hyphens become spaces), with common inflections.
const BANNED = [
    'literally', 'genuinely', 'honestly', 'simply', 'deeply', 'truly', 'fundamentally', 'inherently', 'inevitably',
    'interestingly', 'importantly', 'crucially', 'quietly', 'navigat(e|es|ed|ing)', 'unpack(s|ed|ing)?', 'lean(s|ed|ing)? into',
    'landscapes?', 'game changers?', 'doubl(e|es|ed|ing) down', 'deep dives?', 'take a step back', 'moving forward',
    'circle back', 'on the same page', 'delv(e|es|ed|ing)', 'tapestry', 'testament', 'realms?', 'foster(s|ed|ing)?',
    'leverag(e|es|ed|ing)', 'harness(es|ed|ing)?', 'robust', 'seamless(ly)?', 'pivotal', 'crucial', 'vibrant', 'intricate',
    'nuanced', 'multifaceted', 'comprehensive', 'meticulous(ly)?', 'underscor(e|es|ed|ing)', 'showcas(e|es|ed|ing)',
    'streamlin(e|es|ed|ing)', 'supercharg(e|es|ed|ing)', 'revolutioni[sz](e|es|ed|ing)', 'ever evolving', 'resonat(e|es|ed|ing)',
    'embark(s|ed|ing)?', 'journeys?', 'beacons?', 'treasure troves?'
];
const BANNED_RE = new RegExp(`(?:^| )(${BANNED.join('|')})(?= |$)`);

/** The first banned word or phrase in the line, or null. */
export function bannedPhrase(line) {
    return normaliseForMatch(line).match(BANNED_RE)?.[1] || null;
}

/** Lowercase, straight quotes, letters/digits/spaces only. */
export function normaliseForMatch(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[‘’‚‛]/g, "'")
        .replace(/[“”„‟]/g, '"')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

// Words a line can't avoid: function words, and the words for what a store is and does.
const COMMON = new Set(
    `a an the and or but nor of to in on at for with by from as into onto about over than then so too also very really just
    not no all any each every some more most much many such own same other is are was were be been being am it its that this
    these those there here you your yours yourself i me my we our us they their them he she his her who whom whose which what
    when where why how can could would should will may might must do does did done have has had having get got make makes
    made one two because while s t ve re d ll m
    store stores shop shops brand brands product products site website online collection sell sells selling sold`.split(/\s+/)
);

/** The distinct content words of a line: what a batch-level repetition check counts. */
export function contentWords(line) {
    return new Set(
        normaliseForMatch(line)
            .split(' ')
            .filter((w) => w && !COMMON.has(w) && !/^\d+$/.test(w))
    );
}

/** Phrases of 1-3 words (not all common words) and how many lines use each: for showing what a batch repeats. */
export function phraseCounts(lines) {
    const counts = {};
    for (const line of lines) {
        const w = normaliseForMatch(line).split(' ').filter(Boolean);
        const seen = new Set();
        for (let n = 1; n <= 3; n++)
            for (let i = 0; i + n <= w.length; i++) {
                const g = w.slice(i, i + n);
                if (g.every((x) => COMMON.has(x) || /^\d+$/.test(x))) continue;
                seen.add(g.join(' '));
            }
        for (const p of seen) counts[p] = (counts[p] || 0) + 1;
    }
    return counts;
}

export function wordCount(line) {
    return String(line || '').trim().split(/\s+/).filter(Boolean).length;
}

// Common English function words; an English line of 8+ words almost always has several.
const ENGLISH = new Set(
    'i you your the a an and of to that it is for with on in this how really like love noticed see saw just its youre ive was are have has my me we our or at be but not all so can they their them who what when without from by as if more one up out about no need'.split(' ')
);
// Function words that only show up in other languages (French, Spanish, German, Dutch, Italian, Portuguese, Scandinavian).
const OTHER = new Set(
    'le la les des une est et vous votre nous que qui pour avec sur dans du au el los las y es una por para con su sus der die das und ist ein eine mit fur het een van il di che per non della em uma com os det og er som af til ikke jeg vi har och att inte jag ett mig'.split(' ')
);

/** Campaigns are English-only. */
export function isEnglish(line) {
    const words = normaliseForMatch(line).split(' ').filter(Boolean);
    const english = words.filter((w) => ENGLISH.has(w)).length;
    const other = words.filter((w) => OTHER.has(w)).length;
    return english >= 2 && english > other;
}

/** Counts sentence breaks that are followed by a capital letter. */
export function sentenceCount(line) {
    return String(line || '').trim().split(/[.!?]+\s+(?=[A-Z"'])/).filter(Boolean).length;
}

/**
 * @param {{ opening_line: string|null }|null} output
 * @returns {{ status: 'line'|'null'|'invalid', failures: string[] }}
 */
export function codeChecks(output) {
    if (!output || typeof output !== 'object') return { status: 'invalid', failures: ['unparseable'] };
    const line = typeof output.opening_line === 'string' ? output.opening_line.trim() : null;
    if (!line) return { status: 'null', failures: [] };

    const failures = [];
    const words = wordCount(line);
    if (words < WORD_RANGE[0] || words > WORD_RANGE[1]) failures.push(`words:${words}`);
    if (sentenceCount(line) > MAX_SENTENCES) failures.push('too_many_sentences');
    if (GREETING.test(line)) failures.push('greeting');
    if (SIGN_OFF.test(line)) failures.push('sign_off');
    if (/\u2014/.test(line)) failures.push('em_dash');
    if (!isEnglish(line)) failures.push('not_english');
    const banned = bannedPhrase(line);
    if (banned) failures.push(`ai_word:${banned}`);

    return { status: 'line', failures };
}
