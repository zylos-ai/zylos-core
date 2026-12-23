import { CAPABILITIES, setDefaultProvider } from '../lib/providers.js';
import { readPm2List } from '../lib/pm2.js';
import { loadComponents, componentSkillDirectory } from '../lib/components.js';
import { parseSkillMd } from '../lib/skill.js';
import { ZYLOS_DIR } from '../lib/config.js';
import { providerEntries, readProviderInfo } from '../lib/provider-info.js';

export async function providerCommand(args) {
  if (args.length === 1 && args[0] === 'list') {
    const providers = providerEntries();
    const installed = loadComponents();
    const processes = CAPABILITIES.some(cap => providers[cap].length) ? readPm2List() : [];
    for (const capability of CAPABILITIES) {
      console.log(capability + ':');
      for (const [index, entry] of providers[capability].entries()) {
        const { component } = entry;
        const fm = parseSkillMd(componentSkillDirectory(ZYLOS_DIR, component, installed[component]))?.frontmatter;
        const service = fm?.lifecycle?.service?.name || 'zylos-' + component;
        const status = processes.find(process => process.name === service)?.pm2_env?.status || 'no process';
        console.log('  ' + (index + 1) + '. ' + component + ' (' + status + ')' + (index === 0 && capability !== 'infer' ? ' [default]' : ''));
        try {
          const info = (await readProviderInfo(entry))[capability];
          if (capability === 'infer') {
            console.log('     profiles: ' + info.profiles.map(profile => profile.name).join(', '));
            continue;
          }
          console.log('     native stream: ' + (info.stream ?? info.stream_output ?? 'unknown') +
            (capability === 'stt' ? ', interim: ' + (info.interim ?? 'unknown') : ''));
        } catch {
          console.log('     info: unreachable');
        }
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
