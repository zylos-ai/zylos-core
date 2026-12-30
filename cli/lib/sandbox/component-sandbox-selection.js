import { readComponentProfile } from './profile-storage.js';

export function componentSandboxSelected(root, name) {
  try { return readComponentProfile(root, name).enabled; }
  catch (error) {
    // Invalid or unreadable profiles must go through runner admission too.
    return error.code !== 'ENOENT';
  }
}
