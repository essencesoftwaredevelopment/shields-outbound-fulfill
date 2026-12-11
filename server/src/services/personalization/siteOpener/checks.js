/**
 * Hard limits on a site-opener line, enforced in code (the opener-lab checks, Dec 2026).
 * A line that fails any of them is dropped and the next tier is tried.
 */

const MIN_WORDS = 8;
const MAX_WORDS = 24;
const GREETING = /^(hi|hey|hello|dear|good (morning|afternoon|evening)|greetings)\b/i;
const QUOTE_MARKS = /["“”„‟«»]|(^|\s)['‘]\S/;
const SPACED_DASH = /\s[–—-]\s|—/;

// Words and phrases that read as AI-written, matched on normalised text with common inflections.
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

// Function words: an English line of 8+ words almost always has several of the first set.
const ENGLISH = new Set(
    'i you your the a an and of to that it is for with on in this how really like love noticed see saw just its youre ive was are have has my me we our or at be but not all so can they their them who what when without from by as if more one up out about no need'.split(' ')
);
const OTHER = new Set(
    'le la les des une est et vous votre nous que qui pour avec sur dans du au el los las y es una por para con su sus der die das und ist ein eine mit fur het een van il di che per non della em uma com os det og er som af til ikke jeg vi har och att inte jag ett mig'.split(' ')
);

const normalise = (text) =>
    String(text || '')
        .toLowerCase()
        .replace(/[‘’‚‛]/g, "'")
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

/** Failure codes for a line; empty when it passes. */
export function checkLine(line) {
    const failures = [];
    const words = String(line || '').trim().split(/\s+/).filter(Boolean).length;
    if (words < MIN_WORDS || words > MAX_WORDS) failures.push(`words:${words}`);
    if (GREETING.test(line)) failures.push('greeting');
    if (QUOTE_MARKS.test(line)) failures.push('quote_marks');
    if (SPACED_DASH.test(line)) failures.push('dash');
    const norm = normalise(line);
    const banned = norm.match(BANNED_RE)?.[1];
    if (banned) failures.push(`ai_word:${banned}`);
    const tokens = norm.split(' ').filter(Boolean);
    const english = tokens.filter((w) => ENGLISH.has(w)).length;
    const other = tokens.filter((w) => OTHER.has(w)).length;
    if (english < 2 || english <= other) failures.push('not_english');
    return failures;
}
