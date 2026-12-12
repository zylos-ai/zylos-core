#!/usr/bin/env node
import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import { agyConfigurationPaths } from '../../cli/lib/runtime/agy/hooks.js';

for await (const _ of process.stdin) {
  // The native CLI consumes one model request on stdin.
}

const config = agyConfigurationPaths();
const { mcpServers } = JSON.parse(fs.readFileSync(config.mcp, 'utf8'));
let response;
if (!mcpServers.dream) {
  response = { groups: [{ group: 'origin', summary: 'Processed range', items: [] }] };
} else {
  const { dreaming } = JSON.parse(fs.readFileSync(config.hooks, 'utf8'));
  const { command } = dreaming.PreToolUse[0].hooks[0];
  const complete = process.env.DREAM_FIXTURE_HOOK_INPUT === 'complete';
  const event = JSON.stringify({ toolCall: {
    name: 'call_mcp_tool', args: { ServerName: 'dream', ToolName: 'read_memory' },
  } });
  const output = await new Promise((resolve, reject) => {
    const child = exec(`exec ${command}`, { timeout: 10_000, killSignal: 'SIGKILL' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin.on('error', reject);
    if (complete) child.stdin.end(event);
    else child.stdin.write(event);
  });
  const { decision } = JSON.parse(output);
  assert.equal(decision, complete ? 'allow' : 'deny');
  if (complete) {
    fs.appendFileSync(mcpServers.dream.env.ZYLOS_MEMORY_DREAM_TOOL_STATS, '1\n', { mode: 0o600 });
  }
  response = { diary: '', rule_candidates: [], pages_changed: [], pages_created: [], skipped: [] };
}

process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: response } }) + '\n');
