import { callHost } from './c4-client.mjs';
import { runOwnerNotice } from './owner-notice-cli.js';

await runOwnerNotice(async text => {
  const result = await callHost('owner-notice', { text });
  if (result.status === 200 && result.ok === true) return;
  return ['INVALID_ARGS', 'OWNER_NOTICE_SEND_UNKNOWN'].includes(result.code)
    ? result.code : 'OWNER_NOTICE_SEND_FAILED';
});
