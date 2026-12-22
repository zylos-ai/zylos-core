import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { overlaps, validateMountPath } from './profile.js';
import { componentShareDirectory } from './share.js';
import { systemMountArgs } from './probe.js';
import { componentStagingPath, stagingRegistry } from './staging.js';
import { componentSkillDirectory, loadComponents } from '../components.js';

function localDirectory(root, ...parts) {
  const dir = path.join(fs.realpathSync(root), ...parts);
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) {
    throw new Error('Expected a canonical sandbox mount directory at ' + dir);
  }
  return dir;
}

export function sandboxComponentCodeDirectory(root, name, stagedCode) {
  const registry = loadComponents(path.join(root, '.zylos/components.json'));
  const record = Object.hasOwn(registry, name) ? registry[name] : undefined;
  const directory = stagedCode ? componentStagingPath(root, name, stagedCode) : componentSkillDirectory(root, name, record);
  const relative = path.relative(root, directory);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Sandbox component code directory must be inside the Zylos directory');
  }
  return localDirectory(root, relative);
}

export function componentMountArgs(root, profile, socketDir, { staging, hook, stagedCode, codeDirectory, node = process.execPath } = {}) {
  const runtime = fs.realpathSync(node);
  const args = [
    ...systemMountArgs, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind-try', '/etc/ssl/certs', '/etc/ssl/certs',
    '--ro-bind', runtime, '/zylos/runtime/bin/node',
    '--ro-bind', fileURLToPath(new URL('./entry.mjs', import.meta.url)), '/zylos/entry.mjs',
    '--ro-bind', socketDir, '/zylos/sock',
    '--setenv', 'PATH', '/zylos/runtime/bin:/usr/bin:/bin',
    '--setenv', 'ZYLOS_DIR', '/zylos',
  ];
  for (const file of ['exec-entry.mjs', 'exec-protocol.mjs']) {
    args.push('--ro-bind', fileURLToPath(new URL(file, import.meta.url)), '/zylos/' + file);
  }
  if (staging) {
    const target = componentStagingPath(root, profile.name, staging);
    const candidate = localDirectory(root, path.relative(root, target));
    const npm = [
      path.resolve(path.dirname(runtime), '../lib/node_modules/npm'),
      '/usr/share/nodejs/npm',
    ].find(dir => fs.existsSync(path.join(dir, 'bin/npm-cli.js')));
    if (!npm) throw new Error('Could not find npm for the sandbox Node runtime');
    const npmDir = npm.startsWith('/usr/') ? npm : '/zylos/runtime/npm';
    if (npmDir !== npm) args.push('--ro-bind', npm, npmDir);
    return [...args, '--symlink', npmDir + '/bin/npm-cli.js', '/zylos/runtime/bin/npm',
      '--bind', candidate, '/zylos/staging', '--chdir', '/zylos/staging',
      '--setenv', 'HOME', '/tmp', '--setenv', 'npm_config_cache', '/tmp/npm-cache',
      '--setenv', 'npm_config_registry', stagingRegistry(root).href,
      '--setenv', 'npm_config_userconfig', '/tmp/npm-userconfig',
      '--setenv', 'npm_config_globalconfig', '/tmp/npm-globalconfig'];
  }

  const scripts = '/zylos/.claude/skills/comm-bridge/scripts';
  const clientFile = name => fileURLToPath(new URL('./c4-client/' + name, import.meta.url));
  args.push('--ro-bind', clientFile('package.json'), scripts + '/package.json',
    '--ro-bind', clientFile('c4-client.mjs'), scripts + '/c4-client.mjs',
    '--ro-bind', clientFile('c4-control-client.mjs'), scripts + '/c4-control-client.mjs',
    '--ro-bind', clientFile('c4-db-client.mjs'), scripts + '/c4-db-client.mjs',
    '--ro-bind', fileURLToPath(new URL('../../../skills/comm-bridge/scripts/owner-notice-cli.js', import.meta.url)),
    scripts + '/owner-notice-cli.js',
    '--ro-bind', fileURLToPath(new URL('../../../skills/comm-bridge/scripts/upgrade-request-cli.js', import.meta.url)),
    scripts + '/upgrade-request-cli.js',
    ...['c4-send', 'c4-receive', 'c4-control', 'c4-db', 'c4-owner-notice', 'upgrade-request'].flatMap(name => ['--ro-bind', clientFile(name + '.mjs'), scripts + '/' + name + '.js']),
    '--ro-bind', fileURLToPath(new URL('../../../skills/comm-bridge/scripts/c4-receive-options.json', import.meta.url)),
    scripts + '/c4-receive-options.json');

  const code = codeDirectory ?? sandboxComponentCodeDirectory(root, profile.name, stagedCode);
  const data = localDirectory(root, 'components', profile.name);
  args.push('--ro-bind', code, '/zylos/component', '--bind', data, '/zylos/data',
    '--symlink', '/zylos/component', '/zylos/.claude/skills/' + profile.name,
    '--symlink', '/zylos/data', '/zylos/components/' + profile.name,
    '--chdir', '/zylos/component', '--setenv', 'HOME', '/home/component');
  if (hook) {
    args.push('--ro-bind', fileURLToPath(new URL('hook-entry.mjs', import.meta.url)), '/zylos/hook-entry.mjs');
  }
  if (profile.mount.persistentHome) {
    const home = path.join(data, 'sandbox-home');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    args.push('--bind', localDirectory(data, 'sandbox-home'), '/home/component');
  } else {
    args.push('--tmpfs', '/home/component',
      '--ro-bind', fileURLToPath(new URL('./README-TEMPORARY', import.meta.url)), '/home/component/README-TEMPORARY');
  }
  const share = componentShareDirectory(root, profile.name);
  if (['/zylos', '/proc', '/dev', '/sys', '/home/component'].some(file => overlaps(file, share))) {
    throw new Error('Component share overlaps a sandbox runtime path: ' + share);
  }
  args.push('--bind', share, share, '--setenv', 'ZYLOS_EXEC_CWD', share);
  for (const [flag, mounts] of [
    ['--ro-bind', profile.mount.extraReadOnly], ['--bind', profile.mount.extraReadWrite],
  ]) {
    for (const mount of mounts) {
      if (overlaps(mount, share)) {
        throw new Error('Extra mount overlaps the component share directory: ' + mount);
      }
      validateMountPath(mount, { root, writable: flag === '--bind' });
      const canonical = fs.realpathSync(mount);
      if (canonical !== mount) throw new Error('Sandbox mount must be canonical: ' + mount);
      if (flag === '--bind' && overlaps(canonical, code)) {
        throw new Error('Writable mount overlaps component source: ' + mount);
      }
      // Preserve the runner's mounts and keep host kernel filesystems outside
      // the sandbox.
      const runtimePaths = ['/zylos', '/proc', '/sys', '/dev', '/tmp', '/home/component',
        '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ssl/certs'];
      if (runtimePaths.some(file => mount === file || mount.startsWith(file + '/') || file.startsWith(mount + '/'))) {
        throw new Error('Extra mount overlaps a sandbox runtime path: ' + mount);
      }
      const stat = fs.statSync(canonical);
      if (!stat.isDirectory() && !stat.isFile()) throw new Error('Unsupported sandbox mount: ' + mount);
      args.push(flag, canonical, mount);
    }
  }
  return args;
}
