// PM2 Ecosystem Configuration for Zylos
// This file defines all PM2-managed services with proper environment setup
//
// Usage:
//   pm2 start ~/zylos/pm2/ecosystem.config.cjs
//   pm2 save
//   pm2 startup  # Configure boot auto-start

const path = require('path');
const os = require('os');

const fs = require('fs');
const { createRequire } = require('module');

const HOME = os.homedir();
// Match the CLI instance root (cli/lib/config.js), including non-default installs.
// Keeping one root for every service prevents a custom instance from starting
// Core services or loading component registrations from the default instance.
const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(HOME, 'zylos');
const ZYLOS_META_DIR = path.join(ZYLOS_DIR, '.zylos');
const SKILLS_DIR = path.join(ZYLOS_DIR, '.claude', 'skills');
const BIN_DIR = path.join(ZYLOS_DIR, 'bin');
const HTTP_DIR = path.join(ZYLOS_DIR, 'http');

// Read a value with the same dotenv grammar used by session startup.
function readEnvValue(key, defaultValue = '') {
  let content;
  try {
    content = fs.readFileSync(path.join(ZYLOS_DIR, '.env'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return defaultValue;
    throw error;
  }
  const sourceRoot = path.resolve(__dirname, '../..');
  const sourceLayout = __dirname === path.join(sourceRoot, 'templates', 'pm2');
  const loader = sourceLayout
    ? path.join(sourceRoot, 'skills/comm-bridge/scripts/core-config-loader.js')
    : path.join(SKILLS_DIR, 'comm-bridge/scripts/core-config-loader.js');
  const { resolveCoreConfigModule } = require(loader);
  const { parse } = createRequire(resolveCoreConfigModule())('dotenv');
  return parse(content)[key] ?? defaultValue;
}

// Build PATH: Claude locations + user's full shell PATH + PM2's own PATH
// Deduplicate to prevent PATH bloat across PM2 restarts — each restart
// re-evaluates this file with process.env.PATH already containing the
// previous ENHANCED_PATH, which would otherwise compound indefinitely.
const ENHANCED_PATH = [...new Set([
  path.join(HOME, '.local', 'bin'),
  path.join(HOME, '.claude', 'bin'),
  ...(readEnvValue('SYSTEM_PATH') || '').split(':').filter(Boolean),
  ...(process.env.PATH || '').split(':').filter(Boolean),
])].join(':');

// Passed through to the activity monitor environment. CODEX_BYPASS_PERMISSIONS sets
// the Codex project permission defaults.
const CODEX_BYPASS_PERMISSIONS = readEnvValue('CODEX_BYPASS_PERMISSIONS', 'true');

// Resolve the zylos package root so deployed skills can import CLI modules.
// activity-monitor.js imports from cli/lib/runtime/, which is part of the
// zylos npm package — not the skill's deployed directory.
const sourceRoot = path.resolve(__dirname, '../..');
let ZYLOS_PACKAGE_ROOT = fs.existsSync(path.join(sourceRoot, 'cli', 'zylos.js')) ? sourceRoot : '';
try {
  const { execSync } = require('child_process');
  const zylosBin = execSync(
    'command -v zylos 2>/dev/null || true',
    { encoding: 'utf8', env: { ...process.env, PATH: ENHANCED_PATH }, stdio: ['pipe', 'pipe', 'pipe'] }
  ).trim();
  if (!ZYLOS_PACKAGE_ROOT && zylosBin) {
    // Follow symlinks: npm installs a wrapper in .bin/ pointing to the package main file
    const realPath = fs.realpathSync(zylosBin);
    // Installed path: <prefix>/lib/node_modules/zylos/cli/zylos.js → package root 2 dirs up
    const candidate = path.dirname(path.dirname(realPath));
    if (fs.existsSync(path.join(candidate, 'cli', 'lib', 'runtime', 'index.js'))) {
      ZYLOS_PACKAGE_ROOT = candidate;
    }
  }
} catch { /* ZYLOS_PACKAGE_ROOT stays empty — activity-monitor uses relative path fallback */ }

// Core service names — components must not collide with these
const CORE_SERVICE_NAMES = new Set([
  'scheduler', 'web-console', 'c4-dispatcher', 'activity-monitor', 'sandbox-gateway', 'caddy', 'zylos-dashboard',
]);
// PM2 filters inherited environment before applying the app's explicit env.
const SENSITIVE_COMPONENT_ENV = [
  'ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'CODEX_', 'GEMINI_',
  'ANTIGRAVITY_', 'AGY_', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'SSH_AUTH_SOCK',
];

// Parse SKILL.md YAML frontmatter service block.
// Returns { name, entry } or null if no service declared.
function parseSkillService(skillMdPath, componentName) {
  const content = fs.readFileSync(skillMdPath, 'utf8');
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (!fmMatch) return null;

  const lines = fmMatch[1].split('\n');
  let inService = false;
  let serviceIndent = 0;
  const serviceProps = {};

  for (const line of lines) {
    // Detect "service:" block start
    const serviceStart = line.match(/^(\s*)service:\s*(.*)$/);
    if (serviceStart) {
      const value = serviceStart[2].trim();
      // "service: null" or "service: ~" means no service
      if (value === 'null' || value === '~' || value === 'false') return null;
      // Inline value (not a block) — skip
      if (value && value !== '') return null;
      inService = true;
      serviceIndent = serviceStart[1].length;
      continue;
    }

    if (!inService) continue;

    // Check if we've exited the service block (dedented or new top-level key)
    const lineIndent = line.match(/^(\s*)/)[1].length;
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (lineIndent <= serviceIndent) break;

    // Parse key: value within service block
    const kv = line.match(/^\s+(\w+):\s*(.+)$/);
    if (kv) serviceProps[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, '');
  }

  if (!serviceProps.entry || (serviceProps.type && serviceProps.type !== 'pm2')) return null;
  return { name: serviceProps.name || 'zylos-' + componentName, entry: serviceProps.entry };
}

// Load PM2 configs for installed components that declare a service.
// Each component can provide its own ecosystem.config.cjs in its skill directory.
// Falls back to generating a config from SKILL.md frontmatter if no ecosystem file exists.
function loadComponentServices() {
  const componentsFile = path.join(ZYLOS_META_DIR, 'components.json');
  try {
    const components = JSON.parse(fs.readFileSync(componentsFile, 'utf8'));
    const apps = [];
    const usedNames = new Set(CORE_SERVICE_NAMES);

    for (const [name, meta] of Object.entries(components)) {
      try {
        // Skip components that haven't finished setup (AI-mode install in progress)
        if (meta && meta.setupComplete === false) continue;

        const skillDir = (meta && meta.skillDir) || path.join(SKILLS_DIR, name);

        // Invalid profiles also select the wrapper, which reports admission failure.
        let sandboxed = false;
        try {
          const profile = path.join(ZYLOS_DIR, 'sandbox', 'profiles', 'components', name + '.json');
          fs.lstatSync(profile);
          const { execFileSync } = require('child_process');
          const decision = execFileSync(process.execPath, ['--input-type=module', '-e', `
            import { pathToFileURL } from 'node:url';
            const { componentSandboxSelected } = await import(pathToFileURL(process.argv[1]).href);
            process.stdout.write(String(componentSandboxSelected(process.argv[2], process.argv[3])));
          `, path.join(ZYLOS_PACKAGE_ROOT, 'cli/lib/sandbox/component-command.js'), ZYLOS_DIR, name],
          { encoding: 'utf8', timeout: 5000 });
          sandboxed = decision !== 'false';
        } catch (error) {
          if (error.code !== 'ENOENT') sandboxed = true;
        }

        // Try loading the component's own ecosystem.config.cjs
        const ecoPath = path.join(skillDir, 'ecosystem.config.cjs');
        if (!sandboxed && fs.existsSync(ecoPath)) {
          try {
            const componentConfig = require(ecoPath);
            const componentApps = componentConfig.apps || [];
            for (const app of componentApps) {
              if (usedNames.has(app.name)) {
                console.warn(`[ecosystem] Skipping component "${name}" service "${app.name}": conflicts with existing service`);
                continue;
              }
              // Copy app to avoid mutating the require() cached object
              const safeApp = {
                ...app,
                filter_env: [...new Set([...[app.filter_env].flat().filter(key => typeof key === 'string'), ...SENSITIVE_COMPONENT_ENV])],
                // Core owns the identity: a value the component wrote itself does not count.
                env: { ...app.env, PATH: ENHANCED_PATH, ZYLOS_COMPONENT: name },
              };
              usedNames.add(safeApp.name);
              apps.push(safeApp);
            }
            continue;
          } catch (err) {
            console.warn(`[ecosystem] Failed to load ${ecoPath}: ${err.message}, trying SKILL.md fallback`);
          }
        }

        // Fallback: parse SKILL.md frontmatter for service declaration
        const skillMd = path.join(skillDir, 'SKILL.md');
        if (!fs.existsSync(skillMd)) continue;
        const service = parseSkillService(skillMd, name);
        if (!service) continue;
        const relativeEntry = path.relative(skillDir, path.resolve(skillDir, service.entry));
        if (sandboxed && (!relativeEntry || relativeEntry === '..' || relativeEntry.startsWith('../'))) {
          console.error(`[ecosystem] Invalid service entry for sandboxed component "${name}"`);
          continue;
        }
        if (usedNames.has(service.name)) {
          console.warn(`[ecosystem] Skipping component "${name}" service "${service.name}": conflicts with existing service`);
          continue;
        }
        const dataDir = (meta && meta.dataDir) || path.join(ZYLOS_DIR, 'components', name);
        usedNames.add(service.name);
        apps.push({
          name: service.name,
          ...(sandboxed ? {
            script: process.execPath,
            interpreter: 'none',
            args: ['--disable-sigusr1', path.join(ZYLOS_PACKAGE_ROOT, 'cli/lib/sandbox/runner.js'), JSON.stringify({
              root: ZYLOS_DIR, name, role: 'service', command: '/zylos/runtime/bin/node',
              args: ['--disable-sigusr1', '/zylos/component/' + relativeEntry],
            })],
            cwd: ZYLOS_DIR,
            kill_timeout: 15000,
          } : { script: service.entry, cwd: skillDir, filter_env: SENSITIVE_COMPONENT_ENV }),
          env: {
            PATH: ENHANCED_PATH,
            NODE_ENV: 'production',
            // The sandbox runner sets the identity inside the sandbox from the profile.
            ...(sandboxed ? {} : { ZYLOS_COMPONENT: name }),
          },
          autorestart: true,
          max_restarts: 10,
          min_uptime: '10s',
          error_file: path.join(dataDir, 'logs', 'error.log'),
          out_file: path.join(dataDir, 'logs', 'out.log'),
          log_date_format: 'YYYY-MM-DD HH:mm:ss',
        });
      } catch (err) {
        console.warn(`[ecosystem] Skipping component "${name}": ${err.message}`);
      }
    }
    return apps;
  } catch {
    // components.json missing or malformed — return empty, core services still start
    return [];
  }
}

function sandboxGatewayNeeded() {
  if (process.env.ZYLOS_SANDBOX_GATEWAY === '1') return true;
  if (process.platform !== 'linux') return false;
  try {
    const { execFileSync } = require('child_process');
    return execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url';
      const { sandboxGatewayNeeded } = await import(pathToFileURL(process.argv[1]).href);
      process.stdout.write(String(await sandboxGatewayNeeded(process.argv[2])));
    `, path.join(ZYLOS_PACKAGE_ROOT, 'cli/lib/sandbox/gateway-lifecycle.js'), ZYLOS_DIR],
    { encoding: 'utf8', timeout: 5000 }) !== 'false';
  } catch {
    return true;
  }
}

function protectNodeService(app) {
  const interpreter = app.interpreter || app.exec_interpreter;
  // PM2 maps .ts/.tsx to Bun and other extensions to their own interpreters.
  // For ambiguous entries (including binaries), require an explicit Node interpreter.
  const isNode = interpreter
    ? /^(node|nodejs|node@[^/]+)$/.test(path.basename(interpreter))
    : ['.js', '.cjs', '.mjs'].includes(path.extname(app.script || ''));
  if (!isNode) return app;
  const flag = '--disable-sigusr1';
  const args = app.node_args ?? app.interpreter_args ?? [];
  // Leave PM2's string argument parsing intact.
  const node_args = Array.isArray(args)
    ? (args.includes(flag) ? args : [...args, flag])
    : (args.split(/\s+/).includes(flag) ? args : args + ' ' + flag);
  // PM2's ProcessContainerFork overwrites /proc/cmdline via process.title.
  // Preserve the marker there in addition to checking PM2's actual node_args.
  const env = app.env.ZYLOS_COMPONENT
    ? { ...app.env, PROCESS_TITLE: 'node ' + flag + ' ' + app.name }
    : app.env;
  return { ...app, node_args, env };
}

// Core services set ZYLOS_COMPONENT to '' so they are never taken for a component,
// even when the PM2 daemon was started from a component's environment.
module.exports = {
  apps: [
    ...(sandboxGatewayNeeded() ? [{
      name: 'sandbox-gateway',
      script: path.join(ZYLOS_PACKAGE_ROOT, 'cli', 'lib', 'sandbox', 'gateway-service.js'),
      cwd: ZYLOS_DIR,
      env: { PATH: ENHANCED_PATH, NODE_ENV: 'production', ZYLOS_DIR, ZYLOS_COMPONENT: '' },
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      kill_timeout: 7000,
      // The idle worker must survive gateway shutdown to save the process list.
      treekill: false,
    }] : []),
    {
      name: 'zylos-dashboard',
      script: path.join(SKILLS_DIR, 'dashboard', 'src', 'index.js'),
      cwd: path.join(SKILLS_DIR, 'dashboard'),
      env: {
        PATH: ENHANCED_PATH,
        ZYLOS_COMPONENT: '',
        NODE_ENV: 'production',
        ZYLOS_DIR,
        ZYLOS_PACKAGE_ROOT,
      },
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      error_file: path.join(ZYLOS_DIR, 'components', 'dashboard', 'logs', 'error.log'),
      out_file: path.join(ZYLOS_DIR, 'components', 'dashboard', 'logs', 'out.log'),
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
    },
    {
      name: 'scheduler',
      script: path.join(SKILLS_DIR, 'scheduler', 'scripts', 'daemon.js'),
      cwd: ZYLOS_DIR,
      env: {
        PATH: ENHANCED_PATH,
        ZYLOS_COMPONENT: '',
        NODE_ENV: 'production'
      },
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s'
    },
    {
      name: 'c4-dispatcher',
      script: path.join(SKILLS_DIR, 'comm-bridge', 'scripts', 'c4-dispatcher.js'),
      cwd: path.join(SKILLS_DIR, 'comm-bridge', 'scripts'),
      env: {
        PATH: ENHANCED_PATH,
        ZYLOS_COMPONENT: '',
        NODE_ENV: 'production'
      },
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s'
    },
    {
      name: 'activity-monitor',
      script: path.join(SKILLS_DIR, 'activity-monitor', 'scripts', 'activity-monitor.js'),
      cwd: HOME,
      env: {
        PATH: ENHANCED_PATH,
        ZYLOS_COMPONENT: '',
        NODE_ENV: 'production',
        CODEX_BYPASS_PERMISSIONS,
        ...(ZYLOS_PACKAGE_ROOT ? { ZYLOS_PACKAGE_ROOT } : {}),
      },
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s'
    },
    // Caddy web server (only if set up via `zylos init`)
    ...(fs.existsSync(path.join(BIN_DIR, 'caddy')) && fs.existsSync(path.join(HTTP_DIR, 'Caddyfile'))
      ? [{
          name: 'caddy',
          script: path.join(BIN_DIR, 'caddy'),
          args: `run --config ${path.join(HTTP_DIR, 'Caddyfile')} --adapter caddyfile`,
          cwd: ZYLOS_DIR,
          env: {
            PATH: ENHANCED_PATH,
            ZYLOS_COMPONENT: '',
            HOME: HOME,
          },
          autorestart: true,
          max_restarts: 10,
          min_uptime: '10s',
          kill_timeout: 5000,
        }]
      : []),
    // Component services — dynamically loaded from components.json
    ...loadComponentServices(),
  ].map(protectNodeService)
};
