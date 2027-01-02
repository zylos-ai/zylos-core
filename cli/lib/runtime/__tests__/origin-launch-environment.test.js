import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'smol-toml';
import { tmuxNameForGroup } from '../../session-group-paths.js';
import { launchSession } from '../launch-flow.js';
import { codexAppServerFixtureSource, seedCodexTrustFixture } from '../../../../test/helpers/codex-trust.js';
import { isolatedTmux } from '../../../../test/helpers/isolated-tmux.js';

// Exercises the real shared launch flow, argv builder, launch script and tmux
// settlement. Fake executors only capture their inherited environment/argv.
// Run for launch environment changes; runtime-specific authentication can skip.
// Official runner isolates HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR; each case owns
// a private socket and fixture. isolatedTmux kills its server before cleanup.
const cases = [
  { runtime: 'codex', mode: 'multi', group: 'telegram:test' },
  { runtime: 'codex', mode: 'single', group: 'origin' },
  { runtime: 'codex', mode: 'single', group: null },
  { runtime: 'claude', mode: 'single', group: 'origin' },
  { runtime: 'agy', mode: 'single', group: 'origin' },
];
for (const { runtime, mode, group } of cases) test(`${runtime} ${mode} launch preserves environment group ${group}`, async t => {
  let receiverPid;
  const fixture = isolatedTmux(t,{prefix:'origin-launch-', beforeCleanup:async () => {
    try { fixture.tmux('kill-server'); } catch {}
    await fixture.waitForServerExit();
    if (receiverPid) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try { process.kill(receiverPid,0); }
        catch (error) { if (error.code === 'ESRCH') return; throw error; }
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail('Executor must exit before removing its fixture directory');
    }
  }});
  fixture.tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'fixture');
  const root = path.join(fs.realpathSync(fixture.dir), `instance 'with' "quotes" and \\backslash`);
  fs.mkdirSync(root);
  const alias = path.join(fixture.dir, 'instance-link');
  fs.symlinkSync(root, alias);
  const home = path.join(root,'home'); fs.mkdirSync(home);
  const executable = path.join(fixture.dir,'executor');
  const output = path.join(root,'observed.json');
  if (runtime === 'codex') seedCodexTrustFixture({ root, home });
  fs.writeFileSync(path.join(root, '.env'), 'CODEX_BYPASS_PERMISSIONS=false\n');
  fs.writeFileSync(executable, `#!${process.execPath}
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
function repairTrust() {${codexAppServerFixtureSource()}}
if (process.argv[2] === 'app-server') {
  repairTrust();
} else if (process.argv[2] === '--version') {
  console.log('codex-fixture');
} else {
  const names = ['ZYLOS_SESSION_GROUP', 'ZYLOS_RUN_ID', 'ZYLOS_DIR', 'ZYLOS_MODEL_CONFIG'];
  const identity = Object.fromEntries(names.filter(name => Object.hasOwn(process.env, name))
    .map(name => [name, process.env[name]]));
  const output = ${JSON.stringify(output)};
  fs.writeFileSync(output + '.tmp', JSON.stringify({ identity, args: process.argv.slice(2) }));
  fs.renameSync(output + '.tmp', output);
  setInterval(() => {}, 1000);
}
`, { mode: 0o700 });
  const options = {root:alias,env:{HOME:home,PATH:process.env.PATH,ZYLOS_SESSION_GROUP:'inherited-wrong',
    ZYLOS_RUN_ID:'inherited-run', ZYLOS_DIR:'/inherited-directory', ZYLOS_MODEL_CONFIG:'inherited-model'},
    runtimeExecutable:()=>executable, runtimeHelp:async()=>' --no-daemon --model ',
    tmux:{binary:fixture.binary,socketPath:fixture.socketPath,configFile:'/dev/null'}};
  console.info('launch isolation',JSON.stringify({root,home,pm2:process.env.PM2_HOME,tmp:process.env.TMPDIR,socket:fixture.socketPath,runtime,mode,group}));
  // Use a saved effort unavailable to the adapter to exercise normalization.
  const launchConfig = mode === 'multi'
    ? { runtime, mode: 'override', model: 'fixture-model', effort: 'retired-effort' }
    : { runtime, mode: 'default' };
  const runId = 'origin-test';
  const launched = await launchSession({runtime,sessionGroup:group,runId,sessionMode:mode,launchConfig},options);
  receiverPid = Number(fixture.tmux('display-message','-p','-t',`=${launched.tmuxName}`,'#{pane_pid}'));
  assert.equal(launched.tmuxName, tmuxNameForGroup(group ?? 'origin'));
  assert.doesNotMatch(fixture.tmux('show-environment','-g'), /^(?:-)?ZYLOS_/m);
  const deadline = Date.now() + 2000;
  while (!fs.existsSync(output) && Date.now() < deadline) await new Promise(resolve=>setTimeout(resolve,10));
  const observed = JSON.parse(fs.readFileSync(output,'utf8'));
  const expectedIdentity = {
    ZYLOS_RUN_ID: runId, ZYLOS_DIR: root, ZYLOS_MODEL_CONFIG: JSON.stringify(launchConfig),
    ...(group === null ? {} : { ZYLOS_SESSION_GROUP: group }),
  };
  assert.deepEqual(observed.identity, expectedIdentity);
  const settings = observed.args.flatMap((arg, index) => arg === '-c' ? [observed.args[index + 1]] : []);
  const shellSettings = settings.filter(setting => setting.startsWith('shell_environment_policy.'));
  assert.ok(shellSettings.every(setting => setting.startsWith('shell_environment_policy.set.')));
  if (runtime === 'codex') {
    assert.equal(observed.args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
    if (launchConfig.mode === 'override') {
      assert.ok(settings.some(setting => setting.startsWith('model_reasoning_effort=')));
      assert.ok(!settings.includes(`model_reasoning_effort=${JSON.stringify(launchConfig.effort)}`));
    }
    assert.equal(shellSettings.length, Object.keys(expectedIdentity).length);
    const decoded = parse(shellSettings.join('\n')).shell_environment_policy.set;
    assert.deepEqual({ ...decoded }, expectedIdentity);
    assert.ok(shellSettings.every(setting => observed.args.indexOf(setting) < observed.args.length - 1));
  } else {
    assert.ok(observed.args.includes('--dangerously-skip-permissions'));
    assert.deepEqual(shellSettings, []);
  }
  if (group !== null) {
    assert.equal(fixture.tmux('show-environment','-t',`=${launched.tmuxName}`,'ZYLOS_SESSION_GROUP'), `ZYLOS_SESSION_GROUP=${group}`);
  }
});
