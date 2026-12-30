import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readCommandRegistry } from './bin-entries.js';
import { componentSkillDirectory } from './component-skill-directory.js';
import { componentScheduleDeclarations, validScheduleId } from './component-schedule-declarations.js';
import { isLocked } from './lock.js';
import { assertComponentAdmission } from './sandbox/admission.js';
import { validateSandboxName } from './sandbox/profile-storage.js';
import { parseSkillMd } from './skill.js';
import { readExecResult } from './sandbox/exec-result.js';

const labels = {
  refused: 'EXEC_UNAVAILABLE',
  upgrade: 'UPGRADE_IN_PROGRESS',
  job: 'COMMAND_FAILED',
  unknown: 'RESULT_UNKNOWN',
};

export async function runComponentSchedule(root, args, {
  spawnChild = spawn, report = label => {
    console.error(label);
    if (process.env.ZYLOS_SCHEDULE_RESULT === '1') writeSync(3, label + '\n');
  },
} = {}) {
  const [name, id] = args;
  const fail = label => { report(label); return 1; };
  let schedule;
  try {
    validateSandboxName(name);
    if (args.length !== 2 || !validScheduleId(id)) return fail(labels.refused);
    assertComponentAdmission(root, name);
    if (isLocked(name).locked) return fail(labels.upgrade);
    const registry = readCommandRegistry(root);
    if (!Object.hasOwn(registry, name)) return fail(labels.refused);
    const directory = componentSkillDirectory(root, name, registry[name]);
    schedule = componentScheduleDeclarations(parseSkillMd(directory, { strict: true })).find(entry => entry.id === id);
    if (!schedule) return fail(labels.refused);
  } catch (error) {
    return fail(['operation_in_progress', 'UPGRADE_IN_PROGRESS'].includes(error.code) ? labels.upgrade : labels.refused);
  }

  const executable = fileURLToPath(new URL('../zylos.js', import.meta.url));
  return new Promise(resolve => {
    const child = spawnChild(process.execPath,
      [executable, 'component', 'exec', '--declared', '--schedule-result', name, '--', schedule.run, ...schedule.args],
      { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], shell: false });
    const result = readExecResult(child.stdio[3]);
    child.once('error', () => resolve(fail(labels.refused)));
    child.once('exit', async (code, signal) => {
      const source = await result ?? 'unknown';
      resolve(source === 'job' && code === 0 && !signal ? 0 : fail(labels[source]));
    });
  });
}
