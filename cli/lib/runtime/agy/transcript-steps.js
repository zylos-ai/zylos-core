const nonEmptyText = value => typeof value === 'string' && value.trim().length > 0;
const floorSecond = timestamp => Math.floor(timestamp / 1000) * 1000;

export function isModelOutputStep(step) {
  return step?.type === 'PLANNER_RESPONSE' && step.source === 'MODEL' && step.status === 'DONE';
}

/** Return the latest input second and any response time implied by this step. */
export function readTranscriptStep(step, inputSecond, startedAt = -Infinity) {
  const timestamp = typeof step?.created_at === 'string' ? Date.parse(step.created_at) : NaN;
  if (!Number.isFinite(timestamp) || timestamp < startedAt) return { inputSecond };
  const second = floorSecond(timestamp);
  if (step.type === 'USER_INPUT') return { inputSecond: second };
  if (!isModelOutputStep(step)) return { inputSecond };

  const hasText = nonEmptyText(step.content);
  const hasTools = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
  if (!hasText && !nonEmptyText(step.thinking) && !hasTools) return { inputSecond };

  // The previous input was already pasted before AGY recorded it. Place
  // replies in that same second after the paste despite the coarse clock.
  return { inputSecond, hasText, responseAt: Math.max(second, inputSecond + 999) };
}
