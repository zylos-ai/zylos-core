import { readTurnFailure } from './turn-failure.js';
import { UNSUPPORTED } from '../contract.js';

function createParser({ sessionId, startedAt }) {
  let matches = false;
  let subagent = false;
  return value => {
    const ts = typeof value.timestamp === 'string' ? Date.parse(value.timestamp) : NaN;
    const payload = value.payload;
    if (value.type === 'session_meta') {
      matches = payload?.id === sessionId;
      subagent = payload?.thread_source === 'subagent' || payload?.source === 'subagent' ||
        Object.hasOwn(payload?.source ?? {}, 'subagent');
    }
    if (!matches || !Number.isFinite(ts) || ts < startedAt || value.isMeta || payload?.isMeta) return {};
    if (!subagent && value.type === 'event_msg' && payload?.type === 'task_complete') {
      const turnFailure = readTurnFailure(payload, ts);
      if (turnFailure) return { turnFailure };
    }
    const output = value.type === 'response_item' && payload?.type === 'message' && payload.role === 'assistant' &&
      Array.isArray(payload.content) && payload.content.some(block => block.type === 'output_text' && typeof block.text === 'string' && block.text.length > 0);
    const call = value.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(payload?.type) && typeof payload.name === 'string';
    return output || call ? { responseAt: ts } : {};
  };
}

export const busy = Object.freeze({
  source: 'hooks',
  queuedPromptsInTurn: false,
  transcript: Object.freeze({ createParser, readFailure: 'throw' }),
  statuslineActivity: UNSUPPORTED,
});
