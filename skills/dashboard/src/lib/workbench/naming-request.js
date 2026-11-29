import path from 'node:path';
import { createOriginControl } from './origin-control.js';

export const ORIGINAL_GROUP_NAME_PATH = '~/zylos/.claude/skills/dashboard/scripts/group-name.js';
export const NAME_PROMPT = `Name the unnamed conversation groups in Dashboard.

1. Run node ~/zylos/.claude/skills/dashboard/scripts/group-name.js list --unnamed --active 3d to list unnamed groups active in the last three days.
2. Identify the conversation type from the group key and use the applicable naming rule:
   - For a forum topic, use its title. You may prefix it with a short group name. Look up the title in the channel component's topic records. Telegram topic keys look like telegram:group<chat-id>:topic-<topic-id>. Follow the Telegram skill to run topics.js list --chat <chat-id>, then find the name field of the entry matching the topic ID. If there is no non-empty title, use the recent conversation as described below.
   - For an ordinary group chat, use the group name. For a direct chat, use the other person's name. Check the message header (for example, "[TG GROUP:Product Weekly]" or "howard said") or use the channel's tools.
   - When the applicable title or name is unavailable, read recent conversation from that group and choose a meaningful short name that reflects its main subject. Skip the group only if it has no conversation content.
   - Never use a bare number, an ID, or a name such as "Group Name · Topic Number".
   - Use the language of the topic title or the conversation in that group. Copy the topic title as written, without translating it.
3. Use group-name.js set <group-key> "name" to set a short name that makes the topic, group, or direct chat easy to recognize.
4. Keep existing group names.
5. When finished, list the names you assigned and the groups you skipped because they had no conversation content.`;

/** Preserve the supplied prompt verbatim apart from its known CLI path. */
export function namePromptText(scriptPath, template, originalPath) {
  if (typeof template !== 'string' || typeof originalPath !== 'string' || !originalPath || !template.includes(originalPath)) {
    throw new Error('name_prompt_path_missing');
  }
  return template.replace(originalPath, () => scriptPath);
}

/**
 * Hand the naming prompt to Origin as one control. A configured session mode addresses the `origin` group;
 * instances without the session_mode key keep the legacy empty target. A queued control is the whole result: nothing waits for, or reports, the
 * naming itself. Failures answer with an error code and a fixed sentence; the child's own message and stderr go to
 * `log` (the service log) only.
 */
export function createNamingRequest({ zylosDir, readMode, execute, env, log }) {
  const sendToOrigin = createOriginControl({ zylosDir, readMode, execute, env, log });
  return async function sendNamingPrompt() {
    const content = namePromptText(path.join(zylosDir, '.claude', 'skills', 'dashboard', 'scripts', 'group-name.js'),
      NAME_PROMPT, ORIGINAL_GROUP_NAME_PATH);
    return sendToOrigin(content, { rejected: 'C4 did not queue the naming prompt', logLabel: 'Automatic naming' });
  };
}
