import { parentPort, workerData } from 'node:worker_threads';
import { checkForUpdates, getRepo } from '../upgrade.js';
import { readComponentVersion } from '../download.js';
import { prepareComponentStaging } from './staging.js';

try {
  const { root, name, opId, options } = workerData;
  const version = await checkForUpdates(name, options);
  const { branch, localPath, gitUrl } = options;
  const branchRepo = branch && !localPath && !gitUrl && version.error !== 'invalid_args' ? getRepo(name) : null;
  if (!version.success && !branchRepo) {
    parentPort.postMessage({ failure: 'UPGRADE_SOURCE_UNAVAILABLE' });
  } else if (!version.hasUpdate && !branch) {
    parentPort.postMessage({ current: version.current });
  } else {
    const source = version.source ?? {
      type: 'github-release', repo: version.repo || branchRepo, ref: branch || version.latest, refType: branch ? 'branch' : 'tag',
    };
    const staged = await prepareComponentStaging({ root, name, opId, source });
    parentPort.postMessage({
      staged, source, current: version.current,
      latest: readComponentVersion(staged.directory, staged.skill.frontmatter) || version.latest,
    });
  }
} catch {
  parentPort.postMessage({ failure: 'UPGRADE_PREPARATION_FAILED' });
}
