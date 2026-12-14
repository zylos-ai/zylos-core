import fs from 'node:fs';
import path from 'node:path';
import { parseSkillMd } from '../skill.js';
import { requestedGrants, validComponentCommand } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

export function resolveDeclaredCommand(codeDirectory, profile, command) {
  const skill = parseSkillMd(codeDirectory, { strict: true });
  const { commands } = requestedGrants(skill?.frontmatter?.sandbox, profile.name);
  if (!validComponentCommand(command) || !commands.includes(command) || !profile.commands?.includes(command)) {
    throw new Error('Component command must be declared and approved: ' + command);
  }
  const directory = fs.realpathSync(codeDirectory);
  const executable = fs.realpathSync(path.join(directory, command));
  const relative = path.relative(directory, executable);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      !fs.statSync(executable).isFile()) {
    throw new Error('Component command must resolve to a regular file inside its package');
  }
  fs.accessSync(executable, fs.constants.X_OK);
  return { executable, relative };
}
