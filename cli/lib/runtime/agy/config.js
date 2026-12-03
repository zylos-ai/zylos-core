import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePrivateFile } from '../../private-file.js';
import { launchEnvironment } from '../session-command.js';

export const env = Object.freeze({
  fromDotenv: Object.freeze([]),
  fromDotenvOrProcess: Object.freeze(['GEMINI_API_KEY', 'HTTPS_PROXY']),
  fixed: Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
});

export function agyEnvironment(root, processEnv) {
  return launchEnvironment(root, processEnv, { runtimeEnv: env });
}

export function providerSettings(settings, env) {
  const { modelProvider, ...rest } = settings;
  return env.GEMINI_API_KEY ? { ...settings, modelProvider: 'gemini' } : rest;
}

export function agyConfigurationPaths(home = os.homedir()) {
  const gemini = path.join(home, '.gemini');
  return {
    settings: path.join(gemini, 'antigravity-cli/settings.json'),
    hooks: path.join(gemini, 'config/hooks.json'),
    mcp: path.join(gemini, 'config/mcp_config.json'),
    onboarding: path.join(gemini, 'antigravity-cli/cache/onboarding.json'),
  };
}

export function agyCredentialPaths(home) {
  return [
    path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token'),
    path.join(home, '.config/antigravity/credential-user-scope'),
  ];
}

export function readAgyConfig(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw Object.assign(new Error(`Cannot merge Antigravity configuration: ${file}`, { cause: error }), { code: 'AGY_CONFIG_UNREADABLE' });
  }
}

export function clearAgyProvider(home) {
  const { settings: file } = agyConfigurationPaths(home);
  const current = readAgyConfig(file);
  if (Object.hasOwn(current, 'modelProvider')) {
    writePrivateFile(file, JSON.stringify(providerSettings(current, {}), null, 2) + '\n');
  }
}
