import { readTranscriptStep } from './transcript-steps.js';

function createParser({ startedAt }) {
  let inputSecond = -Infinity;
  return step => {
    const result = readTranscriptStep(step, inputSecond, startedAt);
    inputSecond = result.inputSecond;
    return result.responseAt === undefined ? {} : { responseAt: result.responseAt };
  };
}

function statuslineActivity(sample) {
  return {
    idle: sample.agent_state === 'idle',
    tasksRunning: sample.task_count > 0 ||
      (Array.isArray(sample.subagents) && sample.subagents.some(agent => agent?.status === 'running')),
  };
}

export const busy = Object.freeze({
  source: 'statusline',
  queuedPromptsInTurn: false,
  transcript: Object.freeze({ createParser, readFailure: 'ignore', responseOnly: true }),
  statuslineActivity,
});
