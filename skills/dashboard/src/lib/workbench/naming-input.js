import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseC4Content } from '../../../../comm-bridge/scripts/c4-content-schema.js';
import { previewMessageText } from '../../../../comm-bridge/scripts/c4-content-projection.js';
import { visible } from '../chat/visibility.js';
import { validName } from './display-names.js';

const execute = promisify(execFile);
const unwrap = value => value?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

function fromHeader(row, group) {
  if (row.direction !== 'in' || /:topic-/.test(group) || parseC4Content(row.content).kind !== 'text') return null;
  const header = row.content.split('\n', 1)[0];
  const name = /^\[[^\[\]\r\n]{1,24} GROUP:([^\]\r\n]+)\]/i.exec(header)?.[1]
    ?? (/^\[[^\[\]\r\n]{1,24} DM\]/i.test(header) ?
      /(?:^|\n)<current-message>\s*([^\r\n<>]{1,80}) said: /.exec(row.content)?.[1]
      ?? /^\[[^\]]+\]\s+([^\r\n<>]{1,80}) said: /.exec(header)?.[1] : null);
  return unwrap(name);
}

export function createNamingInput({ root, c4Reader, sanitizer, runTopicList = execute }) {
  return async function prepareNames(groups, signal) {
    const topics = new Map();
    async function topicTitle(group) {
      const match = /^telegram:group(-[1-9]\d*):topic-([1-9]\d*)$/.exec(group);
      if (!match) return null;
      const [, chat, topic] = match;
      if (!topics.has(chat)) {
        try {
          const file = path.join(root, '.claude/skills/telegram/scripts/topics.js');
          const { stdout } = await runTopicList(process.execPath, [file, 'list', '--chat', chat],
            { timeout: 5000, maxBuffer: 1024 * 1024, signal, env: { ...process.env, ZYLOS_DIR: root } });
          topics.set(chat, JSON.parse(stdout).topics ?? []);
        } catch { topics.set(chat, []); }
      }
      return topics.get(chat).find(entry => String(entry.topic_id) === topic)?.name;
    }

    function usable(value) {
      const name = validName(value);
      return name && !/^(?:unknown|group|[\p{N}\s+-]+)$/iu.test(name)
        && sanitizer.redactCredentials(name) === name ? name : null;
    }

    const db = c4Reader._open();
    if (!db) throw new Error('Conversation history unavailable');
    const recent = db.prepare(`SELECT c.channel,c.direction,c.content FROM conversations c
      WHERE c.session_group=? AND ${visible} AND c.status='delivered'
      AND COALESCE(c.delivery_action,'')<>'system_notice' ORDER BY c.id DESC LIMIT 12`);
    const prepared = [];
    for (const { sessionGroup } of groups) {
      signal.throwIfAborted();
      const rows = recent.all(sessionGroup);
      const title = usable(await topicTitle(sessionGroup))
        ?? rows.map(row => usable(fromHeader(row, sessionGroup))).find(Boolean);
      const messages = title ? [] : rows.reverse().flatMap(row => {
        const text = sanitizer.safeSummary(previewMessageText(row.content, { channel: row.channel, limit: 2000 }), 2000);
        return text ? [{ role: row.direction === 'in' ? 'user' : 'assistant', text }] : [];
      });
      prepared.push({ sessionGroup, title, messages });
    }
    return prepared;
  };
}
