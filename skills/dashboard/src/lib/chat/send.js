import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { UNSUPPORTED } from '../runtime/contract.js';
import { getDashboardRuntime } from '../runtime/index.js';
import { dashboardConversationIdSql } from '../../../../comm-bridge/scripts/dashboard-endpoint.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDataError as localDataError, parseSessionGroup, validateGroupName, validNamespace } from '../../../../comm-bridge/scripts/c4-session-group.js';
import { MAX_CONTENT_BYTES } from '../../../../comm-bridge/scripts/c4-content-schema.js';
import { deliveryState } from './history.js';
import { buildAnnotatedContent } from '../../../../comm-bridge/scripts/attachment-annotations.js';
import { ORIGIN, ORIGIN_CONVERSATION_ID, conversationGroup, isOriginRecord } from './origin.js';

const fail = (code, statusCode = 400) => Object.assign(new Error(code), { code, statusCode });
const canonicalId = row => `g:${Buffer.from(conversationGroup(row.namespace, row.localId)).toString('hex').toUpperCase()}`;
const isOrigin = row => isOriginRecord(row?.namespace, row?.localId);
const messageId = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const unknown = outcome => ['sending', 'unknown'].includes(outcome?.kind);

const launchFailure = (code, statusCode, reason, launchConfig) =>
  Object.assign(fail(code, statusCode), { reason, launchConfig, stored: false, preserveInput: true });

async function normalizeLaunchConfig(value) {
  const invalid = reason => launchFailure('launch_config_invalid', 400, reason);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['runtime', 'model', 'effort', 'credential'].includes(key)) ||
      typeof value.runtime !== 'string' || !value.runtime.trim() ||
      (Object.hasOwn(value, 'credential') && (typeof value.credential !== 'string' || !value.credential.trim()))) throw invalid('INVALID_ARGS');
  const { runtime, effort } = value;
  // Whether the credential exists and belongs to this engine is Core's decision when the session is prepared.
  const credential = Object.hasOwn(value, 'credential') ? { credential: value.credential } : {};
  let { model } = value;
  if (!Object.hasOwn(value, 'model') && !Object.hasOwn(value, 'effort')) return { runtime, ...credential };
  if (!Object.hasOwn(value, 'model') || typeof effort !== 'string' || !effort.trim()) throw invalid('MODEL_PAIR_REQUIRED');
  if (model && typeof model === 'object' && !Array.isArray(model)) {
    const adapter = await getDashboardRuntime(runtime).catch(error => { throw invalid(error.code ?? 'MODEL_CONFIG_INVALID'); });
    const editor = adapter.modelCatalog?.sessionModel;
    if (!editor || editor === UNSUPPORTED) throw invalid('MODEL_CONFIG_INVALID');
    try { model = editor.encode(model); }
    catch { throw invalid('MODEL_CONFIG_INVALID'); }
  }
  if (typeof model !== 'string' || !model.trim()) throw invalid('MODEL_PAIR_REQUIRED');
  return { runtime, model, effort, ...credential };
}

/** Shared receive facts; notification hints never establish delivery to an agent. */
export function classifyReceiveResult(result, failure, isDataError = localDataError) {
  const error = typeof failure?.code === 'string' ? failure.code : 'chat_send_unknown';
  const committed = !failure && result?.ok === true && messageId(result.id) ||
    failure && Array.isArray(failure.persisted) && (failure.persisted.includes('D1') || (messageId(failure.id) && failure.persisted.includes(failure.id)));
  if (committed) return { kind: 'committed', id: messageId(failure ? failure.id : result.id),
    ...(failure ? { error } : { action: result.action }) };
  if (failure && isDataError(failure) && Array.isArray(failure.persisted) && failure.persisted.length === 0) {
    return { kind: 'not_stored', id: null, error, ...(failure.reason && { reason: failure.reason }) };
  }
  return { kind: 'unknown', id: null, error };
}

