#!/usr/bin/env node

/**
 * Zylos CLI - Main entry point
 * Usage: zylos <command> [options]
 */

import os from 'node:os';
import { SUPPORTED_RUNTIMES } from './lib/runtime/descriptors.js';
import { parseUpstreamArgs, prepareUpstreams, withUpstreamSnapshot, setUpstreamSource, clearUpstreamSource, upstreamStatus } from './lib/upstreams.js';
import { commandExists } from './lib/shell-utils.js';
import path from 'node:path';
import { showStatus, showLogs, startServices, stopServices, restartServices } from './commands/service.js';

// Ensure ~/.local/bin is in PATH (Claude Code installs there)
const localBin = path.join(os.homedir(), '.local', 'bin');
if (!process.env.PATH.split(':').includes(localBin)) {
  process.env.PATH = `${localBin}:${process.env.PATH}`;
}
import { upgradeComponent, uninstallComponent, infoComponent, listComponents, searchComponents } from './commands/component.js';
import { addComponent } from './commands/add.js';
import { initCommand } from './commands/init.js';
import { configCommand } from './commands/config.js';
import { shellCommand } from './commands/shell.js';
import { recoveryCommand } from './commands/recovery.js';
import { authCommand } from './commands/auth.js';
import { migrateInstructionsCommand } from './commands/migrate-instructions.js';

const commands = {
  // Environment setup
  init: initCommand,
  upstream: upstreamCommand,
  config: configCommand,
  dashboard: async (...args) => (await import('./commands/dashboard.js')).dashboardCommand(...args),
  'settings-request': async (...args) => (await import('./commands/settings-request.js')).settingsRequestCommand(...args),
  attach: async (...args) => (await import('./commands/attach.js')).attachCommand(...args),
  doctor: async (...args) => (await import('./commands/doctor.js')).doctorCommand(...args),
  shell: shellCommand,
  runtime: async (...args) => (await import('./commands/runtime.js')).runtimeCommand(...args),
  'session-mode': async (...args) => (await import('./commands/session-mode.js')).sessionModeCommand(...args),
  auth: authCommand,
  host: async (...args) => (await import('./commands/host.js')).hostCommand(...args),
  credential: async (...args) => { process.exitCode = await (await import('./commands/credential.js')).credentialCommand(...args); },
  group: async (...args) => (await import('./commands/group.js')).groupCommand(...args),
  recovery: recoveryCommand,
  'migrate-instructions': migrateInstructionsCommand,
  // Service management
  status: showStatus,
  logs: showLogs,
  start: startServices,
  stop: stopServices,
  restart: restartServices,
  // Component management
  provider: async (...args) => (await import('./commands/provider.js')).providerCommand(...args),
  component: async (...args) => (await import('./commands/component-access.js')).componentCommand(...args),
  sandbox: async (...args) => (await import('./commands/sandbox.js')).sandboxCommand(...args),
  add: addComponent,
  info: infoComponent,
  upgrade: upgradeComponent,
  uninstall: uninstallComponent,
  remove: uninstallComponent,
  list: listComponents,
  search: searchComponents,
  // Other
  dream: async (...args) => (await import('./commands/dream.js')).dreamCommand(...args),
  help: showHelp,
};

// These handlers only print usage when called with the normalized help argument.
const SELF_HELP = new Set([
  'init', 'upstream', 'dashboard', 'recovery', 'migrate-instructions',
  'component', 'runtime', 'sandbox', 'settings-request', 'provider',
]);

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] || 'help';

  // Handle --version / -v
  if (command === '--version' || command === '-v') {
    const { getCurrentVersion } = await import('./lib/self-upgrade.js');
    const result = getCurrentVersion();
    console.log(result.success ? result.version : 'unknown');
    return;
  }

  // Handle --help / -h
  if (command === '--help' || command === '-h') {
    showHelp();
    return;
  }

  if (command === 'component' && args[1] === 'exec') {
    await commands.component(args.slice(1));
    return;
  }

  if (commands[command]) {
    const commandArgs = args.slice(1);
    if (commandArgs.some(arg => arg === '--help' || arg === '-h')) {
      if (SELF_HELP.has(command)) await commands[command](['--help']);
      else showHelp();
      return;
    }

    const parsed = parseUpstreamArgs(commandArgs);
    if (command === 'init') {
      await initCommand(parsed.args, { withUpstream: async run => {
        const prepared = await prepareUpstreams({ source: parsed.source });
        return withUpstreamSnapshot(prepared, run);
      } });
    } else if (command === 'search') {
      const prepared = await prepareUpstreams({ source: parsed.source });
      await withUpstreamSnapshot(prepared, () => commands[command](parsed.args));
    } else if (command === 'add' || command === 'upgrade') {
      let prepared;
      await commands[command](parsed.args, async fn => {
        prepared ??= prepareUpstreams({ source: parsed.source });
        return withUpstreamSnapshot(await prepared, fn);
      });
    } else if (command === 'doctor') {
      await commands[command](parsed.args, parsed.source);
    } else if (command === 'upstream') {
      await upstreamCommand(parsed.args, parsed.source);
    } else {
      if (parsed.source) throw new Error('Upstream source flags require an upstream-consuming command');
      await commands[command](parsed.args);
    }
  } else {
    console.error(`Unknown command: ${command}`);
    showHelp();
    process.exit(1);
  }
}

