import { readZylosConfigOrThrow } from './local-config.js';
import { renderProgramNotice } from './notice-language.js';
import { notifyOwner } from './c4-owner-alert.js';

export const HOST_NOTICE_TEMPLATES = {
  attached: {
    zh: ({ source, target, moved, requester, detach }) => {
      const followed = moved.length ? `\n随迁到 ${target} 的会话组：${moved.join('、')}。` : '';
      const detachMoved = moved.length ? ' 随迁的会话组可分别解除。' : '';
      return `会话托管已生效：${source} → ${target}。发起方：${requester}。${followed}\n如需解除，在 Dashboard 点“解除”，或在任意对话让助手执行 ${detach}。${detachMoved}`;
    },
    en: ({ source, target, moved, requester, detach }) => {
      const followed = moved.length ? `\nGroups moved to ${target}: ${moved.join(', ')}.` : '';
      const detachMoved = moved.length ? ' Detach any moved group separately.' : '';
      return `Session hosting is active: ${source} → ${target}. Started by ${requester}.${followed}\nTo detach, select Detach in Dashboard or ask the agent in any conversation to run ${detach}.${detachMoved}`;
    },
  },
  allowlisted: {
    zh: ({ channel }) => `托管免通知白名单已加入 ${channel}。`,
    en: ({ channel }) => `${channel} was added to the session hosting notification allowlist.`,
  },
  removed: {
    zh: ({ channel }) => `托管免通知白名单已移除 ${channel}。`,
    en: ({ channel }) => `${channel} was removed from the session hosting notification allowlist.`,
  },
};

export function notifySessionHostAttached({ source, target, moved, requester }) {
  return send(HOST_NOTICE_TEMPLATES.attached, { source, target, moved, requester, detach: `zylos host detach ${source}` });
}

export function notifySessionHostAllowlist(channel, allowed) {
  return send(allowed ? HOST_NOTICE_TEMPLATES.allowlisted : HOST_NOTICE_TEMPLATES.removed, { channel });
}

function send(templates, values) {
  return notifyOwner(renderProgramNotice(locale => templates[locale]?.(values), { separator: '\n\n' }), {
    readConfig: readZylosConfigOrThrow,
    log: error => console.error(typeof error === 'string' ? error : `Session hosting notification attempt failed: ${error.code ?? 'SEND_FAILED'}`),
  });
}
