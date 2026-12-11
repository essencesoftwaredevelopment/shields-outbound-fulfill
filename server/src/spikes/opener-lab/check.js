#!/usr/bin/env node
/**
 * Opener lab: confirm both keys resolve. Makes no paid API calls.
 *
 * From server/:
 *   npm run opener-lab:check
 *   npm run opener-lab:check -- --client 2
 *   npm run opener-lab:check -- --agency <agency_id>
 */
import { DEFAULT_CLIENT_ID, OPENAI, PATHS } from './config.js';
import { resolveKeys } from './keys.js';

function parseArgs(argv) {
    const args = { client: null, agency: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--client') args.client = argv[++i];
        else if (argv[i] === '--agency') args.agency = argv[++i];
    }
    if (!args.client && !args.agency) args.client = DEFAULT_CLIENT_ID;
    return args;
}

const keys = await resolveKeys(parseArgs(process.argv.slice(2)));
try {
    console.log('OpenAI key:     ', keys.openai ? `found (${keys.source.openai})` : 'MISSING');
    console.log('Context.dev key:', keys.contextDev ? `found (${keys.source.contextDev})` : 'MISSING');
    console.log('Models:         ', OPENAI);
    console.log('Output dir:     ', PATHS.out);
    if (!keys.openai || !keys.contextDev) process.exitCode = 1;
} finally {
    await keys.close();
}
