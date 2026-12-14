import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { env } from './env.js';

const sslEnabled = env.PGSSLMODE && env.PGSSLMODE.toLowerCase() !== 'disable';

const sslConfig = sslEnabled
    ? {
          rejectUnauthorized: false,
          ca: env.PGSSLROOTCERT ? readFileSync(resolve(env.PGSSLROOTCERT)).toString() : undefined
      }
    : undefined;

if (!env.PGPASSWORD) {
    console.warn('⚠️ [DB] PGPASSWORD is empty; PostgreSQL password authentication may fail');
}

export const pool = new Pool({
    host: env.PGHOST,
    port: env.PGPORT,
    database: env.PGDATABASE,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    ssl: sslConfig,
    max: env.PGPOOL_MAX,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 30_000, // Increased from 10s to 30s
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000
});

function logDbError(label, err) {
    console.error(label, {
        code: err?.code,
        message: err?.message,
        syscall: err?.syscall,
        stack: err?.stack?.split('\n').slice(0, 3).join('\n')
    });
}

// Idle clients dropped by the pooler / TLS. Without this listener Node
// treats it as unhandled and kills Express (EADDRNOTAVAIL / ECONNRESET).
pool.on('error', (err) => {
    logDbError('❌ [DB POOL ERROR]', err);
});

pool.on('connect', (client) => {
    client.on('error', (err) => {
        logDbError('❌ [DB CLIENT ERROR]', err);
    });
});

pool.on('acquire', () => {
    // console.log('🔵 [DB] Client acquired from pool');
});

pool.on('remove', () => {
    // console.log('🔴 [DB] Client removed from pool');
});

/**
 * Ceiling for interactive (UI-facing) reads. The cluster-wide `statement_timeout`
 * is 120s, which is a crash barrier, not a budget: a browse query that needs two
 * minutes is a bug, and letting it run holds a pool slot the whole time. Anything
 * on this path that exceeds the budget should fail loudly instead.
 */
export const INTERACTIVE_STATEMENT_TIMEOUT_MS = Number(
    process.env.INTERACTIVE_STATEMENT_TIMEOUT_MS || 45_000
);

/**
 * Run a query under an explicit per-statement timeout.
 *
 * `SET LOCAL` needs a transaction, and a transaction is what makes the setting
 * safe on a pooled connection — it reverts on COMMIT/ROLLBACK rather than leaking
 * into whatever runs next on that client.
 *
 * `signal` (optional): aborting it cancels the running statement in Postgres
 * (pg_cancel_backend on this transaction's backend), so a request the browser
 * gave up on stops using the database and frees its pool slot. The backend pid
 * is read inside the transaction, so it is the real server process even behind
 * a transaction-mode pooler.
 *
 * Throws Postgres error code 57014 (`query_canceled`) on expiry or cancel; an
 * aborted call throws an AbortError instead.
 */
export async function queryWithStatementTimeout(
    text,
    params = [],
    timeoutMs = INTERACTIVE_STATEMENT_TIMEOUT_MS,
    { signal } = {}
) {
    const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : INTERACTIVE_STATEMENT_TIMEOUT_MS;

    if (signal?.aborted) throw abortError();
    const client = await pool.connect();
    let onAbort = null;
    try {
        if (signal) {
            // One round trip: BEGIN + timeout + the backend pid to cancel on abort.
            const results = await client.query(
                `BEGIN; SET LOCAL statement_timeout = ${budget}; SELECT pg_backend_pid() AS pid`
            );
            const pid = Number(results[results.length - 1]?.rows?.[0]?.pid);
            if (signal.aborted) throw abortError();
            onAbort = () => {
                if (!Number.isFinite(pid)) return;
                pool.query('SELECT pg_cancel_backend($1)', [pid]).catch((err) => {
                    logDbError('⚠️ [DB] pg_cancel_backend failed', err);
                });
            };
            signal.addEventListener('abort', onAbort, { once: true });
        } else {
            await client.query('BEGIN');
            await client.query(`SET LOCAL statement_timeout = ${budget}`);
        }
        const result = await client.query(text, params);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        if (signal?.aborted) throw abortError();
        throw err;
    } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        client.release();
    }
}

function abortError() {
    const error = new Error('Query aborted');
    error.name = 'AbortError';
    return error;
}

/**
 * An AbortSignal that fires when the client of an Express request goes away
 * before the response is sent (browser cancel, tab closed, superseded fetch).
 */
export function requestAbortSignal(req, res) {
    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableEnded) controller.abort();
    });
    return controller.signal;
}

export async function testConnection() {
    const client = await pool.connect();
    try {
        const { rows } = await client.query('select 1 as ok');
        return rows[0]?.ok === 1;
    } finally {
        client.release();
    }
}
