import fs from 'node:fs';
import { text } from 'node:stream/consumers';

const [channel, endpoint] = process.argv.slice(2);
const message = await text(process.stdin);
const mode = process.env.SEND_MODE;
if (channel === 'test-channel' && (mode === 'timeout' || mode === 'handled-timeout')) {
  const keepAlive = setInterval(() => {}, 1000);
  if (mode === 'handled-timeout') {
    process.once('SIGTERM', () => {
      process.exitCode = 1;
      clearInterval(keepAlive);
    });
  }
} else if (channel === 'test-channel' || mode === 'fail-all') {
  process.exitCode = 1;
}
fs.appendFileSync(process.env.CAPTURE, JSON.stringify([[channel, endpoint], message]) + '\n');
