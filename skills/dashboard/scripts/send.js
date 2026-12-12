#!/usr/bin/env node
import fs from 'node:fs';
import { acceptAttachments, acceptDelivery } from '../src/lib/chat/channel.js';
import { wakePushTargets } from '../src/lib/push-targets.js';
import { isMainModule } from '../../comm-bridge/scripts/is-main-module.js';

export async function runSend({
  input = () => fs.readFileSync(0, 'utf8'), env = process.env, stderr = process.stderr, pushOptions,
} = {}) {
  let row;
  try {
    const packet = JSON.parse(input());
    row = acceptDelivery(packet, { env });
    await acceptAttachments(packet, row, { env });
  } catch (error) {
    if (error.storedCopyFailure === true) {
      // The text is stored and shown; only its files are missing.
      stderr.write(`Error [${error.code}]: ${error.message}\n`);
      await wakePushTargets(row, { ...pushOptions, env, stderr });
      return 1;
    }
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