async function upstreamCommand(args, source) {
  if (args.some(arg => ['--help', '-h'].includes(arg))) {
    console.log('Usage: zylos upstream [status [--resolved] | refresh | set <file|https-url|direct> | clear]\nTemporary override (status/refresh): --upstream-config <file|https-url|direct>');
    return;
  }
  const sub = args[0] || 'status';
  if (sub === 'set' || sub === 'clear') {
    if (source) throw new Error('upstream set/clear use explicit configuration arguments, not --upstream-config');
    if (sub === 'set') {
      if (args.length !== 2 || !args[1] || args[1].startsWith('-')) throw new Error('Usage: zylos upstream set <file|https-url|direct>');
      setUpstreamSource(args[1]);
      console.log('Default upstream source saved. CLI/environment overrides still take precedence.');
    } else {
      if (args.length !== 1) throw new Error('Usage: zylos upstream clear');
      clearUpstreamSource();
      console.log('Default upstream source cleared. Without CLI/environment overrides, official endpoints are used.');
    }
    return;
  }
  if (!['status', 'refresh'].includes(sub) || args.slice(1).some(arg => arg !== '--resolved')) throw new Error('Usage: zylos upstream [status [--resolved] | refresh | set <file|https-url|direct> | clear]');
  const prepared = await prepareUpstreams({ source, readOnly: sub === 'status', force: sub === 'refresh' });
  console.log(JSON.stringify(upstreamStatus(prepared, { resolved: args.includes('--resolved') }), null, 2));
}

function showHelp() {
  console.log(`
Zylos CLI

Usage: zylos <command> [options]

Setup:
  init                Initialize Zylos environment
                      --yes/-y  Non-interactive mode
                      --quiet/-q  Minimal output
                      Run "zylos init --help" for all options
  upstream status     Show profile/cache state without network (--resolved)
  upstream set <source>  Save a default source (file|https-url|direct)
  upstream clear      Clear the saved source; retain trust, cache and profile files
  upstream refresh    Refresh the selected remote profile
                      --upstream-config <file|https-url|direct> (this command only, including init)
  dashboard reset-password  Generate and show a new Dashboard password once
  config              Show all configuration
  config get <key>    Get a config value
  config set <key> <value>  Set a config value
  config set language <code> Set the system notification language
  config unset language      Restore legacy system notification wording
  config unset alert_target  Remove the alert target (alerts go to Dashboard's Origin conversation)
  config unset memory_dream_model|memory_dream_effort  Restore the current runtime's dream default
  attach              Attach to the Claude tmux session
  doctor              Diagnose and repair Zylos installation
                      --check   Diagnose only, no repair run
                                (an own .env is still set to 0600)
  sandbox             Inspect and reload component sandbox policy
  settings-request    List, approve or decline instance setting requests
  shell               Interactive CLI mode (REPL)
  runtime <name>      Set the default agent runtime (${SUPPORTED_RUNTIMES.join('|')})
  runtime upgrade <runtime> [--yes] [--json]  Upgrade the CLI and restart affected sessions
  runtime status      Show currently configured runtime
  session-mode switch <single|multi> [--json]  Begin a session mode switch
  session-mode status [--json]  Read session mode and transition status
  auth <name>         Authenticate a prepared runtime (Codex: --device-code)
  credential          Add, list, remove, or select engine credentials
  group <kind>        Read or update group configuration, or start a group
  host <command>      Manage session hosting (attach, detach, list, allow, disallow)
  migrate-instructions  Analyze/migrate legacy mixed instructions (dry-run by default)
                      --apply  Create durable backup and activate split instructions
                      --user-content <file>  User-only content for conservative C-class migration

Service Management:
  status              Show system status
  logs [type]         Show logs (activity|scheduler|caddy|pm2)
  start               Start all services
  stop                Stop core services (activity-monitor, scheduler, c4-dispatcher, sandbox-gateway)
  restart             Restart core services (activity-monitor, scheduler, c4-dispatcher, sandbox-gateway)

Component Management:
  add <target>        Add a component
                      target: name[@ver] | org/repo[@ver] | url | local path
                      --branch <name>  Install from a git branch
                      --check   Show component info without installing
                      --yes/-y  Skip confirmation prompts
  info <name>         Show component details (--json)
  provider list|default  List providers or set the default for stt or tts
  component exec <name> -- <command> [args...]  Run a component command
  component setup <name> [--json]  Run setup hooks for an installed component
  component access <name> show|grant|revoke  Manage Dashboard permissions (owner request only)
  upgrade <name|git-url|local-path>  Upgrade a component
  upgrade --all       Upgrade all components
  upgrade --self      Upgrade zylos-core itself
                      Default/--beta: stay within the installed major version
                      --version <SemVer>  Exact release tag, including a new major
                      Refuses downgrades; cannot combine with --branch/--beta
                      --check --version <SemVer>  Check version/tag only; target entry decides source acceptance
  uninstall <name>    Remove a component (--purge, --force)
  uninstall --self    Uninstall zylos and keep ~/zylos/ by default
                      --purge  Also delete ~/zylos/
                      --force, -f  Skip prompts and optional tool cleanup
  remove <name>       Alias for uninstall
  list                List installed components
  search [keyword]    Search available components

Other:
  dream               Run today's memory dreaming round
  --version, -v       Print installed Core version (only as the first argument)
  help                Show this help

Examples:
  zylos shell
  zylos init
  zylos config set protocol http
  zylos status
  zylos logs activity

  zylos add telegram
  zylos add telegram@0.2.0
  zylos add lark --branch feature/new-thing
  zylos add user/my-component
  zylos upgrade telegram
  zylos upgrade --all
  zylos upgrade --self
  zylos upgrade --self --version 1.0.0
  zylos info telegram
  zylos uninstall telegram --purge
  zylos uninstall --self
  zylos remove telegram --purge --yes
  zylos list
  zylos search bot
`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
