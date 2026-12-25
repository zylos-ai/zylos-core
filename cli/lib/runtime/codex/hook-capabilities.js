import { selectToolInput } from '../shared/tool-input.js';
import { UNSUPPORTED } from '../contract.js';

export const hookCapabilities = Object.freeze({
  hooks: Object.freeze({ toolInput: selectToolInput }),
  context: Object.freeze({ statusLine: UNSUPPORTED }),
  health: Object.freeze({ noticeRules: UNSUPPORTED }),
});
