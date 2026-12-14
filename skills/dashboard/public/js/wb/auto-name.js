import { permissionErrorKey } from './write-errors.js';
import { element } from './plain-text.js';
import { responseError } from './group-config.js';

export async function sendNamePrompt({ request, signal }) {
  const path = '/api/groups/naming-prompt';
  const batch = await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (!batch?.ok || !batch.batchId) return batch;
  const query = path + '?' + new URLSearchParams({ batchId: batch.batchId });
  for (;;) {
    signal?.throwIfAborted();
    const result = await request(query);
    if (result.status !== 'running') return result;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

export function namePromptResult(value, error, t = key => key) {
  if (value?.status === 'completed' || value?.status === 'failed') {
    const results = value.results;
    const named = results.filter(row => row.status === 'named').length;
    const failed = results.filter(row => row.status === 'failed').length;
    const skipped = results.length - named - failed;
    const ok = value.status === 'completed';
    return { ok, text: t(ok ? 'wb.name.completed' : 'wb.name.batchFailed', { named, failed, skipped }) };
  }
  const body = error ? error.body : value;
  const detail = body ? responseError(body) : error?.message ?? '';
  const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
  const permission = permissionErrorKey(code);
  if (permission) return { ok: false, text: t(permission), detail };
  if (error?.status >= 400 && error.status < 500) return { ok: false, text: t('wb.name.rejected'), detail };
  return { ok: false, text: t('wb.name.failed'), detail };
}

export function renderNameResult(root, state, { document = root.ownerDocument, t = key => key, onClose = () => {} } = {}) {
  root.replaceChildren();
  root.append(element(document, 'h3', t('wb.name.auto')));
  const message = element(document, 'p', state === 'sending' ? t('wb.name.sending') : state.text,
    state === 'sending' ? 'wb-name-status' : state.ok ? 'wb-name-status wb-name-sent' : 'wb-name-status wb-name-failed');
  message.setAttribute('role', state !== 'sending' && !state.ok ? 'alert' : 'status');
  root.append(message);
  if (state === 'sending') return { message, close: null };
  // The raw answer stays out of the sentence: folded, and shown only while technical detail is on.
  let detail = null;
  if (!state.ok && state.detail) {
    detail = element(document, 'details', undefined, 'wb-tech wb-name-detail');
    detail.append(element(document, 'summary', t('wb.detail')), element(document, 'pre', state.detail));
    root.append(detail);
  }
  const close = element(document, 'button', t('wb.close'), 'wb-btn'); close.type = 'button';
  close.addEventListener('click', onClose);
  const actions = element(document, 'div', undefined, 'wb-modal-acts'); actions.append(close);
  root.append(actions);
  close.focus?.();
  return { message, close, detail };
}
