/**
 * runtime-setup.js — shared runtime install + auth helpers.
 *
 * Used by both `zylos init` and `zylos runtime` to avoid duplicating
 * install/auth logic. All functions are pure utilities with no side-effects
 * beyond writing to well-known credential files.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execSync, execFileSync, spawnSync } from 'node:child_process';
import { parse, stringify } from 'smol-toml';
import { parseZylosDotenv } from './runtime/tmux-env.js';
import { ZYLOS_DIR, CLAUDE_BUILTIN_ENV_KEYS } from './config.js';
import { commandExists } from './shell-utils.js';
import { parseClaudeAuthStatus, parseCodexLoginStatus } from './auth-parsers.js';
import { installCoreCodexHook } from './codex-hooks.js';
import { writePrivateFile } from './private-file.js';

/**
 * Every .env line that sets `key`, as dotenv reads it: `KEY=value` or
 * `KEY: value`, optionally after `export ` and leading spaces, each with its
 * line break.
 */
function envAssignments(key) {
  return new RegExp(`^[^\\S\\r\\n]*(?:export[^\\S\\r\\n]+)?${key}(?:[^\\S\\r\\n]*=|:(?=\\s|$)).*(?:\\r?\\n|$)`, 'gm');
}

/** Set `key` on its first existing line (any form envAssignments matches) and drop any later ones; append if absent. */
function upsertEnvValue(content, key, value, comment = null) {
  const line = `${key}=${value}`;
  let found = false;
  const next = content.replace(envAssignments(key), match => {
    if (found) return '';
    found = true;
    return line + (match.endsWith('\n') ? '\n' : '');
  });
  if (found) return next;
  const prefix = comment ? `\n\n# ${comment}\n` : '\n';
  return content.trimEnd() + `${prefix}${line}\n`;
}

export function isValidBaseUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.host;
  } catch {
    return false;
  }
}

// ── Install ────────────────────────────────────────────────────────────────

/**
 * Install an npm global package.
 * @param {string} pkg - Package name (e.g. "@openai/codex")
 * @returns {boolean}
 */
