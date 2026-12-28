import { toolPath } from '../../../../comm-bridge/scripts/tool-paths.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GATEWAY_SERVICE } from './gateway.js';

// Load sandbox modules from the Core package that ships this Dashboard.

// The probe runs bwrap synchronously for up to 5 seconds, so it runs in a child process, not in the server.
const PROBE_SCRIPT = `
const { pathToFileURL } = await import('node:url');
const { probeSandboxSupport } = await import(pathToFileURL(process.argv[1]).href);
process.stdout.write(JSON.stringify(probeSandboxSupport()));
`;

export function createCoreSandbox({ coreDirectory, zylosDir, execute }) {
  const module = name => path.join(coreDirectory(), 'sandbox', name);
  async function validateCoreProfile(profile, name) {
    const { validateComponentProfile } = await import(pathToFileURL(module('profile.js')).href);
    validateComponentProfile(profile, { root: zylosDir, name, checkPublicWeb: true });
  }

  async function reconcilePublicRoutes(name) {
    const { reconcilePublicWebRoutes } = await import(pathToFileURL(module('profile-control.js')).href);
    return reconcilePublicWebRoutes(zylosDir, name);
  }

  async function updateSandboxProfile(name, profile) {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url';
      const [file, root, name, profile] = process.argv.slice(1);
      try {
        const { updateSandboxProfile } = await import(pathToFileURL(file).href);
        const result = await updateSandboxProfile(root, name, JSON.parse(profile));
        process.stdout.write(JSON.stringify(result));
      } catch (error) {
        const { code, message, phase, waiting } = error;
        process.stdout.write(JSON.stringify({ error: { code, message, phase, waiting } }));
      }
    `, module('profile-control.js'), zylosDir, name, JSON.stringify(profile)],
    { timeout: 90000, maxBuffer: 256 * 1024, env: { ...process.env, ZYLOS_DIR: zylosDir } });
    const result = JSON.parse(String(stdout));
    if (typeof result.error === 'object' && result.error !== null) {
      throw Object.assign(new Error(result.error.message), result.error);
    }
    return result;
  }

  async function probe() {
    const file = module('probe.js');
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', PROBE_SCRIPT, file],
      { timeout: 15000, maxBuffer: 256 * 1024 });
    return JSON.parse(String(stdout));
  }

  async function withAdmission(name, operation) {
    const file = module('admission.js');
    const { assertComponentAdmission, withComponentAdmission } = await import(pathToFileURL(file).href);
    const { assertNoUpgrade } = await import(pathToFileURL(path.join(coreDirectory(), 'upgrade-block.js')).href);
    assertNoUpgrade({ zylosDir });
    assertComponentAdmission(zylosDir, name);
    if (!operation) return;
    return withComponentAdmission(zylosDir, name, () => {
      assertNoUpgrade({ zylosDir });
      assertComponentAdmission(zylosDir, name);
      return operation();
    });
  }

  async function proxyWarning() {
    const { sandboxProxyWarning } = await import(pathToFileURL(module('upstream-proxy.js')).href);
    return sandboxProxyWarning(zylosDir);
  }

  return { validateCoreProfile, probe, withAdmission, reconcilePublicRoutes, proxyWarning, updateSandboxProfile };
}

export function createPm2Control({ execute, zylosDir, coreDirectory }) {
  const gatewayLifecycle = () => import(pathToFileURL(path.join(coreDirectory(), 'sandbox', 'gateway-lifecycle.js')).href);

  return {
    async gatewayStatus() {
      const { stdout } = await execute(toolPath('pm2'), ['jlist'], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
      const processes = JSON.parse(String(stdout));
      if (!Array.isArray(processes)) throw new Error('pm2 jlist did not return a list');
      return processes.find(item => item?.name === GATEWAY_SERVICE)?.pm2_env?.status ?? null;
    },
    async gatewayNeeded() {
      const lifecycle = await gatewayLifecycle();
      return lifecycle.sandboxGatewayNeeded(zylosDir);
    },
    async ensureGateway() {
      const lifecycle = await gatewayLifecycle();
      return lifecycle.ensureSandboxGateway(zylosDir);
    },
    async stopGatewayIfIdle() {
      const lifecycle = await gatewayLifecycle();
      return lifecycle.stopSandboxGatewayIfIdle(zylosDir);
    },
    async restartGateway() {
      const lifecycle = await gatewayLifecycle();
      return lifecycle.ensureSandboxGateway(zylosDir, { restart: true });
    },
    restartService: name => execute(process.execPath, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url';
      const { restartFromEcosystem } = await import(pathToFileURL(process.argv[1]).href);
      restartFromEcosystem([process.argv[3]], { ecosystemPath: process.argv[2], replace: true, save: true });
    `, path.join(coreDirectory(), 'pm2.js'), path.join(zylosDir, 'pm2/ecosystem.config.cjs'), name],
    { timeout: 45000, env: { ...process.env, ZYLOS_DIR: zylosDir } }),
  };
}
