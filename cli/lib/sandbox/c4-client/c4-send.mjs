import { runClient } from './c4-client.mjs';

const args = process.argv.slice(2);
const isTTY = !!process.stdin.isTTY;
let content = '';
if (!isTTY || args.includes('--stdin')) {
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    content += chunk;
    if (content.length > 1024 * 1024) throw new Error('Sandbox message exceeds the RPC size limit');
  }
}
await runClient('send', { args, content, isTTY });
