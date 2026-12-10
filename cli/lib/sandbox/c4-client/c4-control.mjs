import { runControl } from './c4-control-client.mjs';

process.exitCode = await runControl(process.argv.slice(2));
