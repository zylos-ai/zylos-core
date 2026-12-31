import { readZylosConfigOrThrow } from '../lib/config.js';
import { notifyOwner, OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { renderProgramNotice } from '../../skills/comm-bridge/scripts/notice-language.js';

export async function alertCommand(args, {
  readInput = async () => {
    process.stdin.setEncoding('utf8');
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    return input;
  },
  notify = notifyOwner,
  readConfig = readZylosConfigOrThrow,
  error = console.error,
} = {}) {
  const usage = 'Usage: zylos alert --audience <user|ops> (read message from stdin)';
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return 0;
  }
  const [flag, audience] = args;
  if (args.length !== 2 || flag !== '--audience' || !['user', 'ops'].includes(audience)) {
    error(usage);
    return 64;
  }

  try {
    const message = (await readInput()).trim();
    if (!message) {
      error(usage);
      return 64;
    }
    const result = await notify(message, { readConfig, reportUnknown: true, audience });
    if (result === OPS_NOTICE_OFF) {
      error(OPS_NOTICE_OFF);
      return 3;
    }
    if (result) return 0;
  } catch (failure) {
    if (failure?.code === OWNER_NOTICE_SEND_UNKNOWN) {
      error(renderProgramNotice({ en: 'Delivery is unconfirmed. Do not resend.', zh: '送达未确认，请勿重发。' }));
      return 2;
    }
  }
  error(renderProgramNotice({ en: 'Alert delivery failed.', zh: '告警发送失败。' }));
  return 1;
}
