import { credentials } from './credentials.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CLAUDE_BUILTIN_ENV_KEYS, ZYLOS_DIR } from '../../config.js';
import { claudeProbeEnvironment } from './auth.js';
import { context } from './context.js';
import { repairProjectSettings } from './hooks.js';
import { writePrivateFile } from '../../private-file.js';

export const env = Object.freeze({
  fromDotenv: Object.freeze([
    ...CLAUDE_BUILTIN_ENV_KEYS,
    'CLAUDE_CODE_PROMPT_CACHE_TTL',
    'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
  ]),
  fromDotenvOrProcess: Object.freeze([]),
  fixed: Object.freeze({
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_PROMPT_CACHE_TTL: '1h',
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m',
    CLAUDE_CODE_HARBOR_KITE: '0',
  }),
});
export const helpProbe = 'override';
export const promptPlacement = 'separator';
export const efforts = Object.freeze(['low', 'medium', 'high', 'max']);
export const overrideHelpFlags = Object.freeze(['--model', '--effort']);

export function buildArgs(config, { bypassPermissions = true }) {
  const args = ['--disallowedTools=AskUserQuestion,EnterPlanMode,ExitPlanMode,Artifact,ReportFindings,Workflow'];
  if (bypassPermissions) args.push('--dangerously-skip-permissions');
  if (config.mode === 'override') {
    args.push('--model', config.model);
    if (config.effort !== null) args.push('--effort', config.effort);
  }
  return args;
}

const execFileAsync = promisify(execFile);

// Credentials from .env are always passed to Claude, also when a subscription
// login exists (the subscription is used only when .env has none). Claude Code
// asks interactively, default No, before using an environment API key it has
// not seen, so these are pre-approved whenever the session carries them.
const PRE_APPROVED_KEYS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

// Missing or malformed configuration starts empty; filesystem errors remain
// best-effort failures handled independently for each confirmation file.
function readConfirmationConfig(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
    throw error;
  }
}

async function ensureOnboardingComplete(projectDir, env, preApprove = []) {
  const home = env.HOME || os.homedir();
  const claudeJsonPath = path.join(home, '.claude.json');
  try {
    const config = readConfirmationConfig(claudeJsonPath);
    let changed = false;
    const fill = (object, key, value) => {
      if (object[key] !== true) { object[key] = value; changed = true; }
    };
    if (config.hasCompletedOnboarding !== true) {
      fill(config, 'hasCompletedOnboarding', true);
      let version = '2.1.59';
      try {
        version = (await execFileAsync(env.CLAUDE_BIN || 'claude', ['--version'],
          { env, encoding: 'utf8', timeout: 5000 })).stdout.trim();
      } catch { /* Retain the baseline fallback when version discovery fails. */ }
      config.lastOnboardingVersion = version;
    }
    if (!config.effortCalloutDismissed) fill(config, 'effortCalloutDismissed', true);
    if (preApprove.length) {
      const responses = config.customApiKeyResponses;
      if (!responses || typeof responses !== 'object' || Array.isArray(responses)) config.customApiKeyResponses = { approved: [], rejected: [] };
      if (!Array.isArray(config.customApiKeyResponses.approved)) config.customApiKeyResponses.approved = [];
      for (const value of preApprove) {
        const suffix = value.slice(-20);
        if (!config.customApiKeyResponses.approved.includes(suffix)) { config.customApiKeyResponses.approved.push(suffix); changed = true; }
      }
    }
    if (!config.projects || typeof config.projects !== 'object' || Array.isArray(config.projects)) config.projects = {};
    let project = path.resolve(projectDir);
    try { project = await fs.promises.realpath(project); } catch { /* Keep confirmation repair best-effort if realpath is unavailable. */ }
    if (!config.projects[project] || typeof config.projects[project] !== 'object' || Array.isArray(config.projects[project])) config.projects[project] = {};
    if (config.projects[project].hasTrustDialogAccepted !== true) {
      fill(config.projects[project], 'hasTrustDialogAccepted', true);
      fill(config.projects[project], 'hasCompletedProjectOnboarding', true);
    }
    if (changed) writePrivateFile(claudeJsonPath, JSON.stringify(config, null, 2) + '\n');
  } catch { /* First-confirmation repair must not prevent launch. */ }

  const settingsPath = path.join(home, '.claude', 'settings.json');
  try {
    const settings = readConfirmationConfig(settingsPath);
    if (settings.skipDangerousModePermissionPrompt !== true) {
      settings.skipDangerousModePermissionPrompt = true;
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      writePrivateFile(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    }
  } catch { /* Other confirmation files are repaired independently. */ }
}

export async function prepare(options = {}) {
  const root = options.root || ZYLOS_DIR, env = options.env || process.env;
  const settingsPath = path.join(root, '.claude/settings.json');
  if (readProjectSettings(settingsPath) === null) await repairProjectSettings(root, settingsPath);
  let sessionEnv = {};
  if (options.credential && !options.credential.builtin) {
    sessionEnv = credentials.launch(options.credential).env;
  } else {
    try { sessionEnv = claudeProbeEnvironment(root, env); } catch { /* launch reports an unreadable .env */ }
  }
  await ensureOnboardingComplete(root, env, PRE_APPROVED_KEYS.map(key => sessionEnv[key]).filter(Boolean));
}

export function checkAutonomous({ home = os.homedir() } = {}) {
  const hint = 'Set skipDangerousModePermissionPrompt in ~/.claude/settings.json';
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    return { accepted: Boolean(settings.skipDangerousModePermissionPrompt), hint };
  } catch {
    return { accepted: false, hint };
  }
}

