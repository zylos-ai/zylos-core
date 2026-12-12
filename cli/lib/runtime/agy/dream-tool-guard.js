#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const names = new Set(['edit_memory', 'read_memory', 'grep_memory', 'glob_memory']);
const MAX_INPUT_LENGTH = 256 * 1024;
export const HOOK_TIMEOUT_SECONDS = 5;
const INPUT_TIMEOUT_MS = (HOOK_TIMEOUT_SECONDS * 1000) - 500;

function usesMemoryTool(tool) {
  return tool?.name === 'call_mcp_tool' && tool.args?.ServerName === 'dream' && names.has(tool.args.ToolName);
}

function readsStepOutput(file, { conversationId, artifactDirectoryPath }, brain) {
  if (typeof file !== 'string' || !brain || typeof conversationId !== 'string'
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(conversationId)) return false;
  const directory = path.join(brain, conversationId);
  const prefix = path.join(directory, '.system_generated', 'steps') + path.sep;
  if (artifactDirectoryPath !== directory || !file.startsWith(prefix)) return false;
  const [step, basename, extra] = file.slice(prefix.length).split(path.sep);
  if (!step || /\D/.test(step) || basename !== 'output.txt' || extra !== undefined) return false;
  return fs.realpathSync(file) === file && fs.lstatSync(file).isFile();
}

function eventFrom(payload) {
  try {
    const event = JSON.parse(payload);
    return typeof event?.toolCall?.name === 'string' ? event : null;
  } catch {
    return null;
  }
}

export async function guardDreamTool(stdin, { memoryMode, descriptions, brain, evidence, now = () => performance.now() }) {
  const started = now();
  function decide(reason, memoryTool = false) {
    const waitedMs = Math.round(now() - started);
    if (evidence && (reason || memoryTool)) {
      try { fs.appendFileSync(evidence, JSON.stringify({ reason, memoryTool, waitedMs }) + '\n', { mode: 0o600 }); }
      catch (error) { console.error(`Dream tool guard diagnostic unavailable: ${error.code ?? error.message}`); }
    }
    return reason ? { decision: 'deny', reason: `${reason} (waited ${waitedMs} ms)` } : { decision: 'allow' };
  }

  let payload = '';
  let timedOut = false;
  stdin.setEncoding('utf8');
  const timeout = setTimeout(() => {
    timedOut = true;
    stdin.destroy();
  }, INPUT_TIMEOUT_MS);
  try {
    for await (const chunk of stdin) {
      if (payload.length + chunk.length > MAX_INPUT_LENGTH) return decide('Tool input exceeds the size limit');
      payload += chunk;
    }
  } catch {
    if (!timedOut) return decide('Tool input could not be read');
  } finally {
    clearTimeout(timeout);
  }
  const event = eventFrom(payload);
  const tool = event?.toolCall;
  const memoryTool = usesMemoryTool(tool);
  // A buffered request without EOF can identify a refusal but cannot authorize a call.
  if (timedOut) return decide('Timed out waiting for tool input EOF', memoryTool);
  if (!event) return decide('Tool input is not a valid hook event');
  const readsDescription = tool.name === 'read_file' && descriptions
    && [...names].some(name => tool.args?.Path === path.join(descriptions, `${name}.json`));
  if (tool.name === 'finish' || (memoryMode && (memoryTool || readsDescription))) {
    return decide(null, memoryTool);
  }
  if (memoryMode && tool.name === 'read_file') {
    try {
      if (readsStepOutput(tool.args?.Path, event, brain)) return decide(null);
    } catch {
      return decide('Tool output file could not be inspected');
    }
  }
  return decide('Tool is not allowed in this dream call', memoryTool);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, descriptions, brain, evidence] = process.argv.slice(2);
  const decision = await guardDreamTool(process.stdin, { memoryMode: mode === 'memory', descriptions, brain, evidence });
  process.stdout.write(JSON.stringify(decision) + '\n');
}
