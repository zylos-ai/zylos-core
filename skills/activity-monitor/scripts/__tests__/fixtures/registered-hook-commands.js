import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const toolPayload = {
  session_id: 'session-1', tool_name: 'Read', tool_use_id: 'tool-1',
  tool_input: { file_path: '/fixture.txt', extra: 'discard' },
};
export const statusPayload = { session_id: 'session-1', context_window: { used_percentage: 32 } };
export const toolEvents = {
  PreToolUse: 'pre_tool', PostToolUse: 'post_tool', PostToolUseFailure: 'post_tool_failure',
};
export const healthEvents = {
  SessionStart: 'session_start', UserPromptSubmit: 'prompt_submit', Stop: 'stop', StopFailure: 'stop_failure',
};

export function healthPayload(event) {
  return {
    hook_event_name: event, session_id: 'session-1', prompt_id: 'prompt-1',
    ...(event === 'StopFailure' ? { error: 'rate_limit', error_details: "You've hit your weekly limit" } : {}),
  };
}

export async function registeredCommands(checkout, root, home, runtime = 'claude') {
  const loadHooks = id => import(pathToFileURL(path.join(checkout, 'cli/lib/runtime', id, 'hooks.js')));
  const select = (groups, target) => {
    const command = groups?.flatMap(group => group.hooks).find(hook => hook.command.includes(target))?.command;
    if (!command) throw new Error(`Missing registered command for ${target}`);
    return command;
  };
  const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  if (runtime === 'agy') {
    const { syncAgyConfig, agyConfigurationPaths } = await loadHooks(runtime);
    syncAgyConfig({ zylosDir: root, home, apiKey: '' });
    const files = agyConfigurationPaths(home);
    return {
      activity: { PreToolUse: select(readJson(files.hooks).zylos.PreToolUse, 'agy-hooks.js') },
      statusLine: readJson(files.settings).statusLine.command,
    };
  }
  if (runtime === 'codex') {
    const { installCoreCodexHook, codexHooksPath } = await loadHooks(runtime);
    installCoreCodexHook({ zylosDir: root });
    return { activity: { PreToolUse: select(readJson(codexHooksPath(root)).hooks.PreToolUse, 'hook-activity.js') } };
  }
  const { desiredClaudeHooks } = await loadHooks(runtime);
  const hooks = desiredClaudeHooks({ zylosDir: root, stopFailureSupported: true });
  return {
    activity: Object.fromEntries([...Object.keys(toolEvents), 'SessionStart']
      .map(event => [event, select(hooks[event], 'hook-activity.js')])),
    health: Object.fromEntries(Object.keys(healthEvents)
      .map(event => [event, select(hooks[event], 'hook-health.js')])),
    statusLine: readJson(path.join(checkout, 'templates/.claude/settings.json')).statusLine.command,
  };
}
