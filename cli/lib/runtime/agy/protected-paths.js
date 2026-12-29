import path from 'node:path';

export function protectedPaths({ home }) {
  return [path.join(home, '.gemini'), path.join(home, '.config', 'antigravity')];
}
