import { turnFailure } from './turn-failure.js';
import { hookCapabilities } from './hook-capabilities.js';
import { UNSUPPORTED } from '../contract.js';
import { detectApiErrorText } from '../shared/api-error-patterns.js';

const AUTH_FAILURE_PATTERNS = [
  /authentication failed/i,
  /not logged in/i,
  /invalid api key/i,
  /unauthorized/i,
];

const RATE_LIMIT_PATTERNS = [
  /^■ You['’]ve\s+hit\s+your\s+usage\s+limit\b/im,
  /^■ exceeded\s+retry\s+limit,\s+last\s+status:\s+429\s+Too\s+Many\s+Requests\b/im,
  /^■ Quota\s+exceeded\.\s+Check\s+your\s+plan\s+and\s+billing\s+details\./im,
  /^■ (?:Your\s+workspace\s+is|You['’]re)\s+out\s+of\s+credits\./im,
  /^■ You\s+hit\s+your\s+spend\s+cap\s+set\b/im,
  /^■ Usage\s+limit\s+reached\.\s+You['’]ve\s+reached\s+your\s+usage\s+limit\./im,
  /^■ Your\s+API\s+(?:key|project|organization)\s+has\s+reached\s+its\s+spend\s+limit\./im,
];

function latestTurn(pane) {
  // Codex 0.173 uses the same gutter for submitted messages and the composer.
  const composer = pane.lastIndexOf('\n› ');
  if (composer <= 0) return '';
  const userMessage = pane.lastIndexOf('\n› ', composer - 1);
  const start = userMessage < 0 ? 0 : pane.indexOf('\n', userMessage + 1);
  return pane.slice(start, composer);
}

/** Pure screen facts; recovery priority and cooldown belong to the supervisor. */
function matchScreen(text) {
  const pane = typeof text === 'string' ? text : '';
  const auth = AUTH_FAILURE_PATTERNS.map(p => pane.match(p)).find(Boolean);
  const turn = latestTurn(`\n${pane}`);
  const rate = RATE_LIMIT_PATTERNS.map(p => turn.match(p)).find(Boolean);
  return {
    rateLimit: rate ? {detected:true, pattern:rate[0]} : {detected:false},
    authFailure: auth ? {detected:true, pattern:auth[0]} : {detected:false},
    apiError: detectApiErrorText(pane),
  };
}

export const health = Object.freeze({
  screen: Object.freeze({ match: matchScreen }),
  hookHealth: UNSUPPORTED,
  toolWatchdog: UNSUPPORTED,
  turnFailure,
  noticeRules: hookCapabilities.health.noticeRules,
});
