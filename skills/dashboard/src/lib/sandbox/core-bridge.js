import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GATEWAY_SERVICE } from './gateway.js';

// Core's sandbox modules (cli/lib/sandbox/) and PM2, as the sandbox routes use them. A Core without the sandbox
// modules answers { code: 'sandbox_core_unavailable' } instead of failing at startup.

const unavailable = () => Object.assign(new Error('This Core has no component sandbox'), { code: 'sandbox_core_unavailable' });

// The probe runs bwrap synchronously for up to 5 seconds, so it runs in a child process, not in the server.
const PROBE_SCRIPT = `
const { pathToFileURL } = await import('node:url');
const { probeSandboxSupport } = await import(pathToFileURL(process.argv[1]).href);
process.stdout.write(JSON.stringify(probeSandboxSupport()));
`;

export function createCoreSandbox({ coreDirectory, zylosDir, execute }) {
  const module = name => path.join(coreDirectory(), 'sandbox', name);
  let profileModule = null;

  async function validateCoreProfile(profile, name) {
    const file = module('profile.js');
    if (!fs.existsSync(file)) throw unavailable();
    profileModule ??= import(pathToFileURL(file).href).catch(error => { profileModule = null; throw error; });
    const { validateComponentProfile } = await profileModule;
    if (typeof validateComponentProfile !== 'function') throw unavailable();
    validateComponentProfile(profile, { root: zylosDir, name });
  }

  async function probe() {
    const file = module('probe.js');
    if (!fs.existsSync(file)) throw unavailable();
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', PROBE_SCRIPT, file],
      { timeout: 15000, maxBuffer: 256 * 1024 });
    return JSON.parse(String(stdout));
  }

  async function withAdmission(name, operation) {
    const file = module('admission.js');
    if (!fs.existsSync(file)) {
      // Older Core versions had no transaction coordinator.
      return operation?.();
    }
    const { assertComponentAdmission, withComponentAdmission } = await import(pathToFileURL(file).href);
    assertComponentAdmission(zylosDir, name);
    if (!operation) return;
    return withComponentAdmission(zylosDir, name, () => {
      assertComponentAdmission(zylosDir, name);
      return operation();
    });
  }

  return { validateCoreProfile, probe, withAdmission };
}

export function createPm2Control({ execute, zylosDir, coreDirectory }) {
  async function gatewayLifecycle() {
    const file = path.join(coreDirectory(), 'sandbox', 'gateway-lifecycle.js');
    if (!fs.existsSync(file)) return null;
    const lifecycle = await import(pathToFileURL(file).href);
    if (typeof lifecycle.sandboxGatewayNeeded !== 'function' ||
        typeof lifecycle.ensureSandboxGateway !== 'function' ||
        typeof lifecycle.stopSandboxGatewayIfIdle !== 'function') return null;
    return lifecycle;
  }

  return {
    async gatewayStatus() {
      const { stdout } = await execute('pm2', ['jlist'], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
      const processes = JSON.parse(String(stdout));
      if (!Array.isArray(processes)) throw new Error('pm2 jlist did not return a list');
      return processes.find(item => item?.name === GATEWAY_SERVICE)?.pm2_env?.status ?? null;
    },
    async gatewayNeeded() {
      const lifecycle = await gatewayLifecycle();
      return lifecycle ? lifecycle.sandboxGatewayNeeded(zylosDir) : null;
    },
    async ensureGateway() {
      const lifecycle = await gatewayLifecycle();
      return lifecycle?.ensureSandboxGateway(zylosDir);
    },
    async stopGatewayIfIdle() {
      const lifecycle = await gatewayLifecycle();
      return lifecycle?.stopSandboxGatewayIfIdle(zylosDir);
    },
    async restartGateway() {
      const lifecycle = await gatewayLifecycle();
      if (lifecycle) return lifecycle.ensureSandboxGateway(zylosDir, { restart: true });
      return execute('pm2', ['restart', GATEWAY_SERVICE], { timeout: 30000 });
    },
    restartService: name => execute(process.execPath, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url';
      const { restartFromEcosystem } = await import(pathToFileURL(process.argv[1]).href);
      restartFromEcosystem([process.argv[3]], { ecosystemPath: process.argv[2], replace: true, save: true });
    `, path.join(coreDirectory(), 'pm2.js'), path.join(zylosDir, 'pm2/ecosystem.config.cjs'), name],
    { timeout: 45000, env: { ...process.env, ZYLOS_DIR: zylosDir } }),
  };
}