/** One process-local sender; persistence records uncertainty, never a retry lease. */
export class ChatSender {
  constructor({ conversations, c4Reader, loadCore, zylosDir, attachments = null }) {
    this.conversations = conversations;
    this.c4Reader = c4Reader;
    this.zylosDir = zylosDir;
    this.attachments = attachments;
    this.inflight = new Map();
    this.loadCore = loadCore ?? (async () => {
      const scripts = path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts');
      const config = await import(pathToFileURL(path.join(scripts, 'c4-config.js')).href);
      if (path.resolve(config.DB_PATH) !== path.resolve(zylosDir, 'comm-bridge', 'c4.db')) {
        throw fail('chat_core_path_mismatch', 503);
      }
      const [{ receive }, db, contract] = await Promise.all([
        import(pathToFileURL(path.join(scripts, 'c4-receive.js')).href),
        import(pathToFileURL(path.join(scripts, 'c4-db.js')).href),
        import(pathToFileURL(path.join(scripts, 'c4-session-group.js')).href),
      ]);
      return { receive, getChannelNamespace: db.getChannelNamespace,
        ensureChannelNamespace: db.ensureChannelNamespace, isDataError: contract.isDataError };
    });
  }

  _db() {
    const db = this.c4Reader._open();
    if (!db) throw fail('chat_core_unavailable', 502);
    return db;
  }

  _binding(row) {
    // The fixed address belongs to Dashboard without a channel namespace binding.
    if (isOrigin(row)) return;
    const binding = this._db().prepare(`SELECT component_name FROM channel_namespaces WHERE namespace=?`).get(row.namespace);
    if (binding?.component_name !== 'dashboard') throw fail('chat_conversation_forbidden', 403);
  }

  _record(id, { reconcile = false } = {}) {
    if (typeof id !== 'string') throw fail('invalid_chat_conversation');
    if (id === ORIGIN_CONVERSATION_ID) {
      const row = this.conversations.get(ORIGIN);
      if (!isOrigin(row) || row.channel !== 'dashboard' || row.state !== 'active') throw fail('chat_conversation_forbidden', 403);
      return row;
    }
    let localId, namespace = null;
    if (id.startsWith('d:')) localId = id.slice(2);
    else if (/^g:(?:[0-9A-F]{2})+$/.test(id)) {
      const group = Buffer.from(id.slice(2), 'hex').toString('utf8');
      if (`g:${Buffer.from(group).toString('hex').toUpperCase()}` !== id) throw fail('invalid_chat_conversation');
      const parsed = parseSessionGroup(group);
      if (!parsed?.groupName) throw fail('invalid_chat_conversation');
      ({ namespace, groupName: localId } = parsed);
    } else throw fail('invalid_chat_conversation');
    try { validateGroupName(localId); } catch { throw fail('invalid_chat_conversation'); }
    // Only the fixed ID above addresses the Origin conversation.
    if (localId === ORIGIN) throw fail('invalid_chat_conversation');
    let row;
    try { row = this.conversations.get(localId); }
    catch (error) {
      if (error.code !== 'chat_conversation_not_found' || !namespace) throw error;
      row = this.conversations.existingGroup(`${namespace}:${localId}`, this.c4Reader);
    }
    if (row.channel !== 'dashboard' || row.localId !== localId || (namespace &&
        (row.namespace !== namespace || (row.state !== 'active' && !(reconcile && unknown(row.lastOutcome)))))) {
      throw fail('chat_conversation_forbidden', 403);
    }
    if (row.namespace !== null) {
      if (!validNamespace(row.namespace)) throw fail('chat_conversation_forbidden', 403);
    }
    return row;
  }

  _registerForWrite(row) {
    try { return this.conversations.get(row.localId); }
    catch (error) {
      if (error.code !== 'chat_conversation_not_found' || row.state !== 'active') throw error;
      return this.conversations.registerExistingGroup(`${row.namespace}:${row.localId}`, this.c4Reader);
    }
  }

  async resolve(id) {
    const row = this._record(id);
    if (row.namespace) this._binding(row);
    return row;
  }

  async prepareAttachmentConversation(row, { authorize } = {}) {
    const core = await this.loadCore();
    const denied = await authorize?.(row);
    if (denied) throw fail(denied.error || 'chat_conversation_forbidden', denied.status || 403);
    if (isOrigin(row)) return this.conversations.get(ORIGIN);
    const binding = await core.ensureChannelNamespace('dashboard');
    if (binding?.componentName !== 'dashboard' || !validNamespace(binding.namespace)
        || (row.namespace && row.namespace !== binding.namespace)) throw fail('chat_conversation_forbidden', 403);
    if (row.state === 'active') return this._registerForWrite(row);
    return row;
  }