export function installGlobalPackage(pkg) {
  try {
    execFileSync('npm', ['install', '-g', pkg], { stdio: 'pipe', timeout: 120000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Install the Codex CLI globally via npm.
 * @returns {boolean}
 */
export function installCodex() {
  return installGlobalPackage('@openai/codex');
}

/**
 * Install Claude Code via the official installer script.
 * @returns {boolean}
 */
export function installClaude() {
  try {
    execSync('curl -fsSL https://claude.ai/install.sh | bash', {
      stdio: 'pipe',
      timeout: 300000, // 5 min — downloads ~213MB native binary
    });
    return commandExists('claude');
  } catch {
    return false;
  }
}

// ── Auth checks ────────────────────────────────────────────────────────────

/**
 * Check if Claude Code is authenticated.
 * Reads the explicit `loggedIn` field from `claude auth status --json` rather
 * than trusting the process exit code. Local-only — reads stored credentials,
 * no network call.
 * @returns {boolean}
 */
export function isClaudeAuthenticated() {
  try {
    const result = spawnSync('claude', ['auth', 'status', '--json'], {
      stdio: 'pipe',
      encoding: 'utf8',
      timeout: 10000,
    });
    return parseClaudeAuthStatus(result.stdout);
  } catch {
    return false;
  }
}

/**
 * Check if Codex CLI is authenticated.
 * Checks three paths in order:
 *   1. Process env vars (OPENAI_API_KEY / CODEX_API_KEY) — set in-process by saveCodexApiKey()
 *      during the current init run
 *   2. ~/.codex/auth.json — direct read for auth_mode=apikey (avoids relying on `codex login status`
 *      which may return non-zero for API-key-only auth on some Codex CLI versions)
 *   3. `codex login status` — authoritative CLI check for OAuth/device auth (chatgpt auth_mode)
 * Note: does NOT read ~/zylos/.env — Codex CLI deliberately ignores env vars, so an API key
 * in .env has no meaning for Codex. Keys are stored in ~/.codex/auth.json (see saveCodexApiKey).
 * @returns {boolean}
 */
export function isCodexAuthenticated() {
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) return true;

  // Direct auth.json check — handles auth_mode=apikey without relying on CLI behavior.
  try {
    const authJson = JSON.parse(fs.readFileSync(
      path.join(os.homedir(), '.codex', 'auth.json'), 'utf8'
    ));
    if (authJson?.auth_mode === 'apikey' && (authJson?.OPENAI_API_KEY || authJson?.apiKey)) {
      return true;
    }
  } catch { /* auth.json absent or malformed — fall through */ }

  // Use `codex login status` as the authoritative check for OAuth/device auth.
  // NOTE: `codex login status` exits 0 in BOTH states ("Logged in using ..." and
  // "Not logged in"), so the exit code is meaningless — parse the output text.
  // The status line is written to STDERR (stdout is empty), so combine streams.
  try {
    const result = spawnSync('codex', ['login', 'status'], {
      stdio: 'pipe', encoding: 'utf8', timeout: 10000,
    });
    return parseCodexLoginStatus((result.stdout || '') + (result.stderr || ''));
  } catch {
    return false;
  }
}

// ── Claude credential helpers ──────────────────────────────────────────────

/**
 * Pre-approve an API key / setup token in ~/.claude.json so Claude Code skips
 * the interactive "Detected a custom API key" confirmation prompt.
 * Also marks onboarding as complete.
 * @param {string} keyOrToken
 */
export function approveApiKey(keyOrToken) {
  const claudeJsonPath = path.join(os.homedir(), '.claude.json');
  try {
    let config = {};
    try { config = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')); } catch {}
    if (!config.customApiKeyResponses) config.customApiKeyResponses = { approved: [], rejected: [] };
    if (!config.customApiKeyResponses.approved) config.customApiKeyResponses.approved = [];
    const keySuffix = keyOrToken.slice(-20);
    if (!config.customApiKeyResponses.approved.includes(keySuffix)) {
      config.customApiKeyResponses.approved.push(keySuffix);
    }
    if (!config.hasCompletedOnboarding) {
      config.hasCompletedOnboarding = true;
      try {
        const ver = execSync('claude --version 2>/dev/null', { encoding: 'utf8' }).trim();
        config.lastOnboardingVersion = ver;
      } catch { /* omit if claude binary not yet available */ }
    }
    if (!config.projects) config.projects = {};
    const projectPath = path.resolve(ZYLOS_DIR);
    if (!config.projects[projectPath]) config.projects[projectPath] = {};
    if (!config.projects[projectPath].hasTrustDialogAccepted) {
      config.projects[projectPath].hasTrustDialogAccepted = true;
      config.projects[projectPath].hasCompletedProjectOnboarding = true;
    }
    fs.writeFileSync(claudeJsonPath, JSON.stringify(config, null, 2) + '\n');
  } catch {}
}

/**
 * Pre-approve an Anthropic API key and set it in process.env for this run.
 * The key is persisted only to ~/zylos/.env (saveApiKeyToEnv); zylos does not
 * write Claude credentials into ~/.claude/settings.json.
 * @param {string} apiKey - The API key (sk-ant-api...)
 * @returns {boolean}
 */
export function saveApiKey(apiKey) {
  try {
    approveApiKey(apiKey);
    process.env.ANTHROPIC_API_KEY = apiKey;
    return true;
  } catch {
    return false;
  }
}

/**
 * Write ANTHROPIC_API_KEY to ~/zylos/.env.
 * @param {string} apiKey
 */
export function saveApiKeyToEnv(apiKey) {
  const envPath = path.join(ZYLOS_DIR, '.env');
  try {
    let content = '';
    try { content = fs.readFileSync(envPath, 'utf8'); } catch {}
    content = upsertEnvValue(content, 'ANTHROPIC_API_KEY', apiKey, 'Anthropic API key (set by zylos init)');
    writePrivateFile(envPath, content);
  } catch {}
}

/**
 * Pre-approve a Claude Code setup token and set it in process.env for this run.
 * The token is persisted only to ~/zylos/.env (saveSetupTokenToEnv); zylos
 * does not write Claude credentials into ~/.claude/settings.json.
 * @param {string} token - The setup token (sk-ant-oat...)
 * @returns {boolean}
 */
export function saveSetupToken(token) {
  try {
    approveApiKey(token);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
    return true;
  } catch {
    return false;
  }
}

/**
 * Write CLAUDE_CODE_OAUTH_TOKEN to ~/zylos/.env.
 * Removes any existing ANTHROPIC_API_KEY line to avoid having both.
 * @param {string} token
 */
export function saveSetupTokenToEnv(token) {
  const envPath = path.join(ZYLOS_DIR, '.env');
  try {
    let content = '';
    try { content = fs.readFileSync(envPath, 'utf8'); } catch {}
    content = upsertEnvValue(content, 'CLAUDE_CODE_OAUTH_TOKEN', token, 'Claude Code setup token (set by zylos init)');
    content = content.replace(/^# Anthropic API key \(set by zylos init\)\n/m, '');
    content = content.replace(envAssignments('ANTHROPIC_API_KEY'), '');
    writePrivateFile(envPath, content);
  } catch {}
}

/**
 * Set ANTHROPIC_BASE_URL in process.env for the current process.
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function saveClaudeBaseUrl(baseUrl) {
  try {
    process.env.ANTHROPIC_BASE_URL = baseUrl;
    if (computeRelayTraffic({ baseUrl, credential: claudeCredentialIn(process.env) })) process.env[CLAUDE_RELAY_TRAFFIC_FLAG] = '1';
    else delete process.env[CLAUDE_RELAY_TRAFFIC_FLAG];
    return true;
  } catch {
    return false;
  }
}

/**
 * Write ANTHROPIC_BASE_URL to ~/zylos/.env and process.env.
 * ~/.claude/settings.json is not touched.
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function saveClaudeBaseUrlToEnv(baseUrl) {
  const envPath = path.join(ZYLOS_DIR, '.env');
  try {
    let content = '';
    try { content = fs.readFileSync(envPath, 'utf8'); } catch {}
    content = upsertEnvValue(content, 'ANTHROPIC_BASE_URL', baseUrl, 'Anthropic base URL for Claude Code (set by zylos init)');
    writePrivateFile(envPath, content);
    process.env.ANTHROPIC_BASE_URL = baseUrl;
    return true;
  } catch {
    return false;
  }
}

// ── Relay traffic setting ───────────────────────────────────────────────────
// Claude Code runs with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 behind a relay
// (non-official ANTHROPIC_BASE_URL) or with an Anthropic API credential
// (ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN). It is absent only for a setup
// token or no saved credential (subscription login) on the official API. It is
// computed from the saved credentials alone: credentials saved for Claude always
// win over a subscription login. It is a setting, not a credential.
export const CLAUDE_RELAY_TRAFFIC_FLAG = 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC';
const CLAUDE_RELAY_TRAFFIC_COMMENT = 'Required with a relay ANTHROPIC_BASE_URL or an Anthropic API key (set by zylos)';
const CREDENTIALS_WITHOUT_RELAY_TRAFFIC = new Set(['setupToken', 'none']);

/**
 * The pairing rule.
 * @param {{ baseUrl?: string, credential?: 'apiKey'|'authToken'|'setupToken'|'none' }} state
 * @returns {boolean} true when the setting must be on
 */
export function computeRelayTraffic({ baseUrl, credential = 'none' } = {}) {
  return isClaudeRelayBaseUrl(baseUrl) || !CREDENTIALS_WITHOUT_RELAY_TRAFFIC.has(credential);
}

/** The Claude credential a set of variables selects, in Claude Code's precedence order. */
export function claudeCredentialIn(values) {
  if (values.ANTHROPIC_AUTH_TOKEN) return 'authToken';
  if (values.ANTHROPIC_API_KEY) return 'apiKey';
  if (values.CLAUDE_CODE_OAUTH_TOKEN) return 'setupToken';
  return 'none';
}

/**
 * Saved Claude base URL and credential, from ~/zylos/.env only (parsed as a
 * new session reads it). ~/.claude/settings.json is not consulted.
 */
function savedClaudeState() {
  const values = savedClaudeEnv();
  return { baseUrl: values.ANTHROPIC_BASE_URL, credential: claudeCredentialIn(values) };
}

/** ~/zylos/.env parsed as a new session reads it; empty when unreadable. */
function savedClaudeEnv() {
  try { return parseZylosDotenv(fs.readFileSync(path.join(ZYLOS_DIR, '.env'), 'utf8')); } catch { return {}; }
}

/** True when a Claude base URL points anywhere other than the official API. */
export function isClaudeRelayBaseUrl(baseUrl) {
  if (!baseUrl) return false;
  try { return new URL(baseUrl).hostname !== 'api.anthropic.com'; }
  catch { return true; }
}

/** Turn the relay setting on or off in ~/zylos/.env and process.env. */
function setClaudeRelayTrafficFlag(on) {
  const name = CLAUDE_RELAY_TRAFFIC_FLAG;
  const assignment = envAssignments(name);
  try {
    const envPath = path.join(ZYLOS_DIR, '.env');
    let content = null;
    try { content = fs.readFileSync(envPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const current = content?.match(assignment) ?? [];
    const alreadyOn = current.length === 1 && /^CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\r?\n?$/.test(current[0]);
    if (on ? !alreadyOn : current.length > 0) {
      let next = (content ?? '').replace(assignment, '')
        .split('\n').filter(line => line.trim() !== `# ${CLAUDE_RELAY_TRAFFIC_COMMENT}`).join('\n');
      next = on ? upsertEnvValue(next, name, '1', CLAUDE_RELAY_TRAFFIC_COMMENT) : next.replace(/\n+$/, '\n');
      writePrivateFile(envPath, next);
    }
    if (on) process.env[name] = '1';
    else delete process.env[name];
    return true;
  } catch {
    return false;
  }
}

/**
 * Recompute the setting from the saved Claude state alone. Call once after
 * every save of a Claude credential or base URL, and after a login.
 * @returns {boolean}
 */
export function syncClaudeRelayTraffic() {
  return setClaudeRelayTrafficFlag(computeRelayTraffic(savedClaudeState()));
}

/** The command that switches Claude back to the official API. */
export const DIRECT_CLAUDE_BASE_URL_COMMAND = 'zylos runtime claude --save-base-url https://api.anthropic.com';

/**
 * After a subscription or setup-token login that gave no new base URL: a
 * notice when a saved relay base URL stays in use (it is never removed).
 * @returns {string|null}
 */
export function relayLoginNotice() {
  const { baseUrl } = savedClaudeState();
  if (!isClaudeRelayBaseUrl(baseUrl)) return null;
  return `Still using the relay ${baseUrl}: the login token will pass through it. To connect directly to Anthropic, run: ${DIRECT_CLAUDE_BASE_URL_COMMAND}`;
}

/**
 * A warning naming the built-in keys whose ~/.claude/settings.json `env` value
 * would override the Claude values zylos gives Claude Code (set there with a
 * different value, or set there while zylos does not set it). Claude Code
 * applies that file's `env` over the environment zylos passes, so the zylos
 * setting would silently not apply. Called after zylos saves Claude auth or
 * relay settings (compared with ~/zylos/.env, the default), and when a Claude
 * auth check fails (compared with the values that check used).
 * settings.json is only read, never written. Values are never included.
 * Missing, env-less or unparseable settings.json: no warning.
 * @param {Record<string, string|undefined>} [values] - the Claude values to compare with
 * @returns {string|null}
 */
export function claudeSettingsOverrideNotice(values = savedClaudeEnv()) {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  let env;
  try { env = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))?.env; } catch { return null; }
  if (!env || typeof env !== 'object' || Array.isArray(env)) return null;
  const keys = CLAUDE_BUILTIN_ENV_KEYS.filter(key => Object.hasOwn(env, key) && String(env[key] ?? '') !== (values[key] ?? ''));
  if (keys.length === 0) return null;
  return `${settingsPath} sets ${keys.join(', ')} in its env block. Claude Code uses those values instead of the ones zylos gives it, so the zylos setting will not take effect until you remove ${keys.length === 1 ? 'that key' : 'those keys'} from ${settingsPath} by hand.`;
}

// ── Codex credential helpers ───────────────────────────────────────────────

const CODEX_PROJECT_HEADER = [
  '# Zylos project-level Codex config.',
  '# Zylos applies overwrite, backfill, key-level, and exact-replacement settings; other settings are preserved.',
].join('\n');

const CODEX_GLOBAL_HEADER = [
  '# Codex global config.',
  '# Zylos manages its project trust entry and optional base URL; other settings are preserved.',
].join('\n');

const CODEX_NOTICE = {
  hide_full_access_warning: true,
  hide_world_writable_warning: true,
  hide_rate_limit_model_nudge: true,
  hide_gpt5_1_migration_prompt: true,
  'hide_gpt-5.1-codex-max_migration_prompt': true,
};

const CODEX_MODEL_MIGRATIONS = {
  'gpt-5.3-codex': 'gpt-5.4',
};

function parseCodexToml(content) {
  if (!content.trim()) return {};
  try {
    return parse(content);
  } catch {
    return {};
  }
}

function tomlWithHeader(header, obj) {
  return `${header}\n\n${stringify(obj)}`;
}

function isTomlSectionValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

// This comment records only keys inserted by Zylos, never user values/secrets.
// Keeping it in the same file makes config + ownership one write. If another
// TOML writer strips it, the values become user-owned and are not auto-removed.
const PERMISSION_MARKER = '# zylos-managed-permission-defaults: ';
const PERMISSION_DEFAULTS = { approval_policy: 'never', sandbox_mode: 'danger-full-access' };

function applyCodexPermissionDefaults(obj, content, bypass) {
  const marker = content.split('\n').find(line => line.startsWith(PERMISSION_MARKER));
  const previous = new Set(marker?.slice(PERMISSION_MARKER.length).split(',') ?? []);
  const owned = [];
  for (const [key, value] of Object.entries(PERMISSION_DEFAULTS)) {
    const stillOwned = previous.has(key) && obj[key] === value;
    // Explicit named or workspace configuration takes over sandbox ownership.
    const sandboxConfigured = obj.default_permissions !== undefined || obj.sandbox_workspace_write !== undefined;
    const enabled = bypass && !(key === 'sandbox_mode' && sandboxConfigured);
    if (!enabled) {
      if (stillOwned) delete obj[key];
    } else if (obj[key] === undefined || stillOwned) {
      obj[key] = value;
      owned.push(key);
    }
  }
  return owned.length ? PERMISSION_MARKER + owned.join(',') : '';
}

export function resolveCodexBypassPermissions(projectDir, opts = {}) {
  if (opts.bypassPermissions != null) return opts.bypassPermissions;
  if (process.env.CODEX_BYPASS_PERMISSIONS !== undefined) {
    return process.env.CODEX_BYPASS_PERMISSIONS !== 'false';
  }
  try {
    const env = fs.readFileSync(path.join(projectDir, '.env'), 'utf8');
    const match = env.match(/^\s*CODEX_BYPASS_PERMISSIONS\s*=\s*(.+)$/m);
    if (match) return match[1].trim().replace(/^(['"])(.*)\1$/, '$2') !== 'false';
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  return true;
}

function writeCodexProjectConfigAtomically(configPath, content) {
  // Preserve a user-managed symlink instead of replacing the link itself.
  let target = configPath;
  let mode = 0o600;
  let existing;
  try { existing = fs.lstatSync(configPath); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (existing) {
    if (existing.isSymbolicLink()) target = fs.realpathSync(configPath);
    mode = fs.statSync(target).mode & 0o777;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp.${randomUUID()}`;
  let fd;
  let created = false;
  try {
    fd = fs.openSync(temporary, 'wx', mode);
    created = true;
    fs.fchmodSync(fd, mode); // Preserve existing mode even under a stricter umask.
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, target);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* best effort */ }
    if (created) try { fs.unlinkSync(temporary); } catch { /* renamed or already absent */ }
  }
}

export function writeCodexProjectConfig(projectDir, opts = {}) {
  const configPath = path.join(path.resolve(projectDir), '.codex', 'config.toml');
  let existing = '';
  try { existing = fs.readFileSync(configPath, 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const bypassPermissions = resolveCodexBypassPermissions(projectDir, opts);
  const content = renderCodexProjectConfig(existing, { bypassPermissions });
  if (bypassPermissions) {
    const config = parse(content);
    if (config.approval_policy !== 'never'
      || (config.default_permissions !== undefined
        ? config.default_permissions !== ':danger-full-access'
        : config.sandbox_mode !== 'danger-full-access')) {
      console.warn('Warning: explicit Codex project permissions are preserved; unattended resume may be restricted or require approval.');
    }
  }
  if (content !== existing) {
    writeCodexProjectConfigAtomically(configPath, content);
  }
}

/**
 * Render project-level .codex/config.toml with headless configuration.
 *
 * Contains settings required for zylos unattended operation: interactive prompt
 * suppression, feature flags, and model migration acknowledgements. These are
 * project requirements, not user preferences.
 *
 * Written to <projectDir>/.codex/config.toml (Codex project-level config).
 *
 * @param {string} existingContent - Existing project config.toml contents (optional)
 * @param {{ bypassPermissions?: boolean }} opts - Whether to backfill unattended permissions
 * @returns {string}
 */
export function renderCodexProjectConfig(existingContent = '', opts = {}) {
  // Do not turn malformed user configuration into unattended full access.
  const obj = existingContent.trim() ? parse(existingContent) : {};
  const permissionHeader = applyCodexPermissionDefaults(obj, existingContent, opts.bypassPermissions ?? true);

  // Always overwrite: these values are required for unattended Zylos runtime behavior.
  obj.check_for_update_on_startup = false;
  obj.model_availability_nux = 'gpt-5.4';

  // Backfill: default only when the user has not configured a value.
  if (obj.model === undefined) obj.model = 'gpt-6.1-sol';
  if (obj.model_reasoning_effort === undefined) obj.model_reasoning_effort = 'medium';

  obj.features = isTomlSectionValue(obj.features) ? obj.features : {};
  obj.features.multi_agent = true;
  obj.features.fast_mode = false;
  obj.features.hooks = true;

  const existingNotice = isTomlSectionValue(obj.notice) ? obj.notice : {};
  const notice = { ...CODEX_NOTICE };
  for (const [key, value] of Object.entries(existingNotice)) {
    if (key !== 'model_migrations' && isTomlSectionValue(value)) {
      notice[key] = value;
    }
  }
  notice.model_migrations = { ...CODEX_MODEL_MIGRATIONS };
  obj.notice = notice;

  return tomlWithHeader([CODEX_PROJECT_HEADER, permissionHeader].filter(Boolean).join('\n'), obj);
}

/**
 * Render global ~/.codex/config.toml with user/environment-level settings.
 *
 * Contains only trust declarations and optional base URL override.
 * Existing [projects.*] trust entries are preserved; the zylos project trust
 * entry is always regenerated.
 *
 * @param {string} projectDir - The zylos working directory to pre-trust
 * @param {string} existingContent - Existing global config.toml contents (optional)
 * @param {{ openaiBaseUrl?: string }} opts - Optional Codex config overrides
 * @returns {string}
 */
export function renderCodexGlobalConfig(projectDir, existingContent = '', opts = {}) {
  const absProject = path.resolve(projectDir);
  const openaiBaseUrl = opts.openaiBaseUrl || process.env.OPENAI_BASE_URL || '';
  const obj = parseCodexToml(existingContent);
  if (openaiBaseUrl) {
    obj.openai_base_url = openaiBaseUrl;
  }
  obj.features = isTomlSectionValue(obj.features) ? obj.features : {};
  obj.features.hooks = true;
  obj.projects = isTomlSectionValue(obj.projects) ? obj.projects : {};
  obj.projects[absProject] = { trust_level: 'trusted' };
  return tomlWithHeader(CODEX_GLOBAL_HEADER, obj);
}

/**
 * Write Codex configuration to both project-level and global locations.
 *
 * - Project config (<projectDir>/.codex/config.toml): headless settings,
 *   features, notice suppression — required for zylos unattended operation.
 * - Global config (~/.codex/config.toml): trust declarations, optional
 *   base URL override.
 *
 * Called by both `zylos init` (Codex runtime) and `zylos runtime codex` so the
 * config is always present when switching to Codex.
 *
 * @param {string} projectDir - The zylos working directory to pre-trust
 * @returns {boolean} true on success
 */
export function writeCodexConfig(projectDir, opts = {}) {
  try {
    writeCodexProjectConfig(projectDir, opts);

    // Write global config
    const globalCodexDir = path.join(os.homedir(), '.codex');
    const globalConfigPath = path.join(globalCodexDir, 'config.toml');
    let existing = '';
    try {
      existing = fs.readFileSync(globalConfigPath, 'utf8');
    } catch { /* new file — nothing to preserve */ }
    fs.mkdirSync(globalCodexDir, { recursive: true });
    fs.writeFileSync(
      globalConfigPath,
      renderCodexGlobalConfig(projectDir, existing, opts),
      'utf8'
    );

    installCoreCodexHook({ zylosDir: projectDir });

    return true;
  } catch {
    return false;
  }
}

/**
 * Persist an OpenAI API key to ~/.codex/auth.json (Codex's native credential store).
 * Also sets OPENAI_API_KEY in process.env for the current init process so that
 * isCodexAuthenticated() can detect it immediately without re-reading disk.
 *
 * We do NOT write to ~/zylos/.env — Codex CLI deliberately does not read OPENAI_API_KEY
 * from environment variables, so a key in .env has no effect on Codex. The canonical
 * credential store is auth.json.
 *
 * @param {string} apiKey - The OpenAI API key (sk-...)
 * @returns {boolean}
 */
export function saveCodexApiKey(apiKey) {
  try {
    const codexDir = path.join(os.homedir(), '.codex');
    const authPath = path.join(codexDir, 'auth.json');
    fs.mkdirSync(codexDir, { recursive: true });
    let authContent = {};
    try { authContent = JSON.parse(fs.readFileSync(authPath, 'utf8')); } catch { }
    authContent.auth_mode = 'apikey';
    authContent.OPENAI_API_KEY = apiKey;
    fs.writeFileSync(authPath, JSON.stringify(authContent, null, 2) + '\n', { mode: 0o600 });
    process.env.OPENAI_API_KEY = apiKey;
    return true;
  } catch {
    return false;
  }
}

/**
 * Write OPENAI_API_KEY to ~/zylos/.env for runtime processes that still read it there.
 * @param {string} apiKey - The OpenAI API key (sk-...)
 * @returns {boolean}
 */
export function saveCodexApiKeyToEnv(apiKey) {
  const envPath = path.join(ZYLOS_DIR, '.env');
  try {
    let content = '';
    try { content = fs.readFileSync(envPath, 'utf8'); } catch {}
    content = upsertEnvValue(content, 'OPENAI_API_KEY', apiKey, 'OpenAI API key for Codex (set by zylos init)');
    writePrivateFile(envPath, content);
    process.env.OPENAI_API_KEY = apiKey;
    return true;
  } catch {
    return false;
  }
}

/**
 * Set OPENAI_BASE_URL in process.env for the current process.
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function saveCodexBaseUrl(baseUrl) {
  try {
    process.env.OPENAI_BASE_URL = baseUrl;
    return true;
  } catch {
    return false;
  }
}

/**
 * Write OPENAI_BASE_URL to ~/zylos/.env.
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function saveCodexBaseUrlToEnv(baseUrl) {
  const envPath = path.join(ZYLOS_DIR, '.env');
  try {
    let content = '';
    try { content = fs.readFileSync(envPath, 'utf8'); } catch {}
    content = upsertEnvValue(content, 'OPENAI_BASE_URL', baseUrl, 'OpenAI base URL for Codex (set by zylos init)');
    writePrivateFile(envPath, content);
    process.env.OPENAI_BASE_URL = baseUrl;
    return true;
  } catch {
    return false;
  }
}
