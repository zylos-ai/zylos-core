export const turnFailure = Object.freeze({
  source: 'transcript',
  errors: Object.freeze(['model_not_found']),
});

// Match the retirement wording after the HTTP status. Keep only the rule ID.
const MODEL_NOTICE_RULES = [
  { sourceId: 1, pattern: /^unexpected status 404 not found: model "[^"\r\n]+" targets [^\r\n,]+, which retired\b/i },
];

export function readTurnFailure({ turn_id, error }, failedAt) {
  if (!error || typeof error !== 'object') return null;
  const info = error.codex_error_info;
  const failure = { turnId: typeof turn_id === 'string' && turn_id ? turn_id : null, failedAt, error: 'model_not_found' };
  if (info === 'model_not_found') return failure;
  if (info?.http_connection_failed?.http_status_code !== 404 || typeof error.message !== 'string') return null;
  const rule = MODEL_NOTICE_RULES.find(({ pattern }) => pattern.test(error.message));
  return rule ? { ...failure, noticeMatch: { kind: 'excluded', sourceId: rule.sourceId } } : null;
}
