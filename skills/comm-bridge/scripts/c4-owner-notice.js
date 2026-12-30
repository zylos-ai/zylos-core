import { runOwnerNotice } from './owner-notice-cli.js';
import { notifyOwner } from './c4-owner-alert.js';
import { componentNotice } from './component-notice.js';
import { loadCoreModule } from './router/core-modules.js';

await runOwnerNotice(async text => {
  const { resolveHostComponent } = await loadCoreModule('sandbox/host-component.js');
  const component = resolveHostComponent(process.env.ZYLOS_COMPONENT);
  if (!component) return 'COMPONENT_IDENTITY_REQUIRED';
  const message = componentNotice(component.name, text);
  if (!message) return 'INVALID_ARGS';
  const { readZylosConfigOrThrow } = await loadCoreModule('config.js');
  if (!await notifyOwner(message, { readConfig: readZylosConfigOrThrow, reportUnknown: true, audience: 'user' })) {
    return 'OWNER_NOTICE_SEND_FAILED';
  }
});
