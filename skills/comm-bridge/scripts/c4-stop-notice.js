export const STOP_NOTICE_PRIORITY = -1;
export const STOP_NOTICE_ACTION_PREFIX = 'stop-notice:';

export const stopNoticeSql = `direction='in' AND channel='system' AND endpoint_id IS ''
  AND priority=${STOP_NOTICE_PRIORITY} AND COALESCE(delivery_action,'') GLOB '${STOP_NOTICE_ACTION_PREFIX}*'`;

export function stopNoticeEscapeId(row) {
  if (row.channel === 'system' && row.endpoint_id === '' && row.priority === STOP_NOTICE_PRIORITY &&
      row.delivery_action?.startsWith(STOP_NOTICE_ACTION_PREFIX)) {
    return Number(row.delivery_action.slice(STOP_NOTICE_ACTION_PREFIX.length));
  }
  return null;
}
