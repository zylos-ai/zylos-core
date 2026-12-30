import fs from 'node:fs';
import path from 'node:path';
import { credentialUnavailable } from './store.js';

function contextMatches(accountContext, cwd) {
  if (!accountContext || typeof accountContext.dir !== 'string' ||
      !path.isAbsolute(accountContext.dir) || !accountContext.env) return false;
  try {
    const relative = path.relative(fs.realpathSync(cwd), fs.realpathSync(accountContext.dir));
    return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

export async function checkAccount(adapter, credential, { accountContext, cwd, root, signal } = {}) {
  const readAccount = adapter.credentials?.accountIdentity;
  if (!credential || credential.builtin || credential.kind !== 'login' || typeof readAccount !== 'function') return;
  const unverified = () => credentialUnavailable('account_unverified');
  if (!credential.meta.account || (cwd !== undefined && !contextMatches(accountContext, cwd))) throw unverified();
  let result;
  try { result = await readAccount(credential, { accountContext, root, signal }); }
  catch { throw unverified(); }
  if (!result?.ok) throw unverified();
  if (result.account !== credential.meta.account) throw credentialUnavailable('account_mismatch');
}
