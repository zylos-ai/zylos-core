import { runAutomaticHostUpgrade } from '../../commands/component.js';
import { loadComponents } from '../components.js';
import { isLocalComponentSource } from '../upgrade.js';
import { prepareUpstreams, withUpstreamSnapshot } from '../upstreams.js';
import { authorizeHostUpgrade } from './host-upgrade-request.js';

const component = process.argv[2];

try {
  authorizeHostUpgrade(component);
  const source = loadComponents()[component]?.source;
  const run = () => runAutomaticHostUpgrade(component);
  const result = isLocalComponentSource(source) || source?.type === 'git'
    ? await run()
    : await withUpstreamSnapshot(await prepareUpstreams(), run);
  if (!result.success) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
