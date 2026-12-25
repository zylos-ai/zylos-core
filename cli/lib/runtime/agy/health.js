import { hookCapabilities } from './hook-capabilities.js';
import { UNSUPPORTED } from '../contract.js';

export const health = Object.freeze({
  screen: UNSUPPORTED,
  hookHealth: Object.freeze({ hookFailureHasPromptId: false }),
  toolWatchdog: UNSUPPORTED,
  noticeRules: hookCapabilities.health.noticeRules,
});
