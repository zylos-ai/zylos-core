import test from 'node:test';
import assert from 'node:assert/strict';
import Database from '../../../../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../../store.js';
import { Sanitizer } from '../../sanitizer.js';
import { createDisplayNames } from '../display-names.js';
import { createNamingInput } from '../naming-input.js';

function history(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE conversations(id INTEGER PRIMARY KEY,session_group TEXT,channel TEXT,direction TEXT,content TEXT,status TEXT,delivery_action TEXT)');
  const insert = db.prepare("INSERT INTO conversations(session_group,channel,direction,content,status,delivery_action) VALUES (?,'telegram',?,?,'delivered',?)");
  return { db, insert };
}

test('naming input resolves topic, group and direct-message metadata before using recent text', async t => {
  const { db, insert } = history(t);
  insert.run('telegram:group-123:topic-9', 'in', '[TG GROUP:Parent] Ada said: Topic chat', null);
  insert.run('telegram:group-123', 'in', '[TG GROUP:Design &amp; Code] Ada said: Group chat', null);
  insert.run('telegram:dm-42', 'in', '[TG DM]\n<current-message>\nAda said: Direct chat\n</current-message>', null);
  insert.run('telegram:group-456:topic-10', 'in', '[TG GROUP:Parent] Ada said: Review the layout', null);
  insert.run('telegram:group-456:topic-10', 'out', 'The layout looks good.', null);
  insert.run('telegram:empty', 'out', 'Service notice', 'system_notice');
  const queries = [];
  const groups = ['telegram:group-123:topic-9', 'telegram:group-123', 'telegram:dm-42',
    'telegram:group-456:topic-10', 'telegram:empty'].map(sessionGroup => ({ sessionGroup }));
  const root = process.env.ZYLOS_DIR;
  const prepare = createNamingInput({ root, c4Reader: { _open: () => db }, sanitizer: new Sanitizer(root),
    runTopicList: async (_node, args) => {
      queries.push(args.slice(1));
      return { stdout: JSON.stringify({ topics: [{ topic_id: 9, name: 'Topic title' }] }) };
    },
  });
  const results = await prepare(groups, new AbortController().signal);
  assert.deepEqual(queries, [['list', '--chat', '-123'], ['list', '--chat', '-456']]);
  assert.deepEqual(results.slice(0, 3).map(item => [item.title, item.messages]), [
    ['Topic title', []], ['Design & Code', []], ['Ada', []],
  ]);
  assert.equal(results[3].title, undefined);
  assert.deepEqual(results[3].messages, [
    { role: 'user', text: 'Review the layout' }, { role: 'assistant', text: 'The layout looks good.' },
  ]);
  assert.deepEqual(results[4].messages, []);
});

test('credential-like topic, group and direct-message names fall back to recent text', async t => {
  const { db, insert } = history(t);
  const fixtureName = 'Bearer example';
  const topic = 'telegram:group-123:topic-9';
  const group = 'telegram:group-456';
  const dm = 'telegram:dm-42';
  insert.run(topic, 'in', '[TG GROUP:Parent] Ada said: Topic chat', null);
  insert.run(group, 'in', `[TG GROUP:${fixtureName}] Ada said: Group chat`, null);
  insert.run(dm, 'in', `[TG DM]\n<current-message>\n${fixtureName} said: Direct chat\n</current-message>`, null);
  const root = process.env.ZYLOS_DIR;
  const prepare = createNamingInput({ root, c4Reader: { _open: () => db }, sanitizer: new Sanitizer(root),
    runTopicList: async () => ({ stdout: JSON.stringify({ topics: [{ topic_id: 9, name: fixtureName }] }) }),
  });
  const results = await prepare([topic, group, dm].map(sessionGroup => ({ sessionGroup })), new AbortController().signal);
  assert.deepEqual(results.map(item => item.title), [undefined, undefined, undefined]);
  assert.deepEqual(results.map(item => item.messages.map(message => message.text)),
    [['Topic chat'], ['Group chat'], ['Direct chat']]);
});

test('automatic naming preserves an existing agent name in the real store', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const names = createDisplayNames({ store });
  const group = 'telegram:fixture';
  assert.equal(names.setNameIfEmpty(group, 'First title').written, true);
  assert.equal(names.setNameIfEmpty(group, 'Second title').written, false);
  assert.equal(names.getName(group).displayName, 'First title');
});
