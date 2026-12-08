import { runClient } from './c4-client.mjs';

await runClient('receive', { args: process.argv.slice(2) });
