/**
 * Who an interested-lead draft goes to, and how.
 *
 * Instantly's POST /api/v2/emails/reply always delivers to the sender of the
 * email being replied to (`additional_recipients` can only add people). When
 * the lead hands us off to a colleague ("Routing to Dean of Curriculum, Dr.
 * Mishra"), the right email goes to the colleague instead: POST
 * /api/v2/emails/forward takes an explicit `to_address_email_list`.
 *
 * A reply goes to whoever wrote the email we answer. That is usually the lead,
 * but after a handoff it can be the colleague they referred us to: Instantly
 * files the colleague's answer under the lead's thread. `replyTo` records who.
 *
 * Before the reply is written, the model picks the delivery:
 *   - reply:   to the sender, optionally adding people from the thread on To/Cc
 *   - forward: to people from the thread, optionally Cc'ing the lead
 * It can only choose addresses that appear on the lead's latest email (From,
 * To, Cc). The drafting model is then told who it is writing to, and the
 * reviewer can change both mode and recipients before anything is sent.
 *
 * Every step is best-effort: any failure falls back to a plain reply to the lead.
 */
import OpenAI from 'openai';

export const DELIVERY_MODES = ['reply', 'forward'];
const INSTANTLY_API_BASE_URL = 'https://api.instantly.ai';
const INSTANTLY_TIMEOUT_MS = 20_000;
const DELIVERY_MODEL = String(
    process.env.INTERESTED_DELIVERY_MODEL || process.env.INTERESTED_AUTORESPONDER_MODEL || 'gpt-5.5'
).trim() || 'gpt-5.5';
const REASON_LIMIT = 300;
const MESSAGE_LIMIT = 6_000;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

function asText(value) {
    if (value === null || value === undefined) return '';
    return String(value).trim();
}

export function normalizeEmail(value) {
    const email = asText(value).replace(/^mailto:/i, '').toLowerCase();
    return EMAIL_RE.test(email) ? email : '';
}

function emailDomain(email) {
    const at = email.lastIndexOf('@');
    return at > 0 ? email.slice(at + 1) : '';
}

function splitAddressList(value) {
    return asText(value)
        .split(/[,;]/)
        .map((part) => {
            const angle = part.match(/<([^>]+)>/);
            return normalizeEmail(angle ? angle[1] : part);
        })
        .filter(Boolean);
}

function namesFromJson(list) {
    const names = new Map();
    for (const entry of Array.isArray(list) ? list : []) {
        const email = normalizeEmail(entry?.address || entry?.email);
        const name = asText(entry?.name);
        if (email && name) names.set(email, name);
    }
    return names;
}

/** The default: answer the sender (the lead, unless given) in the existing thread, nobody else. */
export function defaultDelivery(reason = 'Only the lead is on this email.', replyTo = null) {
    return { mode: 'reply', to: [], cc: [], replyTo: normalizeEmail(replyTo) || null, reason, decidedBy: 'default' };
}

/**
 * Who a reply to this email reaches: its sender, unless that is one of our own
 * mailboxes (then the lead).
 */
export function replyTargetFromEmail(email, { leadEmail = null, eaccount = null } = {}) {
    const lead = normalizeEmail(leadEmail);
    const sender = normalizeEmail(email?.from_address_email);
    const own = normalizeEmail(eaccount || email?.eaccount);
    if (!sender || sender === own || (own && emailDomain(sender) === emailDomain(own))) return lead || null;
    return sender;
}

/**
 * People on an Instantly email, minus our own mailboxes (the sending account and
 * anything else on its domain). Returns [{ email, name, role }], lead included.
 */
export function participantsFromEmail(email, { eaccount = null } = {}) {
    if (!email || typeof email !== 'object') return [];
    const ownAccount = normalizeEmail(eaccount || email.eaccount);
    const ownDomain = ownAccount ? emailDomain(ownAccount) : '';
    const names = new Map([
        ...namesFromJson(email.from_address_json),
        ...namesFromJson(email.to_address_json),
        ...namesFromJson(email.cc_address_json)
    ]);
    const seen = new Set();
    const out = [];
    const add = (address, role) => {
        if (!address || seen.has(address)) return;
        if (address === ownAccount || (ownDomain && emailDomain(address) === ownDomain)) return;
        seen.add(address);
        out.push({ email: address, name: names.get(address) || null, role });
    };
    add(normalizeEmail(email.from_address_email), 'from');
    for (const address of splitAddressList(email.to_address_email_list)) add(address, 'to');
    for (const address of splitAddressList(email.cc_address_email_list)) add(address, 'cc');
    return out;
}

