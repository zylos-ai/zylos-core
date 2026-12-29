import { shellTool } from '../../skills/comm-bridge/scripts/tool-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { ZYLOS_DIR } from './config.js';
import { savePm2ProcessList } from './pm2-save.js';
import { resolvePm2Home } from './pm2-logrotate.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import maintenance from './upgrade-maintenance.cjs';

const require = createRequire(import.meta.url);
const SENSITIVE_COMPONENT_ENV = [
  'ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'CODEX_', 'GEMINI_',
  'ANTIGRAVITY_', 'AGY_', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'SSH_AUTH_SOCK',
];

// PM2 copies its registration fields into the environment of forked apps.
// Starting an app with filter_env can bypass PM2's own safeExtend filter.
const PM2_APP_ENV_KEYS = [
  'pm_id', 'name', 'namespace', 'status', 'pm_exec_path', 'cwd', 'pm_cwd', 'pm_pid_path',
  'pm_out_log_path', 'pm_err_log_path', 'pm_log_path', 'exec_interpreter',
  'exec_mode', 'args', 'node_args', 'env', 'pid', 'command', 'username',
  'created_at', 'pm_uptime', 'restart_time', 'unstable_restarts', 'exit_code',
  'restart_delay', 'exp_backoff_restart_delay', 'prev_restart_delay',
  'kill_timeout', 'kill_retry_time', 'listen_timeout', 'wait_ready',
  'min_uptime', 'max_restarts', 'autorestart', 'autostart', 'stop_exit_codes',
  'cron_restart', 'watch', 'ignore_watch', 'treekill', 'shutdown_with_message',
  'windowsHide', 'merge_logs', 'log_type', 'log_date_format', 'instances',
  'instance_var', 'NODE_APP_INSTANCE', 'filter_env', 'automation', 'pmx',
  'pmx_module', 'axm_actions', 'axm_monitor', 'axm_options', 'axm_dynamic',
  'versioning', 'vizion', 'vizion_running', 'unique_id', 'PROCESS_TITLE',
  'km_link', 'PM2_INTERACTOR_PROCESSING',
];
const PM2_SNAPSHOT_METADATA_KEYS = [
  ...PM2_APP_ENV_KEYS, 'version', 'node_version', 'script', '_', 'increment_var',
  'PM2_USAGE', 'PM2_JSON_PROCESSING', '_pm2_version',
];

export function ecosystemStartEnvironment(env) {
  if (!Object.hasOwn(env, 'pm_id')) return env;
  const childEnv = { ...env };
  for (const key of PM2_APP_ENV_KEYS) delete childEnv[key];
  return childEnv;
}

// PM2 flattens the effective app environment alongside registration metadata.
export function serviceEnvironmentSnapshot(list, name) {
  let snapshot;
  for (const row of list) {
    if (row.name !== name) continue;
    const registration = row.pm2_env;
    if (!registration || typeof registration !== 'object' || Array.isArray(registration)) {
      throw Error(`Invalid PM2 environment for ${name}`);
    }
    const env = Object.fromEntries(
      Object.entries(registration).filter(([, value]) => typeof value === 'string'),
    );
    for (const key of PM2_SNAPSHOT_METADATA_KEYS) delete env[key];
    delete env[name];
    for (const field of ['instance_var', 'increment_var']) {
      if (typeof registration[field] === 'string') delete env[registration[field]];
    }
    const cleaned = systemSendEnvironment(env);
    if (snapshot && !isDeepStrictEqual(snapshot, cleaned)) {
      throw Error(`Inconsistent PM2 environments for ${name}`);
    }
    snapshot = cleaned;
  }
  return snapshot;
}

export function serviceStartEnvironment(snapshot, {
  fallback = systemSendEnvironment(), overrides = {}, host = false,
} = {}) {
  if (!snapshot) return { ...ecosystemStartEnvironment(fallback), ...overrides };
  // The PM2 client must reach the daemon that supplied the snapshot even if
  // the saved app environment has a different HOME or PM2_HOME.
  const env = { ...snapshot, PM2_HOME: resolvePm2Home(), ZYLOS_DIR, ...overrides };
  return host ? { ...componentPm2Environment(env), ...overrides } : env;
}

export function componentPm2Environment(env = process.env) {
  const childEnv = systemSendEnvironment(env);
  for (const key of Object.keys(childEnv)) {
    if (SENSITIVE_COMPONENT_ENV.some(pattern => key.includes(pattern))) delete childEnv[key];
  }
  return childEnv;
}

function hasComponentEnvFilter(app) {
  return Array.isArray(app.filter_env) && SENSITIVE_COMPONENT_ENV.every(key => app.filter_env.includes(key));
}

function isHostComponentApp(app) {
  const identity = app.env?.ZYLOS_COMPONENT;
  return (typeof identity === 'string' && identity.length > 0) || hasComponentEnvFilter(app);
}

function ecosystemApps(ecosystemPath) {
  if (!fs.existsSync(ecosystemPath)) return [];
  delete require.cache[require.resolve(ecosystemPath)];
  const config = require(ecosystemPath);
  if (!Array.isArray(config?.apps)) throw Error('invalid ecosystem apps');
  return config.apps;
}

function ecosystemAppNames(ecosystemPath, matches) {
  return ecosystemApps(ecosystemPath).filter(matches).map(app => app.name);
}

export function filteredComponentServices(ecosystemPath) {
  return ecosystemAppNames(ecosystemPath, hasComponentEnvFilter);
}

export function componentServiceNames(ecosystemPath) {
  return ecosystemAppNames(ecosystemPath, app => isHostComponentApp(app) || maintenance.sandboxServiceComponent(app));
}

