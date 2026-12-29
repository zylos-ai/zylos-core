export const BUILTIN_CREDENTIAL = 'builtin';
export const RUNTIME = /^[a-z][a-z0-9-]{0,31}$/;
const CREDENTIAL = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function credentialOf(launchConfig) {
  if (launchConfig == null || !Object.hasOwn(launchConfig, 'credential')) return BUILTIN_CREDENTIAL;
  const { credential } = launchConfig;
  if (typeof credential !== 'string' || !CREDENTIAL.test(credential)) {
    throw Object.assign(new TypeError('Invalid credential'), { code: 'CREDENTIAL_INVALID' });
  }
  return credential;
}

export function healthTarget(runtime, credential = BUILTIN_CREDENTIAL) {
  if (typeof runtime !== 'string' || !RUNTIME.test(runtime)) throw new TypeError('Invalid runtime');
  return Object.freeze({ runtime, credential: credentialOf({ credential }) });
}

export function healthKey({ runtime, credential }) {
  return credential === BUILTIN_CREDENTIAL ? runtime : runtime + '.' + credential;
}

export const healthFileName = target => healthKey(target) + '.json';
export const sameTarget = (a, b) => a.runtime === b.runtime && a.credential === b.credential;
export const sceneTarget = scene => healthTarget(scene.runtime, scene.credential ?? credentialOf(scene.launchConfig));
