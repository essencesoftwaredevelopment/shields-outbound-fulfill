/**
 * Register a Calendly webhook (invitee.created + invitee.canceled) on another
 * Calendly account, pointed at that client's per-client Shields URL. One-off:
 * the token is only used here and is not stored. Without --apply it only shows
 * the account and the subscription it would create. Skips if a webhook with
 * the same URL already exists on that account.
 *
 * Usage:
 *   CALENDLY_TOKEN=... node src/scripts/register-calendly-webhook.js \
 *     <agencyId> <clientSlug> [--scope user|organization] [--apply]
 *
 * Example (Mehlman Medical):
 *   CALENDLY_TOKEN=... node src/scripts/register-calendly-webhook.js \
 *     HoPJjMpaKjMqw6TCjlzz9jYEoFM2 mehlman-medical --apply
 */

const API = 'https://api.calendly.com';
const BASE_URL = process.env.WEBHOOK_BASE_URL || 'https://api.shieldsoutboundserver.org';
const EVENTS = ['invitee.created', 'invitee.canceled'];

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const scopeIdx = args.indexOf('--scope');
const scope = scopeIdx >= 0 ? args[scopeIdx + 1] : 'user';
const positional = args.filter((a, i) => !a.startsWith('--') && (scopeIdx < 0 || i !== scopeIdx + 1));
const [agencyId, clientSlug] = positional;
const token = process.env.CALENDLY_TOKEN;

async function calendly(method, path, body) {
    const res = await fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
    return json;
}

async function main() {
    if (!token || !agencyId || !clientSlug || !['user', 'organization'].includes(scope)) {
        console.error('Usage: CALENDLY_TOKEN=... node src/scripts/register-calendly-webhook.js <agencyId> <clientSlug> [--scope user|organization] [--apply]');
        process.exit(1);
    }

    const callbackUrl = `${BASE_URL}/webhook/calendly/${agencyId}/${clientSlug}`;
    const { resource: me } = await calendly('GET', '/users/me');
    console.log(`Calendly account: ${me.name} <${me.email}>`);
    console.log(`User: ${me.uri}`);
    console.log(`Organization: ${me.current_organization}`);

    const query = new URLSearchParams({ organization: me.current_organization, scope });
    if (scope === 'user') query.set('user', me.uri);
    const { collection: existing = [] } = await calendly('GET', `/webhook_subscriptions?${query}`);
    console.log(`Existing ${scope} webhooks: ${existing.length}`);
    for (const w of existing) console.log(`  - ${w.state} ${w.callback_url} [${w.events.join(', ')}]`);

    if (existing.some((w) => w.callback_url === callbackUrl)) {
        console.log('A webhook with this URL already exists. Nothing to do.');
        return;
    }

    const body = {
        url: callbackUrl,
        events: EVENTS,
        organization: me.current_organization,
        scope,
        ...(scope === 'user' ? { user: me.uri } : {}),
        ...(process.env.CALENDLY_WEBHOOK_SECRET ? { signing_key: process.env.CALENDLY_WEBHOOK_SECRET } : {})
    };
    console.log(`Would create: ${JSON.stringify({ ...body, signing_key: body.signing_key ? '<set>' : undefined })}`);

    if (!apply) {
        console.log('Dry run. Re-run with --apply to create it.');
        return;
    }
    const { resource } = await calendly('POST', '/webhook_subscriptions', body);
    console.log(`Created: ${resource.uri} (state: ${resource.state})`);
}

main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
});
