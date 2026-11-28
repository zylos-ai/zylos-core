#!/usr/bin/env node
import fs from 'node:fs';
import { acceptDelivery } from '../src/lib/chat/channel.js';
import { wakePushTargets } from '../src/lib/push-targets.js';
import { isMainModule } from '../../comm-bridge/scripts/is-main-module.js';

export async function runSend({
  input = () => fs.readFileSync(0, 'utf8'), env = process.env, stderr = process.stderr, pushOptions,
} = {}) {
  let row;
  try {
    row = acceptDelivery(JSON.parse(input()), { env });
  } catch (error) {
    const stored = error.storedControlFailure === true || error.storedAttachmentFailure === true
      || error.code?.startsWith('QUESTION_') || error.code === 'INVALID_CONTENT';
    const message = stored
      ? `${error.message} Message is already stored in C4 and visible read-only in Dashboard. Do not resend.`
      : 'Dashboard delivery unconfirmed.';
    stderr.write(`Error [${error.code || 'INVALID_DELIVERY'}]: ${message}\n`);
    return 1;
  }

  await wakePushTargets(row, { ...pushOptions, env, stderr });
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = await runSend();
