import { readNoticeConfig, renderNotice } from './notice-language.js';

const REASONS = {
  launch_failed: { zh: '会话启动失败', en: 'session startup failed' },
  ready_timeout: { zh: '会话未及时就绪', en: 'session readiness timed out' },
  delivery_failed: { zh: '会话无法接收消息', en: 'the session could not receive the message' },
  delivery_unverified: { zh: '已用尽确认投递次数', en: 'delivery verification attempts were exhausted' },
  pending_expired: { zh: '排队等待超时', en: 'the queue wait expired' },
  orphan_expired: { zh: '重启恢复时消息已过期', en: 'the message had expired during restart recovery' },
  orphan_retry_exhausted: { zh: '重启恢复时已用尽投递次数', en: 'delivery attempts were exhausted during restart recovery' },
  queue_cancelled: { zh: '收件会话已停止此前的请求', en: 'the receiving session stopped its earlier requests' },
};

const MESSAGES = {
  receipt: {
    cancelled: {
      zh: ({ brand, id, group, reason }) => `[${brand}] 消息 #${id} 已在会话组「${group}」取消：${reason}。系统回执，无需回复。`,
      en: ({ brand, id, group, reason }) => `[${brand}] Message #${id} was cancelled in session group "${group}": ${reason}. System receipt; no reply is needed.`,
    },
    zh: ({ brand, id, group, uncertain, reason }) => `[${brand}] 消息 #${id} ${uncertain ? '未能确认送达会话组' : '没有送达会话组'}「${group}」：${reason}。请稍后重新发送。系统回执，无需回复。`,
    en: ({ brand, id, group, uncertain, reason }) => `[${brand}] Message #${id} ${uncertain ? 'could not be confirmed delivered to session group' : 'was not delivered to session group'} "${group}": ${reason}. Please resend it later. System receipt; no reply is needed.`,
  },
  alert: {
    zh: ({ brand, id, group, channel, endpoint, uncertain, reason }) =>
      `[${brand}] 消息 #${id}（${channel}:${endpoint || '(无 endpoint)'}）${uncertain ? '未能确认送达' : '没有送达'}会话「${group}」：${reason}。\n需要我排查原因吗？需要的话请直接回复这条消息。`,
    en: ({ brand, id, group, channel, endpoint, uncertain, reason }) =>
      `[${brand}] Message #${id} (${channel}:${endpoint || '(no endpoint)'}) ${uncertain ? 'could not be confirmed delivered' : 'was not delivered'} to session "${group}": ${reason}.\nWould you like me to investigate? If so, please reply directly to this message.`,
  },
};

export const FAILURE_NOTICE_TRANSLATIONS = [REASONS, MESSAGES];

function noticeBrand(config) {
  const configuredBrand = config?.brand;
  return typeof configuredBrand === 'string' && configuredBrand.trim() && configuredBrand.length <= 80 &&
    !/[\x00-\x1f\x7f]/.test(configuredBrand) ? configuredBrand.trim() : 'Zylos';
}

function renderFailureNotice(kind, reason, values, config, separator) {
  const current = readNoticeConfig();
  const brand = noticeBrand(config === undefined ? current.statusNotices : config);
  const reasons = Object.hasOwn(REASONS, reason) ? REASONS[reason] : REASONS.delivery_failed;
  const uncertain = reason === 'delivery_unverified';
  return renderNotice(locale => {
    const description = reasons[locale];
    const templates = kind === 'receipt' && reason === 'queue_cancelled' ? MESSAGES.receipt.cancelled : MESSAGES[kind];
    return description && templates[locale]?.({ ...values, brand, uncertain, reason: description });
  }, { language: current.language, separator });
}

/** Only stored routing metadata and fixed classifications enter this receipt. */
export function messageForFailureReceipt({ id, session_group: group, reason }, config) {
  if (!Number.isSafeInteger(id) || id < 1 || typeof group !== 'string' || !group || /[\x00-\x1f\x7f]/.test(group)) {
    throw new TypeError('Invalid failure receipt metadata');
  }
  return renderFailureNotice('receipt', reason, { id, group }, config, '\n');
}

/** Owner-only metadata summary; never renders the original message body. */
export function messageForFailureAlert(record, config) {
  const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 512) : '';
  return renderFailureNotice('alert', record.reason, { id: record.id, group: clean(record.session_group),
    channel: clean(record.channel), endpoint: clean(record.endpoint_id) }, config, '\n\n');
}