/**
 * Pre-accept Claude Code terms and bypass permissions prompt.
 * Writes acceptance state to config files so Claude starts without manual confirmation.
 */
export function preAccept() {
  const homedir = os.homedir();
  let changed = false;

  // $HOME may not exist yet (fresh containers, provisioning into a new home).
  fs.mkdirSync(homedir, { recursive: true });

  // 1. Set hasCompletedOnboarding in ~/.claude.json
  const claudeJsonPath = path.join(homedir, '.claude.json');
  let claudeJson = {};
  try {
    claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  } catch {}
  if (!claudeJson.hasCompletedOnboarding) {
    claudeJson.hasCompletedOnboarding = true;
    writePrivateFile(claudeJsonPath, JSON.stringify(claudeJson, null, 2) + '\n');
    changed = true;
  }

  // 2. Set skipDangerousModePermissionPrompt in ~/.claude/settings.json
  const claudeDir = path.join(homedir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, 'settings.json');
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch {}
  if (!settings.skipDangerousModePermissionPrompt) {
    settings.skipDangerousModePermissionPrompt = true;
    writePrivateFile(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    changed = true;
  }

  return changed;
}

// A missing file can start empty. A damaged file must be renamed first.
function readProjectSettings(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    const settings = JSON.parse(text);
    return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : null;
  } catch {
    // JSON.parse diagnostics can quote settings content, including credentials.
    return null;
  }
}

export const modelConfig = Object.freeze({
  read(zylosDir) {
    const model = context.readDefaultModel({ zylosDir });
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(zylosDir, '.claude/settings.json'), 'utf8'));
      return { model, effort: settings.effortLevel || null };
    } catch {
      return { model, effort: null };
    }
  },

  async write(zylosDir, field, value) {
    const file = path.join(zylosDir, '.claude/settings.json');
    const key = field === 'model' ? 'model' : 'effortLevel';
    let settings = readProjectSettings(file);
    const repaired = settings === null;
    if (repaired) {
      await repairProjectSettings(zylosDir, file);
      settings = readProjectSettings(file);
      if (settings === null) throw new Error(`${file}: could not read rebuilt Claude settings`);
    }

    const previous = settings[key];
    if (!repaired && previous === value) return { changed: false, previous, file, key };
    settings[key] = value;
    // Claude settings may carry credentials in env.
    writePrivateFile(file, JSON.stringify(settings, null, 2) + '\n');
    return { changed: true, previous, file, key };
  },
});
