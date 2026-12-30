import { readNoticeConfig, renderNotice } from './notice-language.js';
import { NOTICE_TEMPLATES, quotaNoticeAt } from './status-notice-catalog.js';

const DEFAULTS = {
  rate_limited: {
    zh: '当前服务暂时受限，请稍后重试。',
    en: 'The service is currently rate-limited. Please try again later.',
  },
  auth_failed: {
    zh: '当前认证不可用，恢复访问后才能继续处理，请稍后重试。',
    en: 'Authentication is currently unavailable. Please try again after access is restored.',
  },
  unavailable: {
    zh: '当前服务暂时不可用，请稍后重试。',
    en: 'The service is temporarily unavailable. Please try again later.',
  },
};
const CAPACITY_TEMPLATES = {
  capacity_wait: {
    zh: '消息已收到。目前同时处理的对话较多，正在排队，空出位置后马上处理。',
    en: 'Your message was received. Several conversations are being handled at the moment, so it is queued and will be processed as soon as a slot becomes available.',
  },
  memory_low: {
    zh: '这台机器内存快用完了，运行可能变慢或不稳定；如果经常出现，请考虑给这台机器增加内存。',
    en: 'This machine is almost out of memory, so things may slow down or become unstable. If this happens often, consider adding memory to this machine.',
  },
};
const REPEATED_FAILURE_TEMPLATES = {
  could_not_restart: {
    zh: '{conversation}连续 {count} 次没能重新开始。系统会继续重试，请等待恢复。',
    en: '{conversation} could not restart after {count} attempts. The system will keep trying. Please wait for it to recover.',
  },
  could_not_receive: {
    zh: '{conversation}连续 {count} 次没能接收消息。消息还在排队，系统会自动重试，无需重发。',
    en: '{conversation} could not receive messages after {count} attempts. Messages are still queued and delivery will retry automatically. There is no need to resend them.',
  },
  could_not_restart_others: { zh: '另有 {others} 个对话也重启失败。', en: '{others} other conversations are failing too.' },
  could_not_restart_launch_error: { zh: '启动报错（{code}）', en: 'launch error ({code})' },
  could_not_restart_timeout: { zh: '等了 {seconds} 秒还没就绪', en: 'not ready after {seconds} seconds' },
  ended_unexpectedly: {
    zh: '{conversation}连续 {count} 次意外结束，回复可能会延迟。系统会继续尝试恢复。',
    en: '{conversation} ended unexpectedly {count} times in a row. Replies may be delayed while the system keeps trying to recover.',
  },
  group_fence_backlog: {
    zh: '会话组 {group} 正被挡住（原因 {reason}），从 {oldestAt} 起有 {count} 条消息还没处理，请检查这个组。',
    en: 'Session group {group} is blocked (reason {reason}) and has had {count} unprocessed messages since {oldestAt}. Please check this group.',
  },
  pending_backlog: {
    zh: '目前有 {count} 条消息已排队超过 {minutes} 分钟，最早于 {oldestAt} 收到。请勿重复发送。',
    en: '{count} {messageVerb} been queued for more than {minutes} minutes. The oldest arrived at {oldestAt}. Please do not resend.',
  },
  runtime_backlog: {
    zh: '暂时无法处理消息。最早一条待处理消息从 {oldestAt} 起排队。恢复后会自动继续，无需重发。',
    en: 'Messages cannot be processed right now. The oldest waiting message has been queued since {oldestAt}. Delivery will resume automatically after recovery. There is no need to resend it.',
  },
  runtime_backlog_auth_failed: {
    zh: '登录已失效。最早一条待处理消息从 {oldestAt} 起排队。需要重新登录才能恢复。托管的智能体请联系平台。',
    en: 'Sign-in has expired or become invalid. The oldest waiting message has been queued since {oldestAt}. Sign in again to resume delivery. If your agent is hosted, contact the platform.',
  },
};
const CONVERSATION_CHANNELS = Object.freeze({
  dashboard: 'Dashboard', discord: 'Discord', feishu: '飞书', lark: 'Lark',
  openmax: 'OpenMax', slack: 'Slack', telegram: 'Telegram', wecom: '企业微信',
});

