import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../upgrade-check.js', import.meta.url));

export function upgradeCheckFixture(t, { routes, gitTags = {}, components = {}, current = '0.9.2', source, env = {} }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-check-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['fixture-bin', 'activity-monitor', '.zylos', 'tmp', 'pm2', '.claude/skills/comm-bridge/scripts']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  const writeJson = (file, value) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  const writeCommand = (name, command) => fs.writeFileSync(path.join(root, 'fixture-bin', name),
    '#!' + process.execPath + '\n' + command, { mode: 0o755 });
  writeJson('.zylos/components.json', components);
  writeJson('.zylos/config.json', { session_mode: 'single' });
  writeJson('package.json', { type: 'module' });
  writeJson('routes.json', routes);
  writeJson('git-tags.json', gitTags);
  const profile = path.join(root, 'profile.json');
  if (source === 'env' || source === 'saved') {
    writeJson('profile.json', {
      schemaVersion: 1,
      revision: 'test',
      providers: { github: { apiBase: 'https://mirror.test/api/' } },
    });
  }
  if (source === 'saved') {
    writeJson('.zylos/upstreams.json', { schemaVersion: 1, source: { type: 'local', path: profile } });
  }
  writeCommand('zylos', 'console.log(' + JSON.stringify(current) + ');');
  writeCommand('git', String.raw`
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    fs.appendFileSync('git.log', JSON.stringify(args) + '\n');
    const tags = JSON.parse(fs.readFileSync('git-tags.json', 'utf8'))[args.at(-1)];
    if (args[0] === 'ls-remote' && tags) {
      for (const tag of tags) console.log('a'.repeat(40) + '\trefs/tags/' + tag);
    } else {
      console.error('Git access denied by fixture');
      process.exitCode = 1;
    }
  `);
  writeCommand('curl', String.raw`
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    const url = args.at(-1);
    const input = args.includes('@-') ? fs.readFileSync(0, 'utf8') : '';
    fs.appendFileSync('curl.log', JSON.stringify({ url, args, input }) + '\n');
    const response = JSON.parse(fs.readFileSync('routes.json', 'utf8'))[url];
    if (!response) {
      console.error('Unexpected fixture URL: ' + url);
      process.exit(2);
    }
    const { status = 200, location, body = [], exitCode } = response;
    if (exitCode) {
      console.error('curl: could not connect');
      process.exit(exitCode);
    }
    const headers = 'HTTP/1.1 ' + status + ' Result\r\n'
      + (location ? 'Location: ' + location + '\r\n' : '') + '\r\n';
    if (args.includes('-D')) fs.writeFileSync(args[args.indexOf('-D') + 1], headers);
    if (args.includes('--include') || args.includes('-i')) process.stdout.write(headers);
    if (status >= 400) {
      console.error('curl: (22) The requested URL returned error: ' + status);
      process.exit(22);
    }
    process.stdout.write(JSON.stringify(body));
  `);
  fs.symlinkSync(process.execPath, path.join(root, 'fixture-bin/node'));
  fs.writeFileSync(path.join(root, '.claude/skills/comm-bridge/scripts/c4-control.js'), `
    import fs from 'node:fs';
    fs.writeFileSync('control.json', JSON.stringify(process.argv.slice(2)));
    console.log('control 12');
  `);
  const readLines = file => {
    const filename = path.join(root, file);
    return fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8').trim().split('\n').map(JSON.parse) : [];
  };
  return {
    run: (args = ['--no-notify']) => spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 8000,
      env: {
        HOME: root,
        ZYLOS_DIR: root,
        TMPDIR: path.join(root, 'tmp'),
        TZ: 'Asia/Singapore',
        PM2_HOME: path.join(root, 'pm2'),
        PATH: path.join(root, 'fixture-bin'),
        ...(source === 'env' ? { ZYLOS_UPSTREAM_CONFIG: profile } : {}),
        ...env,
      },
    }),
    calls: () => readLines('curl.log'),
    gitCalls: () => readLines('git.log'),
    log: () => fs.readFileSync(path.join(root, 'activity-monitor/activity.log'), 'utf8'),
    result: () => JSON.parse(fs.readFileSync(path.join(root, 'activity-monitor/upgrade-check-result.json'), 'utf8')),
    notified: () => fs.existsSync(path.join(root, 'control.json')),
    notice: () => JSON.parse(fs.readFileSync(path.join(root, 'control.json'), 'utf8')),
  };
}
