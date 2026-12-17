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
    zh: '对话「{group}」连续 {count} 次没能重启。最后一次的原因：{reason}。系统会继续重试。',
    en: 'Conversation "{group}" could not restart: {count} attempts failed in a row. Last failure: {reason}. It keeps retrying.',
  },
  could_not_receive: {
    zh: '对话「{group}」连续 {count} 次没能接收消息。最后一次的错误代码：{code}。消息仍在队列中，系统会按间隔重试。',
    en: 'Conversation "{group}" could not receive messages on {count} consecutive attempts. Last error code: {code}. Messages remain queued and delivery will retry.',
  },
  could_not_restart_others: { zh: '另有 {others} 个对话也重启失败。', en: '{others} other conversations are failing too.' },
  could_not_restart_launch_error: { zh: '启动报错（{code}）', en: 'launch error ({code})' },
  could_not_restart_timeout: { zh: '等了 {seconds} 秒还没就绪', en: 'not ready after {seconds} seconds' },
  ended_unexpectedly: {
    zh: '对话「{group}」连续 {count} 次启动后不到 10 分钟就意外结束。系统会继续重起；如果一直这样，请检查这个对话正在做的任务或运行环境。',
    en: 'Conversation "{group}" ended unexpectedly {count} times in a row, each within 10 minutes of starting. It keeps restarting. If this continues, check the task it is working on or its runtime environment.',
  },
  group_fence_backlog: {
    zh: '会话组 {group} 正被挡住（原因 {reason}），从 {oldestAt} 起有 {count} 条消息还没处理，请检查这个组。',
    en: 'Session group {group} is blocked (reason {reason}) and has had {count} unprocessed messages since {oldestAt}. Please check this group.',
  },
  runtime_backlog: {
    zh: '{runtime} 暂时无法处理消息，最早一条待处理消息从 {oldestAt} 起排队。恢复后会继续投递。请检查 {runtime} 的状态。',
    en: '{runtime} cannot process messages right now. The oldest message has been queued since {oldestAt}. Delivery will resume after recovery. Please check the status of {runtime}.',
  },
  runtime_backlog_auth_failed: {
    zh: '{runtime} 登录失效，最早一条待处理消息从 {oldestAt} 起排队。请重新登录 {runtime}，恢复后会继续投递。',
    en: '{runtime} sign-in has failed. The oldest message has been queued since {oldestAt}. Sign in to {runtime} again to resume delivery.',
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
export function messageForStatus({ health, reason, noticeCode, resetAt, quotaPools, group, count, others, runtime, oldestAt, context = 'inbound' } = {}, config, language) {
  if (language === undefined || config === undefined) {
    const current = readNoticeConfig();
    if (config === undefined) config = current.statusNotices;
    if (language === undefined) language = current.language;
  }
  config = config && typeof config === 'object' ? config : {};
  if (context === 'queue_cancelled') return renderNotice({
    zh: `已停止：这里有 ${count} 条消息未处理。`,
    en: `Stopped. ${count === 1 ? '1 message here was' : `${count} messages here were`} left unprocessed.`,
  }, { language });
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
        return text.replace(/\{(group|count|reason|others|code|seconds|runtime|oldestAt)\}/g, (token, key) => values[key] === undefined ? token : String(values[key]));
      };
      const values = { group, count, others, runtime, oldestAt: oldestText };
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

export const STATUS_NOTICE_TRANSLATIONS = [DEFAULTS, CAPACITY_TEMPLATES, REPEATED_FAILURE_TEMPLATES, QUEUED_NOTICE, SUFFIXES, FAILURE_REASONS, NOTICE_TEMPLATES];
