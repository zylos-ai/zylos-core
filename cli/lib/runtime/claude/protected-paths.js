import path from 'node:path';

export function protectedPaths({ home, env, root }) {
  const paths = [path.join(home, '.claude'), path.join(home, '.claude.json')];
  if (env.CLAUDE_CONFIG_DIR) paths.push(path.resolve(root, env.CLAUDE_CONFIG_DIR));
  return paths;
}
