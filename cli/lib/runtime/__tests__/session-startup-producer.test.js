import { isolatedTmux } from '../../../../test/helpers/isolated-tmux.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const tmuxBinary = process.env.TEST_TMUX_BIN || 'tmux';

async function launchFixture(t) {
  const {dir,socketPath,tmux}=isolatedTmux(t,{prefix:'session-runtime-sp-',tmuxArgs:['-u'],timeout:2000});
  const root = await fs.realpath(dir);
  const runnerRoot = await fs.realpath(path.dirname(process.env.HOME));
  assert.match(path.basename(runnerRoot), /^zylos-tests-/);
  assert.ok(root.startsWith(runnerRoot + path.sep));
  assert.ok(socketPath.startsWith(dir + path.sep));
  const log = path.join(root, 'c4.jsonl');
  const report = path.join(root, 'runtime.json');
  const recorder = path.join(root, 'record.mjs');
  const command = path.join(root, 'runtime.mjs');
  const harness = path.join(root, 'launch.mjs');
  const env = {PATH:process.env.PATH, HOME:root, ZYLOS_DIR:root,
    PM2_HOME:path.join(root,'pm2'), TMPDIR:path.join(root,'tmp'), TZ:'Asia/Singapore',
    C4_CALL_LOG:log};
  for (const dir of ['.claude/skills/comm-bridge/scripts','pm2','tmp']) {
    await fs.mkdir(path.join(root,dir),{recursive:true});
  }
  await fs.writeFile(log,'');
  // Real C4 CLI execution is replaced at its isolated installation path. The
  // recorder below observes every C4 subprocess API call, not just enqueue.
  for (const name of ['control','receive','send']) {
    await fs.writeFile(path.join(root,`.claude/skills/comm-bridge/scripts/c4-${name}.js`),'process.stdout.write("fixture C4 child\\n");\n');
  }
  await fs.writeFile(recorder,`
import childProcess from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const root=${JSON.stringify(root)},log=${JSON.stringify(log)};
for(const api of ['exec','execSync','execFile','execFileSync','spawn','spawnSync','fork']) {
  const original=childProcess[api];
  childProcess[api]=function(...args) {
    const words=[String(args[0]),...(Array.isArray(args[1])?args[1].map(String):[])];
    if(words.some(word=>/c4-[a-z-]+\\.[cm]?js/.test(word))) {
      fs.appendFileSync(log,JSON.stringify({api,words,pid:process.pid})+'\\n');
      if(!words.some(word=>word.includes(root+'/.claude/skills/comm-bridge/scripts/c4-'))) {
        throw new Error('C4 call escaped isolated installation');
      }
    }
    return Reflect.apply(original,this,args);
  };
}
syncBuiltinESMExports();
`);
  env.NODE_OPTIONS = `--import=${recorder}`;
  await fs.writeFile(path.join(root,'.env'),
    `ZYLOS_TMUX_INHERIT=NODE_OPTIONS,C4_CALL_LOG,PM2_HOME,TMPDIR\n`);
  await fs.writeFile(command,`#!${process.execPath}
import fs from 'node:fs';
if (process.argv.includes('--help')) console.log(' --no-daemon --model MODEL --effort EFFORT ');
else {
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid }));
  setInterval(() => {}, 1000);
}
`,{mode:0o700});
  await fs.writeFile(harness,`
import fs from 'node:fs/promises';
import { launchSession } from ${JSON.stringify(new URL('../launch-flow.js',import.meta.url).href)};
const options={root:${JSON.stringify(root)},env:{...process.env,CLAUDE_BIN:${JSON.stringify(command)}},tmux:{binary:${JSON.stringify(tmuxBinary)},socketPath:${JSON.stringify(socketPath)},configFile:'/dev/null'}};
const launched=launchSession({runtime:'claude',sessionGroup:null,runId:'startup-producer-test',sessionMode:'single',launchConfig:{runtime:'claude',mode:'default'}}, options);
await launched;
for(let i=0;i<200;i++){try{await fs.access(${JSON.stringify(report)});break;}catch{}await new Promise(r=>setTimeout(r,10));}
console.log(await fs.readFile(${JSON.stringify(report)},'utf8'));
`);
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    assert.ok(env[key] === root || env[key].startsWith(root + path.sep), key);
  }
  t.diagnostic(JSON.stringify({ isolation: { HOME: env.HOME, ZYLOS_DIR: env.ZYLOS_DIR,
    PM2_HOME: env.PM2_HOME, TMPDIR: env.TMPDIR, socketPath,
    database: 'unused: C4 subprocesses use fixture scripts' } }));
  // The helper starts the private server with a clean global environment and verifies it.
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'isolation-check');
  const {stdout} = await exec(process.execPath,[harness],{env,timeout:10000});
  assert.ok(Number.isSafeInteger(JSON.parse(stdout).pid), 'the managed runtime launched');
  const firstCall = (await fs.readFile(log,'utf8')).split('\n', 1)[0];
  assert.equal(firstCall, '', 'launch must not make a fallback C4 call');
}

// Real adapter launch with a stub runtime and isolated C4 subprocess recorder.
// Run for startup producer or adapter changes. Unrelated UI changes may skip.
// The runner and fixture isolate HOME, ZYLOS_DIR, PM2_HOME, TMPDIR and tmux.
// No model, PM2 or database starts. Fixture teardown stops the private tmux
// server and its runtime loop, including after failure.
test('Claude launch without a SessionStart prompt hook has no adapter C4 fallback', launchFixture);
