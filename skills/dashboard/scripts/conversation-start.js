#!/usr/bin/env node
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readConfiguredSessionMode } from '../../comm-bridge/scripts/c4-outbound-session.js';
import { shellQuote } from '../../comm-bridge/scripts/c4-query-format.js';
import { C4Reader } from '../src/lib/c4-reader.js';
import { ChatConversations, isChatLocalIdUsed } from '../src/lib/chat/conversations.js';
import { createDisplayNames, validName } from '../src/lib/workbench/display-names.js';
import { openGroupNameStore } from './group-name.js';

const sendScript = fileURLToPath(new URL('../../comm-bridge/scripts/c4-send.js', import.meta.url));
const nameScript = fileURLToPath(new URL('./group-name.js', import.meta.url));

async function main(args) {
  let store, reader, queuedGroup;
  try {
    if (args.length !== 1) throw new Error('Usage: conversation-start.js <name> (brief on stdin)');
    const name = validName(args[0]);
    if (name === null) throw new Error('Name must contain 1 to 40 characters without control characters.');

    const { mode } = await readConfiguredSessionMode();
    if (mode === 'single') throw new Error('Starting a Dashboard conversation requires multi-session mode.');
    if (!process.env.ZYLOS_SESSION_GROUP) throw new Error('Run this command from an active Agent session.');
    if (process.stdin.isTTY) throw new Error('Provide the conversation brief on stdin.');
    const brief = fs.readFileSync(0, 'utf8');
    if (!brief.trim()) throw new Error('The conversation brief is empty.');

    const opened = openGroupNameStore(process.env);
    const { zylosDir } = opened;
    store = opened.store;
    reader = new C4Reader(zylosDir);
    const conversations = new ChatConversations({ store, isUsed: id => isChatLocalIdUsed(reader, id) });
    const id = conversations.claimLocalId(localId => {
      const owner = reader._open()?.prepare('SELECT component_name FROM channel_namespaces WHERE namespace=?')
        .get('dashboard')?.component_name;
      if (owner && owner !== 'dashboard') throw new Error('The dashboard namespace belongs to another channel.');
      const group = `dashboard:${localId}`;
      execFileSync(process.execPath, [sendScript, 'internal', group],
        { input: brief, stdio: ['pipe', 'ignore', 'inherit'] });
      queuedGroup = group;
      process.stdout.write(localId + '\n');
    });
    createDisplayNames({ store, zylosDir }).setName(`dashboard:${id}`, name, 'agent');
    return 0;
  } catch (error) {
    if (queuedGroup) {
      const recoveryName = args[0] === '--json' ? ' --json' : args[0];
      const command = `node ${shellQuote(nameScript)} set ${shellQuote(queuedGroup)} ${shellQuote(recoveryName)}`;
      console.error(`Brief queued. To set the name, run ${command}`);
    } else {
      console.error(`Could not start a Dashboard conversation. ${error.message}`);
    }
    return 1;
  } finally {
    reader?.close();
    store?.close();
  }
}

process.exitCode = await main(process.argv.slice(2));