function conversationLabel(group, locale) {
  const channel = typeof group === 'string' ? group.split(':', 1)[0] : '';
  const name = Object.hasOwn(CONVERSATION_CHANNELS, channel) ? CONVERSATION_CHANNELS[channel] : null;
  if (!name) return locale === 'zh' ? '有一个对话' : 'A conversation';
  return locale === 'zh' ? `${name} 上的一个对话` : `A conversation on ${channel === 'feishu' ? 'Feishu' : channel === 'wecom' ? 'WeCom' : name}`;
}

export const SUPERVISOR_USER_NOTICES = {
  startup_configuration_unreadable: {
    zh: '系统无法读取设置，暂时无法处理消息。请检查设置并重启服务。已收到的消息会继续等待处理。',
    en: 'The system could not read its settings and cannot process messages right now. Check the settings and restart the service. Messages already received remain queued.',
  },
  run_ending_retained: {
    zh: '部分对话暂时无法开始，回复可能会延迟。系统会继续尝试恢复，无需重发排队中的消息。',
    en: 'Some conversations cannot start right now and replies may be delayed. The system will keep trying to recover. There is no need to resend queued messages.',
  },
  run_ending_deleted: {
    zh: '有一个对话中断了，刚才的处理不会自动继续。如果还需要这次回复，请发一条新消息。',
    en: 'A conversation was interrupted. The previous request will not resume automatically. Send a new message if you still need a reply.',
  },
};

const QUEUED_NOTICE = {
  queued: {
    zh: '消息已收到，正在排队，恢复后会自动处理，不需要重发。',
    en: 'Your message was received and is queued. It will be processed automatically after recovery. You do not need to resend it.',
  },
};
const SUFFIXES = {
  inbound: {
    zh: '本条消息已收到，但未进入处理队列。',
    en: 'Your message was received but was not added to the processing queue.',
  },
  failure: {
    zh: '本次请求未能完成，请稍后重新发送。',
    en: 'This request could not be completed. Please resend it later.',
  },
};
const FAILURE_REASONS = {
  rate_limited: {
    zh: '服务返回了限流错误。',
    en: 'The service reported a rate limit for this request.',
  },
  auth_failed: {
    zh: '服务返回了认证错误。',
    en: 'The service reported an authentication error for this request.',
  },
  unavailable: {
    zh: '服务返回了请求失败。',
    en: 'The service reported a failure for this request.',
  },
};

function validText(value, maximum) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maximum &&
    !/[\x00-\x08\x0b-\x1f\x7f]/.test(value);
}

