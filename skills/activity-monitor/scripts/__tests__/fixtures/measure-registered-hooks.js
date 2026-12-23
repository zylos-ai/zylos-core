// Linux Agent Runner. Usage: node measure-registered-hooks.js BASE HEAD [SAMPLES]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { healthEvents, healthPayload, registeredCommands, statusPayload, toolEvents, toolPayload } from './registered-hook-commands.js';

const [base, head, count = '100'] = process.argv.slice(2);
assert.ok(process.platform === 'linux' && base && head && Number.isSafeInteger(Number(count)) && Number(count) >= 100,
  'Usage on Linux: node measure-registered-hooks.js BASE HEAD [SAMPLES >= 100]');

const measure = fileURLToPath(new URL('./measure-registered-hook.py', import.meta.url));
// Keep UNIX socket paths short even when the Runner checkout is deeply nested.
const temp = fs.mkdtempSync(path.join('/tmp', 'zylos-hook-perf-'));
process.once('exit', () => fs.rmSync(temp, { recursive: true, force: true }));

function summary(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
}

const results = { node: process.version, samplesPerEntry: Number(count), revisions: {} };
for (const [revision, directory] of Object.entries({ baseline: base, head })) {
  const checkout = fs.realpathSync(directory);
  results.revisions[revision] = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
  const home = path.join(temp, revision);
  const root = path.join(home, 'zylos');
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.symlinkSync(path.join(checkout, 'skills'), path.join(root, '.claude', 'skills'), 'dir');
  const commands = await registeredCommands(checkout, root, home);
  const identity = { v: 1, runtime: 'claude', session_group: 'fixture', run_id: 'run-1', session_id: 'session-1' };
  const cases = [
    ...Object.entries(toolEvents).map(([event, normalized]) => ({
      name: event, output: 'events.jsonl', command: commands.activity[event],
      payload: { ...toolPayload, hook_event_name: event },
      fields: { ...identity, event: normalized, tool_input: { file_path: '/fixture.txt' }, tool: 'Read', tool_use_id: 'tool-1' },
    })),
    { name: 'statusLine', output: 'statusline.json', command: commands.statusLine, payload: statusPayload, fields: statusPayload },
    ...Object.entries(healthEvents).map(([event, normalized]) => ({
      name: `health:${event}`, output: 'events.jsonl', command: commands.health[event], payload: healthPayload(event),
      fields: { ...identity, type: 'runtime_health', source: 'hook', event: normalized, prompt_id: 'prompt-1',
        ...(event === 'StopFailure' ? { error: 'rate_limit', notice_match: { sourceId: 11, kind: 'quota' } } : { error: null }) },
    })),
  ];
  results[revision] = {};
  for (const [index, entry] of cases.entries()) {
    const caseRoot = path.join(home, `sample-${index}`);
    const result = spawnSync('python3', [measure, count], {
      input: JSON.stringify(entry), encoding: 'utf8',
      env: { HOME: home, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
        ZYLOS_DIR: caseRoot, ZYLOS_PACKAGE_ROOT: checkout, ZYLOS_SESSION_GROUP: 'fixture',
        ZYLOS_RUN_ID: 'run-1', ZYLOS_MODEL_CONFIG: '{"runtime":"claude"}', TZ: 'UTC' },
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr || result.signal);
    const { samples, windowSeconds } = JSON.parse(result.stdout);
    assert.equal(samples.length, Number(count));
    const cpu = samples.map(sample => sample.cpuMs);
    results[revision][entry.name] = {
      cpuMs: summary(cpu), wallMs: summary(samples.map(sample => sample.wallMs)), windowSeconds,
      cpuSecondsPerWindowSecond: cpu.reduce((sum, value) => sum + value, 0) / 1000 / windowSeconds,
    };
  }
}
console.log(JSON.stringify(results, null, 2));
if (Object.values(results.head).some(entry => entry.cpuMs.p95 > 100)) process.exitCode = 1;
