export function assertCredentialNotOverridden(adapter, credential) {
  if (credential.builtin) return;
  const warnings = adapter.overrideWarnings(credential);
  if (warnings.length) {
    throw Object.assign(new Error(warnings.join('\n')), { code: 'CREDENTIAL_OVERRIDDEN' });
  }
}
