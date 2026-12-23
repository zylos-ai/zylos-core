import { randomUUID } from 'node:crypto';

export async function submitGroupStop({ sessionGroup, interrupt }, {
  submit, deadlineAt, socketPath, uuid = randomUUID,
}) {
  const request = { version: 1, type: 'stop_group', requestId: `stop-${uuid()}`, sessionGroup };
  if (interrupt !== undefined) request.interrupt = interrupt;
  return { requestId: request.requestId, ...await submit(request, { deadlineAt, ...(socketPath ? { socketPath } : {}) }) };
}