  _head(row) {
    this._binding(row);
    return this._db().prepare('SELECT head_id FROM group_heads WHERE session_group=?').get(conversationGroup(row.namespace, row.localId)) ?? null;
  }

  _status(row, id) {
    try {
      this._binding(row);
      // A row belongs to the conversation it comes from (its endpoint), whichever
      // group recorded it: in single mode delivery records it under `origin`.
      const result = this._db().prepare(`SELECT direction,status,delivery_action FROM conversations
        WHERE id=? AND direction='in' AND channel='dashboard' AND endpoint_id=?`)
        .get(id, row.localId);
      return result ? deliveryState(result) : 'pending_reconciliation';
    } catch { return 'pending_reconciliation'; }
  }

  _receipt(row, { initial = false, headMissing = false, headFailed = false } = {}) {
    const lastOutcome = row.lastOutcome;
    // Activation proves the initial insert committed, even when its receipt
    // was lost. That evidence belongs to the send, not the ID used to open it.
    const first = row.state === 'active' && (initial ||
      (lastOutcome?.initial === true && unknown(lastOutcome)));
    const outcome = first
      ? lastOutcome?.firstLaunchReceipt ?? (lastOutcome?.initial === false ? null : lastOutcome)
      : lastOutcome;
    const id = messageId(first ? row.firstMessageId : row.lastMessageId);
    const uncertain = unknown(outcome) && !first;
    const stored = first || outcome?.kind === 'committed' ? true : uncertain ? null : false;
    const state = stored ? (id ? this._status(row, id) : 'pending_reconciliation')
      : uncertain ? 'pending_reconciliation' : null;
    return { conversationId: row.state === 'active' ? canonicalId(row) : `d:${row.localId}`,
      localId: row.localId, channel: row.channel, namespace: row.namespace,
      draft: row.state !== 'active', stored, messageId: id,
      deliveryState: state,
      needsReconciliation: headFailed || (!headMissing && (uncertain || state === 'pending_reconciliation')),
      retryAllowed: !first && !headFailed && stored !== true && !(outcome?.kind === 'sending' && this.inflight.has(row.localId)),
      preserveInput: !first && (uncertain || outcome?.kind === 'not_stored'),
      ...(outcome?.action ? { action: outcome.action } : {}),
      ...(outcome?.error ? { error: outcome.error } : {}),
      ...(outcome?.reason ? { reason: outcome.reason } : {}),
      ...(outcome?.launchConfig ? { launchConfig: outcome.launchConfig } : {}) };
  }

  _reconcileConfigured(row, initial) {
    const { attemptId, lowerBound } = row.lastOutcome;
    try {
      this._binding(row);
      const rows = this._db().prepare(`SELECT id FROM conversations
        WHERE direction='in' AND channel='dashboard'
          AND endpoint_id=? AND id>? ORDER BY id LIMIT 2`)
        .all(row.localId, lowerBound);
      if (rows.length === 1) {
        row = this.conversations.settleFirstSend(row.localId, attemptId, {
          id: rows[0].id, outcome: { kind: 'committed' },
        });
        return this._receipt(row, { initial });
      }
      if (rows.length === 0) {
        row = this.conversations.settleFirstSend(row.localId, attemptId, {
          content: row.firstContent, outcome: { kind: 'not_stored' },
        });
        return this._receipt(row, { initial, headMissing: true });
      }
    } catch (error) {
      if (error.code === 'chat_conversation_forbidden') throw error;
    }
    return this._receipt(row, { initial, headFailed: true });
  }

  _checkFrozen(row, content, launchConfig) {
    if (row.state === 'active' || !unknown(row.lastOutcome) || !row.lastOutcome.initial ||
        !row.lastOutcome.attemptId) return;
    const frozen = row.lastOutcome.launchConfig ?? null;
    if (row.firstContent !== content || !isDeepStrictEqual(frozen, launchConfig)) {
      throw launchFailure('launch_config_mismatch', 409, undefined, frozen);
    }
  }

