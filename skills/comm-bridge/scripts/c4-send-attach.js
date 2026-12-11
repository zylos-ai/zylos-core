import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadCoreModule } from './router/core-modules.js';
import { MAX_ATTACHMENTS, sendError } from './c4-send-args.js';
import { CONTENT_PREFIX } from './c4-content-schema.js';
import { deliverExternal, openExternalSend } from './c4-send-external.js';
import { readConfiguredSessionMode } from './c4-outbound-session.js';
import {
  detectMediaKind, mediaSourceRoots, openMediaSource, opensOutboundMedia, parseOutboundMedia, removeStagedCopy,
  stageOutboundFile,
} from './c4-outbound-media.js';

const { readChannelCapabilities } = await loadCoreModule('component-hook-declarations.js');
const { componentSandboxSelected } = await loadCoreModule('sandbox/component-command.js');

const mixed = () => sendError('MEDIA_FORMAT_INVALID',
  'A message sent with --attach cannot also start with [MEDIA:]. Pass every file with --attach and only text on stdin. ' +
  'Nothing was sent or recorded.');

// The row of a native send ends in [ATTACHED:] lines, which would break a structured
// message; split sending gives the files rows of their own, but both refuse alike.
const structured = () => sendError('INVALID_ARGS',
  'A message sent with --attach must be plain text. Send a structured [C4-JSON] message on its own, ' +
  'or place a registered file inside it as the channel skill describes. Nothing was sent or recorded.');

/** The audit line for one attachment: the host path that was checked, never a staged copy. */
export const attachedLine = file => `[ATTACHED: ${file}]`;

/**
 * Send text and `--attach` files to an external channel. Every file is checked
 * before anything is recorded or sent. A component that declares
 * `c4_capabilities.attachments` gets one stdin packet with the files listed
 * separately. Any other component gets the text first and then one
 * `[MEDIA:<kind>]<path>` message per file, each recorded on its own; the
 * first failure stops the rest.
 */
export async function sendWithAttachments(request, body, sources, { api, skillsDir, env = process.env,
  readSessionMode = readConfiguredSessionMode, runHook, spawnSender = spawn, mediaTmpRoot, now = Date.now() } = {}) {
  if (!sources.length || sources.length > MAX_ATTACHMENTS) {
    throw sendError('INVALID_ARGS', `Pass 1 to ${MAX_ATTACHMENTS} --attach files. Nothing was sent or recorded.`);
  }
  if (opensOutboundMedia(body)) throw mixed();
  if (body.startsWith(CONTENT_PREFIX)) throw structured();
  const target = await openExternalSend(request, { api, skillsDir, env, readSessionMode, runHook });
  const { root, channel } = target;
  const { attachments: native } = readChannelCapabilities(channel, skillsDir);
  const stage = componentSandboxSelected(root, channel);
  const files = [];
  try {
    const roots = mediaSourceRoots(root, { tmpRoot: mediaTmpRoot });
    for (const source of sources) {
      if (/[\r\n]/.test(source)) throw sendError('INVALID_ARGS', 'An --attach path cannot contain a line break. Nothing was sent or recorded.');
      const opened = await openMediaSource(source, roots);
      files.push(opened);
      // `source` is what the caller passed and what the audit records; `opened.path` is the
      // resolved file that was checked and is what an unsandboxed component receives.
      Object.assign(opened, { source, kind: await detectMediaKind(opened.handle), name: path.basename(source) });
    }
    const options = { api, env, spawnSender, root, channel, stage, files, now };
    return native ? await sendNative(target, body, options) : await sendSplit(target, body, options);
  } finally {
    await Promise.all(files.map(file => file.handle.close().catch(() => {})));
  }
}

async function sendNative(target, body, { api, env, spawnSender, root, channel, stage, files, now }) {
  const content = await target.applyHook(body);
  // A hook may rewrite the text; the files still travel only as attachments.
  if (opensOutboundMedia(content)) throw mixed();
  if (content.startsWith(CONTENT_PREFIX)) throw structured();
  const staged = [];
  // Copies are kept only once the component has taken the message; any earlier
  // failure, or a failed sender, removes them at once instead of after an hour.
  try {
    for (const file of files) {
      staged.push(stage ? await stageOutboundFile(file.handle, { root, component: channel, name: file.name, now }) : null);
    }
    target.checkAdmission();
    const attachments = files.map((file, i) => ({ kind: file.kind, path: staged[i]?.path ?? file.path, name: file.name }));
    const recorded = [content, ...files.map(file => attachedLine(file.source))].filter(Boolean).join('\n');
    return await deliverExternal(target, recorded, content, { api, env, spawnSender, attachments });
  } catch (error) {
    for (const copy of staged) if (copy) removeStagedCopy(root, channel, copy.id);
    throw error;
  }
}

async function sendSplit(target, body, { api, env, spawnSender, root, channel, stage, files, now }) {
  const parts = [
    ...(body ? [{ label: 'the text', content: body }] : []),
    ...files.map(file => ({ label: file.name, file, content: `[MEDIA:${file.kind}]${file.source}` })),
  ];
  // Every part passes its hook and its own check before the first one is sent.
  // A hook may rewrite the text but not turn it into an attachment line, and
  // may only pass or abort a file part: a rewritten file part would no longer
  // deliver the file the caller named.
  for (const part of parts) {
    const content = await target.applyHook(part.content);
    if (part.file && content !== part.content) {
      throw sendError('HOOK_INVALID_OUTPUT', `The BeforeSend hook rewrote the part that sends ${part.label}. ` +
        'A hook can pass or abort an --attach file but not rewrite it. Nothing was sent or recorded.');
    }
    if (!part.file && opensOutboundMedia(content)) throw mixed();
    if (!part.file && content.startsWith(CONTENT_PREFIX)) throw structured();
    part.content = content;
  }
  const unsent = from => { for (const part of parts.slice(from)) if (part.stageId) removeStagedCopy(root, channel, part.stageId); };
  try {
    // The record keeps the path the caller passed; the component gets the file
    // opened and checked above, never a second lookup of that path. Both the
    // recorded and the delivered message must be a valid one-line [MEDIA:].
    for (const part of parts) {
      if (!part.file) { part.delivered = part.content; continue; }
      const { file } = part;
      parseOutboundMedia(part.content);
      const copy = stage ? await stageOutboundFile(file.handle, { root, component: channel, name: file.name, now }) : null;
      part.stageId = copy?.id;
      part.delivered = `[MEDIA:${file.kind}]${copy ? copy.path : file.path}`;
      parseOutboundMedia(part.delivered);
    }
    target.checkAdmission();
  } catch (error) {
    unsent(0);
    throw error;
  }
  let record;
  for (const [index, part] of parts.entries()) {
    try {
      record = await deliverExternal(target, part.content, part.delivered, { api, env, spawnSender });
    } catch (error) {
      // The failed part's sender has exited, so its copy goes with the unsent ones.
      unsent(index);
      if (parts.length === 1) throw error;
      const list = items => (items.length ? items.map(item => item.label).join(', ') : 'none');
      throw Object.assign(sendError('SEND_FAILED',
        `Stopped at part ${index + 1} of ${parts.length} (${error.code || 'ERROR'}: ${error.message}). ` +
        `Sent: ${list(parts.slice(0, index))}. Failed: ${part.label}. Not sent: ${list(parts.slice(index + 1))}. ` +
        'Do not resend the parts already sent.'), { exitCode: error.exitCode ?? 1, cause: error });
    }
  }
  return record;
}
