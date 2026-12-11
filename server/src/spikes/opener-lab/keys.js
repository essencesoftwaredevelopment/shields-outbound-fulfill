/**
 * Key resolution for the opener lab spike.
 *
 * Order: env vars first (OPENAI_API_KEY, CONTEXT_DEV_API_KEY), then the
 * agency_settings vault for --client / --agency. server/.secrets/.env holds
 * OPENAI_API_KEY but no Context.dev key, so Context.dev comes from the vault.
 */
import dotenv from 'dotenv';
import { existsSync } from 'fs';
import path from 'path';
import { SERVER_ROOT } from './config.js';

for (const envPath of [path.join(SERVER_ROOT, '.secrets', '.env'), path.join(SERVER_ROOT, '.env')]) {
    if (existsSync(envPath)) {
        dotenv.config({ path: envPath });
        break;
    }
}

/**
 * @param {{ client?: string|null, agency?: string|null }} opts
 * @returns {Promise<{ openai: string, contextDev: string, source: object, close: () => Promise<void> }>}
 */
export async function resolveKeys({ client = null, agency = null } = {}) {
    const keys = {
        openai: process.env.OPENAI_API_KEY || '',
        contextDev: process.env.CONTEXT_DEV_API_KEY || ''
    };
    const source = {
        openai: keys.openai ? 'env' : null,
        contextDev: keys.contextDev ? 'env' : null
    };
    let pool = null;

    if ((!keys.openai || !keys.contextDev) && (client || agency)) {
        ({ pool } = await import('../../config/db.js'));
        const { getAgencySettings, apiKeysFromSettings } = await import('../../services/db/agencySettings.js');
        let agencyId = agency;
        if (!agencyId) {
            const { rows } = await pool.query(`SELECT agency_id FROM clients WHERE id = $1`, [client]);
            if (!rows[0]) throw new Error(`Client ${client} was not found`);
            agencyId = rows[0].agency_id;
        }
        const vault = apiKeysFromSettings(await getAgencySettings(agencyId));
        if (!keys.openai && vault.openai) {
            keys.openai = vault.openai;
            source.openai = `agency:${agencyId}`;
        }
        if (!keys.contextDev && vault.contextDev) {
            keys.contextDev = vault.contextDev;
            source.contextDev = `agency:${agencyId}`;
        }
    }

    return {
        ...keys,
        source,
        close: async () => {
            if (pool) await pool.end();
        }
    };
}