  _reconcile(row, initial) {
    if (row.state !== 'active' && row.namespace && unknown(row.lastOutcome)) {
      if (this.inflight.has(row.localId)) return this._receipt(row, { initial });
      if (row.lastOutcome.launchConfig) return this._reconcileConfigured(row, initial);
      try {
        if (this._head(row)) {
          // Keep the uncertain outcome so a canonical retry can return the original receipt.
          row = this.conversations.markCommitted(row.localId);
          return this._receipt(row, { initial });
        }
        const { attemptId } = row.lastOutcome;
        row = attemptId
          ? this.conversations.settleFirstSend(row.localId, attemptId, {
            content: row.pendingContent, outcome: { kind: 'not_stored' },
          })
          : this.conversations.markDraft(row.localId);
        return this._receipt(row, { initial, headMissing: true });
      } catch (error) {
        if (error.code === 'chat_conversation_forbidden') throw error;
        return this._receipt(row, { initial, headFailed: true });
      }
    }
    return this._receipt(row, { initial });
  }

  async reconcile(id) {
    const row = this._record(id, { reconcile: true });
    if (row.namespace) {
      try { this._binding(row); }
      catch (error) {
        if (error.code === 'chat_conversation_forbidden') throw error;
        return this._receipt(row, { initial: id.startsWith('d:'), headFailed: true });
      }
    }
    return this._reconcile(row, id.startsWith('d:'));
  }

  _initialReceipt(row, content, launchConfig) {
    if (row.firstContent !== content || !isDeepStrictEqual(row.lastOutcome?.firstLaunchReceipt?.launchConfig ?? null, launchConfig)) {
      throw Object.assign(fail('chat_conversation_started', 409), {
        conversationId: canonicalId(row), preserveInput: true,
      });
    }
    return this._receipt(row, { initial: true });
  }

