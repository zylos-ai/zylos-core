import path from 'node:path';

export function componentSkillDirectory(root, name, record) {
  return record?.skillDir || path.join(root, '.claude/skills', name);
}