export function ecosystemServiceGroups(ecosystemPath, root) {
  const names = new Set(), components = new Set(), sandbox = new Set();
  for (const app of ecosystemApps(ecosystemPath)) {
    if (typeof app?.name !== 'string') continue;
    names.add(app.name);
    const sandboxComponent = maintenance.sandboxServiceComponent(app, root);
    if (sandboxComponent) sandbox.add(app.name);
    if (sandboxComponent || isHostComponentApp(app)) components.add(app.name);
  }
  return { names, components, sandbox };
}

/**
 * Names of the apps the ecosystem file starts for a host component, matched by the ZYLOS_COMPONENT value the Core
 * ecosystem injects. Empty when the file is missing, cannot be evaluated or predates the injection: the caller then
 * starts the component as before, with the identity set explicitly, so a broken Core ecosystem never stops a
 * component start (or the restart of the old version when an upgrade rolls back).
 */
export function componentEcosystemServices(ecosystemPath, component) {
  if (!fs.existsSync(ecosystemPath)) return [];
  try {
    delete require.cache[require.resolve(ecosystemPath)];
    return require(ecosystemPath).apps.filter(app => app.env?.ZYLOS_COMPONENT === component).map(app => app.name);
  } catch {
    return [];
  }
}

/** PM2 environment for starting a host component outside the Core ecosystem. */
export function hostComponentPm2Environment(component, env = process.env) {
  return { ...componentPm2Environment(env), ZYLOS_COMPONENT: component };
}

export function getCoreEcosystemPath() {
  return path.join(ZYLOS_DIR, 'pm2', 'ecosystem.config.cjs');
}

export function createPm2Helpers({
  exec = execSync,
  exists = fs.existsSync,
} = {}) {
  function deletePm2Process(name, { stdio = 'pipe' } = {}) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error('Invalid service name');
    try {
      exec(`${shellTool('pm2')} delete "${name}" 2>/dev/null`, { stdio });
    } catch (error) {
      const list = readPm2List();
      if (list.some(process => process.name === name)) throw error;
    }
  }

  function readPm2List() {
    try {
      const output = exec(`${shellTool('pm2')} jlist 2>/dev/null`, { encoding: 'utf8' });
      const arrayStart = output.search(/(?:^|\n)\s*\[(?:\s*\{|\s*\])/);
      if (arrayStart >= 0) {
        const list = JSON.parse(output.slice(arrayStart));
        if (Array.isArray(list) && list.every(row => typeof row?.name === 'string')) return list;
      }
    } catch {
      // PM2 output can contain credentials, so keep it out of errors.
    }
    throw new Error('Could not read PM2 process list');
  }

  function restartFromEcosystem(names, {
    ecosystemPath = getCoreEcosystemPath(),
    stdio = 'pipe',
    save = false,
    replace = false,
    env = systemSendEnvironment(),
    snapshots,
    overrides = {},
    host = false,
  } = {}) {
    if (!ecosystemPath || !exists(ecosystemPath)) {
      throw new Error(`ecosystem config not found: ${ecosystemPath}`);
    }
    const fallback = ecosystemStartEnvironment(env);
    const records = replace && !snapshots ? readPm2List() : undefined;
    const environments = replace ? names.map(name => {
      const snapshot = snapshots ? snapshots.get(name) : serviceEnvironmentSnapshot(records, name);
      return serviceStartEnvironment(snapshot, { fallback, overrides, host });
    }) : names.map(() => fallback);

    for (const [index, name] of names.entries()) {
      if (replace) {
        deletePm2Process(name, { stdio });
      }
      exec(`${shellTool('pm2')} start "${ecosystemPath}" --only "${name}" --update-env 2>/dev/null`, { stdio, env: environments[index] });
      if (replace) {
        const list = readPm2List();
        if (!list.some(process => process.name === name)) {
          throw new Error(`PM2 did not create ${name} from ${path.basename(ecosystemPath)}`);
        }
      }
    }

    // Persist only after every restart succeeded so callers don't save a
    // partially-updated PM2 process list.
    if (save) {
      savePm2ProcessList({save: () => exec(`${shellTool('pm2')} save 2>/dev/null`, { stdio })});
    }
  }

  function restartManagedProcess(name, {
    ecosystemPath,
    stdio = 'pipe',
    save = false,
    fallbackToPlainRestartOnError = false,
    killTimeoutMs,
    replace = false,
  } = {}) {
    if (killTimeoutMs !== undefined && (!Number.isSafeInteger(killTimeoutMs) || killTimeoutMs <= 0)) {
      throw new TypeError('Invalid PM2 kill timeout');
    }
    if (ecosystemPath && exists(ecosystemPath)) {
      try {
        restartFromEcosystem([name], { ecosystemPath, stdio, save, replace });
        return;
      } catch (err) {
        if (!fallbackToPlainRestartOnError) {
          throw err;
        }
        try { exec(`${shellTool('pm2')} delete "${name}" 2>/dev/null`, { stdio }); } catch {}
        restartFromEcosystem([name], { ecosystemPath, stdio, save });
        return;
      }
    }

    exec(`${shellTool('pm2')} restart "${name}"${killTimeoutMs === undefined ? '' : ` --kill-timeout ${killTimeoutMs}`} 2>/dev/null`, { stdio });

    if (save) {
      savePm2ProcessList({save: () => exec(`${shellTool('pm2')} save 2>/dev/null`, { stdio })});
    }
  }

  return { deletePm2Process, readPm2List, restartFromEcosystem, restartManagedProcess };
}

export const {
  deletePm2Process,
  readPm2List,
  restartFromEcosystem,
  restartManagedProcess,
} = createPm2Helpers();