  async send(id, { content = '', retry = false, attachments = [], quote, launchConfig: requestedLaunch } = {}, { authorize, principal } = {}) {
    if (typeof content !== 'string' || typeof retry !== 'boolean' || !Array.isArray(attachments)
        || (attachments.length && !this.attachments)) {
      throw fail('invalid_chat_content');
    }
    const hasLaunch = requestedLaunch !== undefined;
    if (hasLaunch && (typeof id !== 'string' || !id.startsWith('d:'))) throw launchFailure('launch_config_not_draft', 400);
    let row = await this.resolve(id);
    const check = async record => {
      const denied = await authorize?.(record);
      if (denied) throw fail(denied.error || 'chat_conversation_forbidden', denied.status || 403);
    };
    if (hasLaunch) await check(row);
    const launchConfig = hasLaunch ? await normalizeLaunchConfig(requestedLaunch) : null;
    if (quote !== undefined) {
      const denied = await authorize?.(row);
      if (denied) throw fail(denied.error || 'chat_conversation_forbidden', denied.status || 403);
      if (!messageId(quote) || !row.namespace) throw fail('invalid_chat_quote');
      const target = this._db().prepare(`SELECT id FROM conversations
        WHERE id=? AND session_group=? AND direction IN ('in','out')
        AND (channel='internal' OR (channel='dashboard' AND ${dashboardConversationIdSql('endpoint_id')}=?))`)
        .get(quote, conversationGroup(row.namespace, row.localId), row.localId);
      if (!target) throw fail('invalid_chat_quote');
    }
    try { this.conversations.get(row.localId); }
    catch (error) {
      if (error.code !== 'chat_conversation_not_found' || row.state !== 'active') throw error;
      await this.loadCore();
      const denied = await authorize?.(row);
      if (denied) throw fail(denied.error || 'chat_conversation_forbidden', denied.status || 403);
      row = this._registerForWrite(row);
    }
    const records = this.attachments?.prepareSend(row, attachments, principal) ?? [];
    if (!content.trim() && !records.length) throw fail('invalid_chat_content');
    if (quote !== undefined) content = `[quote c4_id=${quote}]\n${content}`;
    if (records.length) content = buildAnnotatedContent(content, records);
    if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) throw fail('invalid_chat_content');
    const initial = id.startsWith('d:');
    row = this.conversations.get(row.localId);
    if (initial && row.state === 'active') return this._initialReceipt(row, content, launchConfig);
    if (this.inflight.has(row.localId)) {
      this._checkFrozen(row, content, launchConfig);
      return { ...this._receipt(row, { initial }), retryAllowed: false, preserveInput: true };
    }
    if (unknown(row.lastOutcome)) {
      const receipt = this._reconcile(row, initial);
      row = this.conversations.get(row.localId);
      if (initial && row.state === 'active') return this._initialReceipt(row, content, launchConfig);
      this._checkFrozen(row, content, launchConfig);
      if (row.state === 'active' && row.lastOutcome?.initial === true) {
        if (content === row.firstContent) return this._receipt(row, { initial: true });
      } else if (!retry || (row.state !== 'active' && receipt.needsReconciliation)) return receipt;
    }
    this.inflight.set(row.localId, true);
    try {
      if (row.lastOutcome?.kind === 'committed' && row.pendingContent === content &&
          (row.lastOutcome.error || row.lastOutcome.action === 'suppressed')) return this._receipt(row, { initial });
      const core = await this.loadCore();
      await check(row);
      const origin = isOrigin(row);
      if (!origin) {
        const binding = await core.ensureChannelNamespace('dashboard');
        if (binding?.componentName !== 'dashboard' || !validNamespace(binding.namespace)) throw fail('chat_conversation_forbidden', 403);
        if (row.namespace && row.namespace !== binding.namespace) throw fail('chat_conversation_forbidden', 403);
        await check({ ...row, namespace: binding.namespace, sessionGroup: `${binding.namespace}:${row.localId}` });
        row = this.conversations.bind(row.localId, binding.namespace);
        this._binding(row);
      }
      // Persist before entering Core. A restart must recover uncertainty instead
      // of treating an interrupted call as a fresh first send.
      const attemptId = initial ? randomUUID() : undefined;
      const lowerBound = initial ? this._db().prepare('SELECT COALESCE(MAX(id),0) AS id FROM conversations').get().id : undefined;
      row = this.conversations.beginSend(row.localId, { content, initial, attemptId, launchConfig, lowerBound });
      if (initial && row.lastOutcome?.attemptId !== attemptId) {
        if (row.state === 'active') return this._initialReceipt(row, content, launchConfig);
        this._checkFrozen(row, content, launchConfig);
        return this._receipt(row, { initial });
      }
      let result, failure;
      try {
        // The fixed address is never sent with a session group; Core refuses one.
        const args = ['--channel', 'dashboard', '--endpoint', row.localId,
          ...(origin ? [] : ['--session-group', row.localId]), '--content', content];
        result = launchConfig ? await core.receive(args, undefined, { launchConfig }) : await core.receive(args);
      } catch (error) { failure = error; }
      const { id: savedId, ...outcome } = classifyReceiveResult(result, failure, core.isDataError ?? localDataError);
      if (savedId && records.length) {
        try {
          const saved = this._db().prepare('SELECT * FROM conversations WHERE id=?').get(savedId);
          if (saved) this.attachments.linkRow(saved);
        } catch { /* Historical reads and bounded collection repair late links. */ }
      }
      if (initial) {
        row = this.conversations.settleFirstSend(row.localId, attemptId, {
          content: outcome.kind === 'committed' && !failure && outcome.action !== 'suppressed' ? null : content,
          id: savedId, outcome,
        });
        if (launchConfig && outcome.kind === 'not_stored') {
          return { ...this._receipt(row, { initial }), launchConfig };
        }
        if (outcome.kind === 'unknown') {
          this.inflight.delete(row.localId);
          return this._reconcile(row, initial);
        }
        return this._receipt(row, { initial });
      }
      if (outcome.kind === 'committed') {
        this.conversations.markCommitted(row.localId, { id: savedId });
        row = this.conversations.saveOutcome(row.localId, { content: failure || outcome.action === 'suppressed' ? content : null,
          id: savedId, outcome: { ...outcome, initial } });
        return this._receipt(row, { initial });
      }
      if (outcome.kind === 'not_stored') {
        this.conversations.markDraft(row.localId);
        row = this.conversations.saveOutcome(row.localId, { content, outcome: { ...outcome, initial } });
        return this._receipt(row, { initial });
      }
      row = this.conversations.saveOutcome(row.localId, { content, outcome: { ...outcome, initial } });
      return this._reconcile(row, initial);
    } finally { this.inflight.delete(row.localId); }
  }
}