/** GET /api/v2/emails/{id}. Null on any failure. */
export async function fetchInstantlyEmail(apiKey, emailId, { fetchImpl = fetch } = {}) {
    const id = asText(emailId);
    if (!apiKey || !id) return null;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), INSTANTLY_TIMEOUT_MS);
    try {
        const response = await fetchImpl(`${INSTANTLY_API_BASE_URL}/api/v2/emails/${encodeURIComponent(id)}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
            signal: controller.signal
        });
        if (!response.ok || response.status === 204) return null;
        return await response.json().catch(() => null);
    } catch {
        return null;
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * Clamp a model's (or a reviewer's) choice to something sendable.
 * `allowed`, when given, restricts recipients to those addresses (model output);
 * the reviewer's own edits pass no allow-list.
 */
export function sanitizeDelivery(raw, { leadEmail, eaccount = null, allowed = null, replyTo = null } = {}) {
    const lead = normalizeEmail(leadEmail);
    const own = normalizeEmail(eaccount);
    const target = normalizeEmail(replyTo) || lead;
    const allowSet = allowed ? new Set(allowed.map(normalizeEmail).filter(Boolean)) : null;
    const mode = DELIVERY_MODES.includes(raw?.mode) ? raw.mode : 'reply';
    const taken = new Set([own].filter(Boolean));
    // On a reply the sender is the implicit To; never list them again.
    if (mode === 'reply' && target) taken.add(target);
    const claim = (list) => (Array.isArray(list) ? list : [])
        .map(normalizeEmail)
        .filter((email) => {
            if (!email || taken.has(email)) return false;
            if (allowSet && !allowSet.has(email)) return false;
            taken.add(email);
            return true;
        });
    const to = claim(raw?.to);
    const cc = claim(raw?.cc);
    const reason = asText(raw?.reason).slice(0, REASON_LIMIT) || null;
    if (mode === 'forward' && !to.length) {
        // A forward with nobody on To is not sendable: fall back to replying.
        return { ...defaultDelivery(reason || 'Forward had no recipient.', target), decidedBy: raw?.decidedBy || 'default' };
    }
    return { mode, to, cc, replyTo: mode === 'reply' ? (target || null) : null, reason, decidedBy: raw?.decidedBy || null };
}

const DELIVERY_SCHEMA = {
    type: 'object',
    properties: {
        mode: { type: 'string', enum: DELIVERY_MODES },
        to: { type: 'array', items: { type: 'string' } },
        cc: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string' }
    },
    required: ['mode', 'to', 'cc', 'reason'],
    additionalProperties: false
};

const DELIVERY_INSTRUCTIONS = [
    'You decide who our next email in a sales thread should go to. You do not write the email.',
    '',
    'Options:',
    '- "reply": answer the sender of the latest email in the same thread. The sender always receives it.',
    '  Usually that is the lead; it can also be a colleague the lead referred us to, now writing to us',
    '  directly. Put anyone else who should also receive it in "to" or "cc".',
    '- "forward": send to someone other than the lead, with the earlier thread included below our note.',
    '  Use it when the lead hands the conversation to a colleague ("routing to", "looping in X, who',
    '  handles this", "please speak with X") and is not themselves asking for anything. Put the',
    '  colleague(s) in "to". Put the lead in "cc" so they see the handoff was picked up.',
    '',
    'Rules:',
    '- Choose only addresses from the participant list. Never invent or guess an address.',
    '- If the sender asks for something themselves (a call, information, a demo), use "reply", even when',
    '  they also copy a colleague; add the colleague to "cc" when they were copied.',
    '- If nobody besides the lead is relevant, use "reply" with empty "to" and "cc".',
    '- "reason": one short sentence for the human reviewer.'
].join('\n');

function buildDeliveryInput({ leadEmail, replyTo, leadMessage, participants, threadSubject }) {
    const lead = normalizeEmail(leadEmail);
    const lines = participants.map((p) => {
        const label = p.name ? `${p.name} <${p.email}>` : p.email;
        const tags = [
            p.role,
            p.email === lead ? 'the lead' : null,
            p.email === replyTo && replyTo !== lead ? 'sender: a reply goes to them' : null
        ].filter(Boolean);
        return `- ${label} (${tags.join(', ')})`;
    });
    return [
        `Lead: ${leadEmail}`,
        replyTo && replyTo !== lead ? `Latest email is from ${replyTo}, not the lead.` : '',
        threadSubject ? `Subject: ${threadSubject}` : '',
        '',
        'Participants on the latest email (our own mailboxes removed):',
        ...lines,
        '',
        'Latest message:',
        asText(leadMessage).slice(0, MESSAGE_LIMIT) || '(no text)'
    ].filter((line) => line !== null).join('\n');
}

/**
 * Decide the delivery for a draft. Returns { delivery, participants }.
 * Makes no model call when only the lead is on the email.
 */
export async function decideDraftDelivery({
    openaiKey,
    instantlyKey,
    replyToUuid,
    eaccount,
    leadEmail,
    leadMessage,
    threadSubject = null,
    logger = () => {},
    deps = {}
}) {
    const lead = normalizeEmail(leadEmail);
    try {
        const email = deps.email !== undefined
            ? deps.email
            : await fetchInstantlyEmail(instantlyKey, replyToUuid);
        const participants = participantsFromEmail(email, { eaccount });
        const replyTo = replyTargetFromEmail(email, { leadEmail: lead, eaccount }) || lead;
        const others = participants.filter((p) => p.email !== replyTo);
        if (!others.length) {
            const reason = replyTo === lead
                ? 'Only the lead is on this email.'
                : `Replying to ${replyTo}, who wrote the latest email.`;
            return { delivery: defaultDelivery(reason, replyTo), participants };
        }
        if (!openaiKey) {
            return { delivery: defaultDelivery('No OpenAI key to decide recipients.', replyTo), participants };
        }
        const create = deps.createResponse || ((params) => new OpenAI({ apiKey: openaiKey }).responses.create(params));
        const response = await create({
            model: DELIVERY_MODEL,
            instructions: DELIVERY_INSTRUCTIONS,
            input: buildDeliveryInput({
                leadEmail: lead,
                replyTo,
                leadMessage: leadMessage || email?.body?.text || email?.content_preview,
                participants,
                threadSubject
            }),
            text: { format: { type: 'json_schema', name: 'delivery', strict: true, schema: DELIVERY_SCHEMA } }
        });
        const parsed = JSON.parse(response?.output_text || '{}');
        const delivery = sanitizeDelivery(
            { ...parsed, decidedBy: 'ai' },
            { leadEmail: lead, eaccount, replyTo, allowed: participants.map((p) => p.email) }
        );
        return { delivery, participants };
    } catch (error) {
        logger(`[draft-delivery] fell back to reply for ${lead}: ${error?.message || error}`);
        return { delivery: defaultDelivery('Could not decide recipients; replying to the lead.'), participants: [] };
    }
}

function labelFor(email, participants) {
    const match = (participants || []).find((p) => p.email === email);
    return match?.name ? `${match.name} <${email}>` : email;
}

/** Instruction block for the drafting model, or '' for a plain reply to the lead. */
export function deliveryPromptBlock(delivery, participants = [], { leadEmail = null } = {}) {
    const lead = normalizeEmail(leadEmail);
    const replyTo = normalizeEmail(delivery?.replyTo);
    const toSomeoneElse = delivery?.mode === 'reply' && replyTo && lead && replyTo !== lead;
    if (!delivery || (delivery.mode === 'reply' && !delivery.to.length && !delivery.cc.length && !toSomeoneElse)) return '';
    const list = (emails) => emails.map((email) => labelFor(email, participants)).join(', ');
    if (delivery.mode === 'forward') {
        return [
            'DELIVERY (already decided; write for it):',
            `This email goes as a forward to: ${list(delivery.to)}.`,
            delivery.cc.length ? `Cc: ${list(delivery.cc)}.` : '',
            'The lead handed the conversation to them, and the earlier thread is attached below your text.',
            'Write to the To recipient(s) directly: greet them by name, say in a few words that',
            `${lead ? labelFor(lead, participants) : 'the lead'} pointed us to them, then make the campaign\'s ask`,
            'with its booking link. This counts as a request to respond to, not a referral to skip.'
        ].filter(Boolean).join('\n');
    }
    return [
        'DELIVERY (already decided; write for it):',
        toSomeoneElse
            ? `This is a reply to ${labelFor(replyTo, participants)}, who wrote the latest email; ${labelFor(lead, participants)} is the lead who first answered us. Write to ${labelFor(replyTo, participants)}, not the lead.`
            : 'This is a reply to the lead in the existing thread.',
        delivery.to.length ? `Also on To: ${list(delivery.to)}.` : '',
        delivery.cc.length ? `Cc: ${list(delivery.cc)}.` : '',
        'Address the greeting to everyone on To.'
    ].filter(Boolean).join('\n');
}

/** Shape stored on interested_autoresponder_drafts.delivery and sent to the review page. */
export function serializeDelivery(delivery, participants = []) {
    if (!delivery) return null;
    return {
        mode: delivery.mode,
        to: delivery.to,
        cc: delivery.cc,
        replyTo: delivery.replyTo || null,
        reason: delivery.reason || null,
        decidedBy: delivery.decidedBy || null,
        participants: (participants || []).map((p) => ({ email: p.email, name: p.name || null, role: p.role }))
    };
}
