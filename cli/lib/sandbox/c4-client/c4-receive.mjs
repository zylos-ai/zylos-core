import { runClient } from './c4-client.mjs';

const args = process.argv.slice(2);
const data = { args };
// The gateway takes a piped --content-stdin body as content. Nothing is read
// from a terminal, so the gateway rejects the request instead of waiting.
if (args.includes('--content-stdin') && !process.stdin.isTTY) {
  process.stdin.setEncoding('utf8');
  data.content = '';
  for await (const chunk of process.stdin) data.content += chunk;
}
await runClient('receive', data);
