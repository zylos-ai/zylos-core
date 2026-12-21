#!/usr/bin/env node
import * as database from './c4-db.js';
import { SKILLS_DIR } from './c4-config.js';
import { parseSendArgs, sendError } from './c4-send-args.js';
import { parsesOutboundMedia, readAbsorbedReply, recordVoid, sendExternal } from './c4-send-external.js';
import { sendInternal } from './c4-send-internal.js';
import { sendWithAttachments } from './c4-send-attach.js';
import { opensOutboundMedia } from './c4-outbound-media.js';
import { checkHostComponentSend } from './c4-send-host-check.js';

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let content = '';
  for await (const chunk of process.stdin) content += chunk;
  return content;
}

async function main() {
  const args = process.argv.slice(2);
  const api = database;
  let internal = args[0] === 'internal';
  let externalChannel;
  let deprecatedArgv = false;
  const warnArgv = () => {
    if (deprecatedArgv) {
      console.error('[c4-send] Deprecated: passing message as CLI argument. Use stdin/heredoc mode instead.');
      deprecatedArgv = false;
    }
  };
  try {
    // Before every branch, so internal, void and absorbed replies are checked too.
    await checkHostComponentSend(args, { isTTY: !!process.stdin.isTTY });
    if (internal) {
      if (args.includes('--attach')) throw sendError('INVALID_ARGS', 'The internal channel does not take --attach');
      console.log(await sendInternal(args, readStdin));
      return;
    }
    let request = parseSendArgs(args, { isTTY: !!process.stdin.isTTY });
    const raw = request.stdin ? await readStdin() : request.message;
    const message = raw.trimEnd();
    const attachments = request.attachments ?? [];
    if (!message && !attachments.length) throw sendError('EMPTY_CONTENT', 'Message is required');
    deprecatedArgv = !request.stdin;
    if (request.kind === 'absorbed') {
      request = readAbsorbedReply(request.runId, request.id, api);
      if (request.channel === 'internal') {
        if (attachments.length) throw sendError('INVALID_ARGS', 'The internal channel does not take --attach');
        internal = true;
        warnArgv();
        console.log(await sendInternal(['internal', request.endpoint], async () => message));
        return;
      }
    }
    if (request.kind === 'void') {
      warnArgv();
      recordVoid(request, message, { api });
      console.log('[C4] Message recorded on void channel (not dispatched)');
      return;
    }
    externalChannel = request.channel;
    if (attachments.length) {
      await sendWithAttachments(request, message, attachments, { api, skillsDir: SKILLS_DIR });
      warnArgv();
      console.log(`[C4] Message sent via ${request.channel}`);
      return;
    }
    // On a channel whose attachment text Core parses, an attachment line keeps
    // everything but the one line ending a heredoc adds, so the strict one-line
    // check sees any other trailing whitespace. Everything else is trimmed.
    const legacyMedia = parsesOutboundMedia(request.channel) && opensOutboundMedia(raw);
    const outbound = legacyMedia ? raw.replace(/\r?\n$/, '') : message;
    await sendExternal(request, outbound, { api, skillsDir: SKILLS_DIR, stageMedia: true,
      onConverted(channel, tier) {
        const format = tier === 'markdown' ? 'Markdown' : 'plain text';
        console.error(`[C4] Hint: ${channel} does not render [C4-JSON]; sent as ${format}. Send this channel an ordinary message; use --attach for files.`);
      },
    });
    warnArgv();
    console.log(`[C4] Message sent via ${request.channel}`);
    if (legacyMedia) {
      console.error('[C4] Hint: [MEDIA:] is legacy; prefer --attach <path> (supports a caption and multiple files).');
    }
  } catch (error) {
    if (typeof error.code === 'string' && error.code.startsWith('HOOK_')) {
      console.log(JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }));
      if (error.code === 'HOOK_ABORTED') console.error(`HOOK_ABORTED ${error.message}`);
      else console.error(`[C4] ${error.code}: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    warnArgv();
    if (internal) {
      console.error(`Error: ${error.code || 'INTERNAL_ERROR'}: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    if (error.message.startsWith('Usage:')) console.log(error.message);
    if (error.code === 'SEND_FAILED') {
      console.log(`[C4] Failed to send message via ${externalChannel} (exit code: ${error.exitCode})`);
      console.error(`[C4] SEND_FAILED: ${error.message}`);
      process.exitCode = error.exitCode ?? 1;
      return;
    }
    console.error(`[C4] ${error.code || 'INTERNAL_ERROR'}: ${error.message}`);
    process.exitCode = 1;
  } finally { database.close(); }
}

await main();