function formatResetTime(resetAt, requestedZone) {
  let timeZone = typeof requestedZone === 'string' && requestedZone ? requestedZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  let formatter;
  const options = { year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23' };
  try { formatter = new Intl.DateTimeFormat('en-GB',{...options,timeZone}); }
  catch { timeZone = 'UTC'; formatter = new Intl.DateTimeFormat('en-GB',{...options,timeZone}); }
  const parts = Object.fromEntries(formatter.formatToParts(resetAt).map(part=>[part.type,part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${timeZone}`;
}

// Configuration is trusted operator input. Runtime error text is never rendered.
export function messageForStatus({ health, reason, noticeCode, resetAt, quotaPools, group, count, others, runtime, oldestAt, minutes, context = 'inbound' } = {}, config, language) {
  if (language === undefined || config === undefined) {
    const current = readNoticeConfig();
    if (config === undefined) config = current.statusNotices;
    if (language === undefined) language = current.language;
  }
  config = config && typeof config === 'object' ? config : {};
  const now = Date.now();
  const currentNotice = quotaNoticeAt({ noticeCode, resetAt, quotaPools }, now);
  const category = Object.hasOwn(DEFAULTS, currentNotice.noticeCode) ? currentNotice.noticeCode
    : Object.hasOwn(DEFAULTS, health) ? health : 'unavailable';
  const mode = context === 'repeated_failure' && Object.hasOwn(REPEATED_FAILURE_TEMPLATES, noticeCode) ? 'repeated_failure'
    : context === 'capacity' && Object.hasOwn(CAPACITY_TEMPLATES, noticeCode)
    ? 'capacity' : context === 'failure' ? 'failure' : 'inbound';
  const brand = validText(config.brand, 80) && !/[\r\n]/.test(config.brand) ? config.brand.trim() : 'Zylos';
  const validReset = Number.isSafeInteger(resetAt) && resetAt > now && resetAt - now <= 8 * 86400000;
  const resetText = validReset ? formatResetTime(resetAt,config.timeZone) : null;
  const oldestText = Number.isSafeInteger(oldestAt) ? formatResetTime(oldestAt, config.timeZone) : undefined;
  let code = ['capacity', 'repeated_failure'].includes(mode) ? noticeCode
    : Object.hasOwn(NOTICE_TEMPLATES, currentNotice.noticeCode) ? currentNotice.noticeCode : null;
  if (code === 'quota_exhausted_reset' && !resetText) code = 'quota_exhausted';
  const poolNames = ['quota_exhausted', 'quota_exhausted_reset'].includes(code) && Array.isArray(currentNotice.quotaPools)
    ? currentNotice.quotaPools.slice(0, 8).filter(label => typeof label === 'string' && /^[A-Za-z0-9 /-]{1,60}$/.test(label)) : [];
  // Codes and times come from structured, trusted classification. Free-form
  // Health reason text is never used as content or interpreted as a template ID.
  return renderNotice(locale => {
    if (context === 'queued') return `[${brand}] ${QUEUED_NOTICE.queued[locale]}`;
    if (mode === 'repeated_failure') {
      const render = (id, values) => {
        const override = config.templates?.repeated_failure?.[id]?.[locale];
        const text = validText(override, 2000) ? override.trim() : REPEATED_FAILURE_TEMPLATES[id][locale];
        if (!text) return undefined;
        return text.replace(/\{(group|conversation|count|reason|others|code|seconds|runtime|oldestAt|minutes|messageVerb)\}/g, (token, key) => values[key] === undefined ? token : String(values[key]));
      };
      const values = { group, conversation: conversationLabel(group, locale), count, others, runtime, oldestAt: oldestText };
      if (noticeCode === 'pending_backlog') {
        values.minutes = minutes;
        values.messageVerb = count === 1 ? 'message has' : 'messages have';
      }
      if (noticeCode === 'group_fence_backlog') values.reason = reason;
      if (noticeCode === 'could_not_receive') values.code = /^[A-Z][A-Z0-9_]{0,59}$/.test(reason?.code ?? '') ? reason.code : 'unknown';
      if (noticeCode === 'could_not_restart') {
        values.reason = reason?.kind === 'timeout'
          ? render('could_not_restart_timeout', { seconds: reason.seconds })
          : render('could_not_restart_launch_error', { code: reason?.code ?? 'unknown' });
      }
      if (noticeCode === 'could_not_restart' && !values.reason) return undefined;
      let body = render(noticeCode, values);
      if (!body) return undefined;
      if (noticeCode === 'could_not_restart' && others >= 1) {
        const other = render('could_not_restart_others', values);
        if (!other) return undefined;
        body += (locale === 'zh' ? '' : ' ') + other;
      }
      return `[${brand}] ${body}`;
    }
    const override = config.templates?.[mode]?.[code || category]?.[locale];
    const description = mode === 'capacity' ? CAPACITY_TEMPLATES[code][locale]
      : code ? NOTICE_TEMPLATES[code][locale] : (mode === 'failure' ? FAILURE_REASONS : DEFAULTS)[category][locale];
    const safeOverride = validText(override,2000) &&
      (!override.includes('{resetAt}') || (code === 'quota_exhausted_reset' && resetText));
    const suffix = SUFFIXES[mode]?.[locale];
    if (!safeOverride && (!description || (mode !== 'capacity' && !suffix))) return undefined;
    const body = safeOverride ? override.trim() : mode === 'capacity' ? description
      : `${description}${locale === 'zh' ? '' : ' '}${suffix}`;
    const rendered = code === 'quota_exhausted_reset' ? body.replaceAll('{resetAt}',resetText) : body;
    const pools = poolNames.length ? (locale === 'zh' ? ` 额度池：${poolNames.join('、')}。` : ` Quota pools: ${poolNames.join(', ')}.`) : '';
    return `[${brand}] ${rendered}${pools}`;
  }, { language });
}

export const STATUS_NOTICE_TRANSLATIONS = [DEFAULTS, CAPACITY_TEMPLATES, REPEATED_FAILURE_TEMPLATES, QUEUED_NOTICE, SUFFIXES, FAILURE_REASONS, NOTICE_TEMPLATES, SUPERVISOR_USER_NOTICES];
