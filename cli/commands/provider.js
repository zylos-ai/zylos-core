import { CAPABILITIES, listProviders, setDefaultProvider } from '../lib/providers.js';
import { readPm2List } from '../lib/pm2.js';
import { loadComponents, componentSkillDirectory } from '../lib/components.js';
import { parseSkillMd } from '../lib/skill.js';
import { ZYLOS_DIR } from '../lib/config.js';

export function providerCommand(args) {
  if (args.length === 1 && args[0] === 'list') {
    const providers = listProviders();
    const installed = loadComponents();
    const processes = CAPABILITIES.some(cap => providers[cap].length) ? readPm2List() : [];
    for (const capability of CAPABILITIES) {
      console.log(capability + ':');
      for (const [index, { component }] of providers[capability].entries()) {
        const fm = parseSkillMd(componentSkillDirectory(ZYLOS_DIR, component, installed[component]))?.frontmatter;
        const service = fm?.lifecycle?.service?.name || 'zylos-' + component;
        const status = processes.find(process => process.name === service)?.pm2_env?.status || 'no process';
        console.log('  ' + (index + 1) + '. ' + component + ' (' + status + ')' + (index === 0 ? ' [default]' : ''));
      }
      if (!providers[capability].length) console.log('  (none)');
    }
  } else if (args.length === 3 && args[0] === 'default') {
    setDefaultProvider(args[1], args[2]);
    console.log(args[1] + ' default: ' + args[2]);
  } else {
    console.log('Usage: zylos provider list | default <stt|tts> <component>');
    if (args[0] !== '--help' && args[0] !== '-h') process.exitCode = 1;
  }
}
