import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateMountPath } from './profile.js';
import { systemMountArgs } from './probe.js';

function localDirectory(root, ...parts) {
  const dir = path.join(fs.realpathSync(root), ...parts);
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) {
    throw new Error('Expected a canonical sandbox mount directory at ' + dir);
  }
  return dir;
}

export function componentMountArgs(root, profile, socketDir, { staging, hook, node = process.execPath } = {}) {
  const runtime = fs.realpathSync(node);
  const scripts = '/zylos/.claude/skills/comm-bridge/scripts';
  const clientFile = name => fileURLToPath(new URL('./c4-client/' + name, import.meta.url));
  const args = [
    ...systemMountArgs, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind-try', '/etc/ssl/certs', '/etc/ssl/certs',
    '--ro-bind', runtime, '/zylos/runtime/bin/node',
    '--ro-bind', fileURLToPath(new URL('./entry.mjs', import.meta.url)), '/zylos/entry.mjs',
    '--ro-bind', clientFile('package.json'), scripts + '/package.json',
    '--ro-bind', clientFile('c4-client.mjs'), scripts + '/c4-client.mjs',
    ...['c4-send', 'c4-receive'].flatMap(name => ['--ro-bind', clientFile(name + '.mjs'), scripts + '/' + name + '.js']),
    '--ro-bind', fileURLToPath(new URL('../../../skills/comm-bridge/scripts/c4-receive-options.json', import.meta.url)),
    scripts + '/c4-receive-options.json',
    '--ro-bind', socketDir, '/zylos/sock',
    '--setenv', 'PATH', '/zylos/runtime/bin:/usr/bin:/bin',
    '--setenv', 'ZYLOS_DIR', '/zylos',
  ];
  if (staging) {
    const prefix = profile.name + '-';
    if (typeof staging !== 'string' || !staging.startsWith(prefix) ||
        !/^[a-z0-9][a-z0-9._-]*$/.test(staging) || staging.length <= prefix.length) {
      throw new Error('Invalid component staging directory name');
    }
    const candidate = localDirectory(root, '.zylos/staging', staging);
    const npm = path.resolve(path.dirname(runtime), '../lib/node_modules/npm');
    if (fs.existsSync(path.join(npm, 'bin/npm-cli.js'))) {
      args.push('--ro-bind', npm, '/zylos/runtime/npm',
        '--symlink', '../npm/bin/npm-cli.js', '/zylos/runtime/bin/npm');
    }
    return [...args, '--bind', candidate, '/zylos/staging', '--chdir', '/zylos/staging',
      '--setenv', 'HOME', '/tmp', '--setenv', 'npm_config_cache', '/tmp/npm-cache'];
  }

  const code = localDirectory(root, '.claude/skills', profile.name);
  const data = localDirectory(root, 'components', profile.name);
  args.push('--ro-bind', code, '/zylos/component', '--bind', data, '/zylos/data',
    '--symlink', '/zylos/component', '/zylos/.claude/skills/' + profile.name,
    '--symlink', '/zylos/data', '/zylos/components/' + profile.name,
    '--chdir', '/zylos/component', '--setenv', 'HOME', '/home/component');
  if (hook) {
    for (const file of ['hook-entry.mjs', 'source-tree.mjs']) {
      args.push('--ro-bind', fileURLToPath(new URL(file, import.meta.url)), '/zylos/' + file);
    }
  }
  if (profile.mount.persistentHome) {
    const home = path.join(data, 'sandbox-home');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    args.push('--bind', localDirectory(data, 'sandbox-home'), '/home/component');
  } else {
    args.push('--tmpfs', '/home/component');
  }
  for (const [flag, mounts] of [
    ['--ro-bind', profile.mount.extraReadOnly], ['--bind', profile.mount.extraReadWrite],
  ]) {
    for (const mount of mounts) {
      validateMountPath(mount, { root });
      const canonical = fs.realpathSync(mount);
      validateMountPath(canonical, { root: fs.realpathSync(root) });
      if (canonical !== mount) throw new Error('Sandbox mount must be canonical: ' + mount);
      if (hook && flag === '--bind' && (mount === code || code.startsWith(mount + '/') || mount.startsWith(code + '/'))) {
        throw new Error('Writable hook mount overlaps component source: ' + mount);
      }
      // Preserve the runner's mounts and keep host kernel filesystems outside
      // the sandbox. Profile validation itself only reserves the control plane.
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
