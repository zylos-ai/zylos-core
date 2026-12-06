import { UNSUPPORTED } from '../contract.js';
import { skillNameFromPath } from '../activity-path.js';

// Native file tools, by the step each one is.
const FILE_STEPS = Object.freeze({ read_file: 'read', edit_file: 'edit', write_file: 'write' });

export default Object.freeze({
  toolEvents: 'hooks',
  commentary: UNSUPPORTED,
  stepLabel(event, { tool, detail }) {
    if (tool === 'run_command') return { key: 'runCommand' };
    const skill = tool === 'read_file' ? skillNameFromPath(detail) : null;
    if (skill) return { key: 'skill', arg: skill };
    if (Object.hasOwn(FILE_STEPS, tool)) return detail ? { key: FILE_STEPS[tool], arg: detail } : { key: 'tool' };
    if (tool === 'search_web' && detail) return { key: 'search', arg: detail };
    return { key: 'tool' };
  },
  opensStep: UNSUPPORTED,
  subagentLaunchTools: Object.freeze([]),
  resumesCells: false,
});
