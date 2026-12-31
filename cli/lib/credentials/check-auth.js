import { BUILTIN_CREDENTIAL } from '../runtime-credential.js';
import { loadCredential } from './store.js';

/** Check the engine login or the saved credential selected for this operation. */
export async function checkCredentialAuth(implementation, runtime, credential, { root } = {}) {
  if (credential === BUILTIN_CREDENTIAL) return implementation.auth.checkAuth();
  const adapter = implementation.credentials;
  let loaded;
  try { loaded = loadCredential(runtime, credential, { root, adapter }); }
  catch (error) {
    const replacing = ['replace in progress', 'changed', 'lock unavailable'].includes(error.reason);
    return { status: replacing ? 'uncertain' : 'failure', reason: 'credential_unavailable' };
  }
  try {
    const result = await adapter.verify(loaded);
    return { status: result.ok ? 'success' : result.uncertain ? 'uncertain' : 'failure',
      reason: result.ok ? 'credential_verified' : 'credential_verification_failed' };
  } catch { return { status: 'uncertain', reason: 'credential_verification_failed' }; }
}
