import { selectToolInput } from '../shared/tool-input.js';
import { HEALTH_NOTICE_RULES } from '../shared/health-notice-rules.js';

export const hookCapabilities = Object.freeze({
  hooks: Object.freeze({ toolInput: selectToolInput }),
  context: Object.freeze({ statusLine: Object.freeze({ normalize: sample => sample }) }),
  health: Object.freeze({ noticeRules: HEALTH_NOTICE_RULES }),
});
