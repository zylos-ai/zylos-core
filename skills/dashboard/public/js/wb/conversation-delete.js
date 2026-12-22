import { permissionErrorKey } from './write-errors.js';
import { countLabel } from '../count-label.js';
/** UI state only. The server resolves target ownership and Core owns the deletion. */
export function deletionPath(item) {
  if (item?.id?.startsWith('d:')) return `/api/conversations/drafts/${encodeURIComponent(item.id.slice(2))}`;
  const group = item?.sessionGroup ?? item?.session_group;
  return typeof group === 'string' && group && group !== 'origin'
    ? `/api/groups/${encodeURIComponent(group)}` : null;
}

export function createConversationDeletion({ request, confirm, t = key => key,
  identity = () => 'local', available = () => false, onChange = () => {}, onDeleted = () => {} } = {}) {
  const operations = new Map();
  let generation = 0;
  const currentIdentity = () => typeof identity === 'function' ? identity() : identity;
  const key = item => JSON.stringify([currentIdentity(), item.id]);
  const status = item => operations.get(key(item)) ?? null;
  async function remove(item) {
    const path = deletionPath(item);
    if (!path || !available(item) || status(item)?.busy) return;
    const owner = currentIdentity(), epoch = generation, id = key(item), previous = operations.get(id);
    const valid = () => generation === epoch && currentIdentity() === owner && available(item);
    const update = value => { operations.set(id, value); if (valid()) onChange(); };
    update({ ...previous, busy: true, state: 'preview' });
    try {
      let operationId = previous?.operationId;
      let cutoffId = previous?.cutoffId;
      // Chosen once in the confirmation; every request of this operation repeats it.
      let interrupt = previous?.operationId ? previous.interrupt === true : false;
      if (!operationId) {
        const preview = await request(`${path}/${item.id?.startsWith('d:') ? 'deletion' : 'deletion-preview'}`);
        if (!valid()) return;
        if (preview.ok === false) throw { payload: preview };
        if (typeof preview.operationId !== 'string' || !preview.operationId ||
          !Number.isSafeInteger(preview.cutoffId) || preview.cutoffId < 0) throw { code: 'invalid_deletion_preview' };
        const draft = preview.draft === true;
        const message = draft ? t('chat.delete.draftConfirm') :
          t('chat.delete.confirm', { messages: preview.messages ?? 0, attachments: preview.attachments ?? 0,
            messagesLabel: countLabel(t, 'chat.delete.messages', preview.messages ?? 0),
            attachmentsLabel: countLabel(t, 'chat.delete.attachments', preview.attachments ?? 0) });
        const answer = await confirm(message, { ok: t('chat.delete.button'), danger: true,
          ...(draft ? {} : { checkbox: { label: t('chat.delete.interrupt') } }) });
        if (!answer || !valid()) {
          update({ busy: false }); return;
        }
        interrupt = !draft && answer?.checked === true;
        operationId = preview.operationId;
        ({ cutoffId } = preview);
      }
      if (typeof operationId !== 'string' || !operationId) throw { code: 'invalid_deletion_preview' };
      update({ operationId, cutoffId, interrupt, busy: true, state: 'deleting' });
      const result = await request(path, { method: 'DELETE',
        body: { confirmed: true, operationId, cutoffId, ...(interrupt ? { interrupt: true } : {}) } });
      if (!valid()) return;
      if (result.pending === true) {
        update({ busy: false, state: 'pending', operationId: result.operationId ?? operationId, cutoffId, interrupt });
      } else if (result.ok === false) throw { payload: result };
      else {
        operations.delete(id);
        await onDeleted(item.id, result);
        if (valid()) onChange();
      }
    } catch (error) {
      if (!valid()) return;
      const payload = error.payload;
      const operationId = operations.get(id)?.operationId ?? previous?.operationId;
      const code = payload?.error?.code ?? payload?.error ?? error.code;
      if (!operationId) {
        update({ busy: false, state: 'preview_error', errorKey: code === 'group_delete_path_unavailable'
          ? 'chat.delete.previewPathUnavailable' : permissionErrorKey(code)
            ?? ([401, 403].includes(error.status) ? 'chat.delete.previewDenied' : 'chat.delete.previewError') });
        return;
      }
      if (['DELETION_PREVIEW_STALE', 'DRAFT_BECAME_ACTIVE', 'DELETION_OWNERSHIP_MISMATCH'].includes(code)) {
        update({ busy: false, state: 'stale' });
        return;
      }
      update({ busy: false, state: payload?.pending ? 'pending' : 'error',
        cutoffId: operations.get(id)?.cutoffId ?? previous?.cutoffId,
        interrupt: operations.get(id)?.interrupt ?? previous?.interrupt,
        operationId: payload?.operationId ?? operations.get(id)?.operationId ?? previous?.operationId });
    } finally {
      const record = operations.get(id);
      if (record?.busy) operations.set(id, { ...record, busy: false,
        state: record.operationId ? 'error' : 'preview_error',
        ...(!record.operationId ? { errorKey: 'chat.delete.previewError' } : {}) });
    }
  }
  return { remove, status, invalidate() { generation++; } };
}
