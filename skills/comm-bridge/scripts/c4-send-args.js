export function sendError(code, message) {
  return Object.assign(new Error(message), { code });
}

export const MAX_ATTACHMENTS = 10;

/** Take every `--attach <absolute path>` pair out of the arguments. */
function takeAttachments(args) {
  const rest = [];
  const attachments = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--attach') { rest.push(args[i]); continue; }
    const value = args[++i];
    if (typeof value !== 'string' || !value || value.startsWith('--')) {
      throw sendError('INVALID_ARGS', 'Expected --attach <absolute path>');
    }
    attachments.push(value);
  }
  if (attachments.length > MAX_ATTACHMENTS) {
    throw sendError('INVALID_ARGS', `At most ${MAX_ATTACHMENTS} --attach files per message. Nothing was sent or recorded.`);
  }
  return { rest, attachments };
}

export function parseSendArgs(rawArgs, { isTTY = false } = {}) {
  const { rest: args, attachments } = takeAttachments(rawArgs);
  const request = parseRequest(args, { isTTY, attaching: attachments.length > 0 });
  if (!attachments.length) return request;
  if (request.kind === 'void') throw sendError('INVALID_ARGS', 'The void channel does not take --attach');
  if (request.message) throw sendError('INVALID_ARGS', 'With --attach, pass any message text on stdin');
  return { ...request, attachments };
}

function parseRequest(args, { isTTY, attaching }) {
  if (args[0] === '--absorbed-reply') {
    if (args.length !== 3 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(args[1]) ||
        !/^[1-9][0-9]{0,18}$/.test(args[2])) throw sendError('INVALID_ARGS', 'Expected --absorbed-reply <runId> <id> with stdin content');
    return { kind: 'absorbed', runId: args[1], id: args[2], stdin: true };
  }
  if (args.length < 2) throw sendError('INVALID_ARGS', 'Usage: node c4-send.js <channel> [endpoint] --stdin');
  const positional = args.filter(arg => arg !== '--stdin');
  const stdinAvailable = !isTTY || positional.length !== args.length;
  const groupIndex = positional.indexOf('--session-group');
  if (groupIndex !== -1) {
    if (positional[0] === 'void' || groupIndex !== positional.length - 2 ||
        positional.lastIndexOf('--session-group') !== groupIndex || !positional[groupIndex + 1] ||
        positional[groupIndex + 1].startsWith('--')) {
      throw sendError('INVALID_ARGS', 'Place --session-group <L> last; use stdin for content containing option tokens');
    }
    positional.splice(groupIndex, 2);
  }
  if (positional.some(arg => ['--group', '--absorbed-reply', '--session-group'].includes(arg))) {
    throw sendError('INVALID_ARGS', 'Reserved option token; use stdin for literal content');
  }
  if (groupIndex !== -1 && positional.length > 3) throw sendError('INVALID_ARGS', 'Extra arguments; use stdin');
  const result = { kind: positional[0] === 'void' ? 'void' : 'external', channel: positional[0], endpoint: null };
  if ((stdinAvailable || attaching) && positional.length <= 2) {
    if (!positional.length) throw sendError('INVALID_ARGS', 'Channel is required');
    // Files alone need no text: an interactive terminal is not read.
    return { ...result, endpoint: positional[1] ?? null, stdin: stdinAvailable, ...(stdinAvailable ? {} : { message: '' }) };
  }
  if (positional.length < 2) throw sendError('INVALID_ARGS', 'Message is required');
  return { ...result, endpoint: positional.length >= 3 ? positional[1] : null,
    message: positional[positional.length >= 3 ? 2 : 1].replace(/\\n/g, '\n'), stdin: false };
}
