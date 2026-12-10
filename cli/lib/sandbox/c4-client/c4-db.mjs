import { runDb } from './c4-db-client.mjs';

process.exitCode = await runDb(process.argv.slice(2));
