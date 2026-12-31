export function codexSessionIdentityHint(env, missing) {
  if (!env.CODEX_THREAD_ID || missing.length === 0) return '';
  return '. If this is a Zylos-managed Codex session, check that your shell_environment_policy ' +
    'allow-list (include_only / filters) includes the missing variables: ' + missing.join(', ') + '.';
}
