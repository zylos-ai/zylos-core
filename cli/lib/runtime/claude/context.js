import { hookCapabilities } from './hook-capabilities.js';
import { modelEntry } from '../../model-catalog.js';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSample } from '../../session-usage-reader.js';
import { UNSUPPORTED } from '../contract.js';

export function modelWindowUsage(value) {
  const { context_window_size: window, total_input_tokens: tokens } = value?.context_window ?? {};
  const contextWindow = Number.isFinite(window) && window > 0 ? window : null;
  const usedTokens = Number.isFinite(tokens) && tokens >= 0 ? tokens : null;
  return {
    contextWindow,
    usedTokens,
    usedPercent: contextWindow !== null && usedTokens !== null ? usedTokens * 100 / contextWindow : null,
  };
}

function compactionTriggerTokens(value) {
  const { contextWindow, usedTokens } = modelWindowUsage(value);
  const percent = value?.context_window?.used_percentage;
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(value?.version ?? value?.cliVersion ?? '');
  if (version) {
    const [, major, minor, patch] = version.map(Number);
    if (major < 2 || major === 2 && (minor < 1 || minor === 1 && patch < 336)) return null;
  }
  if (contextWindow === null || !(usedTokens > 0) ||
      !Number.isFinite(percent) || percent <= 0 || percent > 100) return null;
  // Claude Code reserves about 33K tokens before the auto-compact window's end.
  // The reported percentage can be rounded, so bound the estimate by the model window.
  return Math.max(0, Math.min(contextWindow, usedTokens * 100 / percent) - 33_000);
}

export const context = Object.freeze({
  readUsageSample: ({ dir, fileCache }) => readJsonSample(path.join(dir, 'statusline.json'), 'usage', fileCache),
  usageSampleExpires: true,
  usageFacts(value) {
    return {
      model: value?.model?.id,
      ...modelWindowUsage(value),
      effort: value?.effort?.level ?? value?.reasoningEffort ?? value?.reasoning_effort,
      version: value?.version ?? value?.cliVersion,
    };
  },
  // statusline context_window_size is the session's actual window; it can be smaller than the catalog
  // (older Claude Code versions and some accounts report 200K for these models).
  exactUsageWindow: true,
  compactionTriggerTokens,
  contextWindowFor: model => {
    const id = String(model ?? '').trim().toLowerCase();
    // Threshold selection already handles the explicit window suffix.
    return id.includes('[1m]') ? null : modelEntry('claude', id)?.contextWindow ?? null;
  },
  readModelWindows: UNSUPPORTED,
  thresholdKeys: Object.freeze({
    key: (model, large) => large && !model.toLowerCase().includes('[1m]') ? `${model}[1m]` : model,
    alias(key, large) {
      const family = key.replace(/\[1m\]/ig, '').match(/^(?:claude-)?(fable|opus|sonnet|haiku)(?:-|$)/)?.[1];
      return family ? `${family}${large ? '[1m]' : ''}` : null;
    },
    isAlias: model => typeof model === 'string' && /^(fable|opus|sonnet|haiku)(\[1m\])?$/.test(model.trim()),
  }),
  readDefaultModel({ zylosDir }) {
    try {
      const { model } = JSON.parse(fs.readFileSync(path.join(zylosDir, '.claude/settings.json'), 'utf8'));
      return typeof model === 'string' ? model.trim() || null : null;
    } catch { return null; }
  },
  statusLine: hookCapabilities.context.statusLine,
});
