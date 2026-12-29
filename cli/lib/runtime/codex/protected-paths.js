import path from 'node:path';

export function protectedPaths({ home, env, root }) {
  const paths = [path.join(home, '.codex')];
  if (env.CODEX_HOME) paths.push(path.resolve(root, env.CODEX_HOME));
  return paths;
}
