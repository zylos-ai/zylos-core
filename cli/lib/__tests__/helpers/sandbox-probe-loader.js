let supported;

export function initialize(data) {
  supported = data.supported;
}

export function load(url, context, nextLoad) {
  // Some CLI fixtures run a copy of Core from a temporary package root.
  if (url.startsWith('file:') && url.endsWith('/cli/lib/sandbox/probe.js')) {
    return {
      format: 'module',
      source: 'export { namespaceArgs, systemMountArgs } from ' + JSON.stringify(url + '?real') + ';\n' +
        'export const probeSandboxSupport = () => (' +
        JSON.stringify(supported ? { ok: true } : { ok: false, code: 'BWRAP_NOT_FOUND' }) + ');',
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}
