# Component Sandbox Design

zylos-core#2036 | Design final; implemented on the `feat/2036-component-sandbox` branch | "Current state" describes Core before this work; the mount parts of Chapter 4 were checked against main 5589f913d

> **In one sentence**: The author requests permissions in SKILL.md, the user approves them one by one at install time, and Core, from outside the sandbox, allows only what was approved (the profile) and denies everything else.

> **The agent only needs to remember two rules**: always run component commands with `zylos component exec <component> --`; put files meant for a component in `~/zylos/workspace/share/<component>/`, refer to them by filename only in the command, and find outputs there too. Both rules are the same in Host mode and Sandbox mode. To run a Sandbox component's script by path, pass the in-sandbox path `/zylos/component/<path>` to exec (7.2).

> **References**: Flatpak (manifest + bubblewrap), Chrome extensions (upgrades only confirm newly added permissions), Claude Code / Codex (no network + host proxy that allows by domain).

**How to read this**: Chapter 1 covers why we are doing this and what it defends against; Chapter 2 is the design philosophy, and every later decision traces back to it; Chapter 3 covers the modules; Chapter 4 covers files and mounts, the only data channel between the agent and a component, and is the most detailed; Chapter 5 explains how each component type is handled; Chapters 6 and 7 are the security boundary and known risks; Chapter 8 covers trade-offs and a comparison with similar systems; the appendix lists the decisions made.

## 1 Background and Goals

### 1.1 The three forms a component runs in

- **Service type**: has a long-running process, started and managed by Core through PM2, such as the messaging components that send and receive messages.
- **Skill type**: has no long-running process; the agent runs its scripts or commands directly, following SKILL.md.
- **Docs-only type**: only a SKILL.md, no code; the agent reads it and does the work itself.

![](component-sandbox/fig01.svg)

*Figure 1. Classified by "who starts the code"; unrelated to the `type` field in SKILL.md, which classifies by purpose. Classification based on 34 component repositories.*

### 1.2 Current state

Code in all three forms runs as the user and can access everything the user can: every secret in `.env`, memory, chat history, other components' data and login state, the internal network, and local ports.

![](component-sandbox/fig02.svg)

*Figure 2. The same lark component, current state on the left, with the sandbox on the right: secrets, memory, workspace (except `share/lark/`), and other components are not mounted; the internal network and the local machine are refused by the gateway; global npm is read-only.*

Core already has a bubblewrap + gateway sandbox, but no component uses it. Three things are missing:

1. **Requested permissions have no effect**: install writes an empty default profile; requested items are only shown in the preview.
2. **The agent cannot call a sandboxed component's commands**: sandbox install skips `bin` links, and there is no exec entry point. This is why lark and feishu cannot move into the sandbox (lark#140, feishu#64).
3. **A component cannot declare that it supports the sandbox**: `--sandbox` has to be added by hand, and users never see this option.

Runtime environment: self-hosted Linux hosts need bwrap installed and unprivileged user namespaces allowed; some hosted container environments forbid mounting inside a user namespace and do not have bwrap installed, so the sandbox cannot run there (see 7.4).

### 1.3 Threats to defend against

| Threat | Example | Consequence today | With the sandbox |
|---|---|---|---|
| Poisoned dependency | One of lark's npm dependencies reads `~/zylos/.env` in its install script and sends it to an external address | All secrets leak | The install sandbox has no `.env`; the external address is not in the manifest, so the gateway refuses it |
| Vulnerable component | Webhook handler code is hit by command injection via a crafted request | Arbitrary commands run as the user | Commands run only inside the lark sandbox and cannot read user data or other components |
| Buggy component | A script deletes a directory by mistake, or `npm -g` overwrites global packages | The runtime environment is damaged | It can only write its own directories |
| Agent is manipulated | A chat message tricks the agent into using lark-cli to access some URL | No limit | Through `zylos component exec`: capped at lark's profile, which limits network access to approved domains (running the component's files directly on the host bypasses this, see 7.2) |

### 1.4 Goals and boundaries

The component sandbox protects against **third-party component code**: if a component's code misbehaves while running in the sandbox, the damage stays inside its own sandbox. Code the agent runs directly on the host is not covered (7.2).

| What is protected | What a component must not do | How |
|---|---|---|
| Runtime environment | Modify system files, overwrite global npm packages | System directories are read-only; the only writable locations are its own data directory, HOME, the shared directory, and a private /tmp (Chapter 4) |
| Zylos Core | Modify Core's code and config, read or write the scheduler and comms databases directly, call Dashboard APIs beyond its rights | Core directories are not mounted; only read-only entry points such as the C4 client are mounted; sending and receiving messages goes through the host gateway and is limited to this component; Dashboard APIs are allowed item by item per the manifest |
| Other components | Read or write another component's code, data, or login state | Each sandbox mounts only its own directories |
| Data | Read `.env` secrets, memory, chat history, or workspace files, and send them out | Only approved variables are passed in; of the workspace only `share/<component>/` is mounted; network access only to approved domains |
| Internal network and local machine | Access internal services, local ports, or cloud metadata addresses | The sandbox has no network of its own and can only reach the gateway through the proxy; the gateway resolves domains on the host and connects only to public addresses |

This brings two things: **transparent authorization**, meaning what a component can do is written in its manifest and the user confirms each item at install time; and **a cap on what the agent can do through a component**, meaning if the agent is tricked into using a component through `zylos component exec`, it can do at most what that component was approved for (running the component's files directly on the host is not covered, see 7.2).

**The component sandbox and the agent sandbox** are two separate layers and can be stacked:

|  | Component sandbox (this design) | Agent sandbox (built into Claude Code / Codex) |
|---|---|---|
| What it governs | Component code: service processes, component commands, install scripts | Every command the agent itself runs |
| Granularity | One set of permissions per component | One config per session or working directory |
| Source of permissions | Requested by the author, approved by the user | Configured by the user or an administrator |
| Defends against | Untrusted third-party component code | Agent mistakes, prompt injection |
| Zylos status | v1 covers service-type components | Not enabled for agent sessions; cannot run in hosted container environments |

Skill-type components' scripts are run directly by the agent, so they fall into the agent layer and the component sandbox cannot contain them (5.2).

**Not covered in v1**: abuse within the approved scope; Host mode components; Skill-type components; CPU / memory exhaustion (timeouts only); the agent's own behavior, including the agent running a sandboxed component's files directly on the host (7.2). See Chapter 6 for the full list and Chapter 7 for follow-up approaches.

## 2 Design Philosophy

| Principle | Approach | Reason |
|---|---|---|
| ① Deny by default | The sandbox starts with no network, no user files, and no secrets; each manifest item opens one specific capability | A capability not written in the manifest does not exist; we do not rely on the component behaving |
| ② Separate request from authorization | The author writes the manifest (request); after user approval a profile is generated (authorization); enforcement points read only the profile | The author can change the manifest but not the authorization; the user can approve only part of it, and can add more later |
| ③ Enforcement points are outside the sandbox | The runner, gateway, and exec bridge all run on the host; nothing inside the sandbox can read or write the profile | The party being checked cannot change the rules it is checked against |
| ④ Permissions follow the component | When the agent calls a Sandbox component through `zylos component exec`, the command enters that component's sandbox and uses its profile | The agent itself has broad permissions; component code must not run under the agent's identity. What the agent can do through a Sandbox component's exec = what the user granted the component; running its files directly on the host is not covered (7.2) |
| ⑤ Network by domain, decided on the host | The sandbox has no routes and no DNS; requests go through the proxy to the gateway; the gateway checks the domain, resolves it on the host, and connects only to public addresses | Authors and users only know domain names; resolving on the host prevents an allowed domain from pointing into the internal network |
| ⑥ Processes are ephemeral, state is persistent | A sandbox can be destroyed and rebuilt at any time; code, dependencies, and data live in host directories, and so does HOME for components that declare `persistent_home` | Restarts, upgrades, and deleting temporary sandboxes after use never lose data, or logins kept in a persistent HOME |
| ⑦ Keep the complexity in Core | The agent has only two rules (see the top); commands are written the same way in both modes, except that a Sandbox component's script run by path uses the in-sandbox path (7.2); mounting, path translation, and validation are all done by Core | The agent may be Claude Code or Codex, and fewer rules mean fewer mistakes; commands listed under `bin` in component docs do not need to change (a script run by path needs the in-sandbox path, 7.2) |

![](component-sandbox/fig05.svg)

*Figure 3. Corresponds to principles ② and ③. An author changing the manifest only produces a new request; all three enforcement points are on the host and only read the profile.*

**Shared assumptions**: Host mode does no extra handling apart from the working directory (exec switches to the shared directory, see 7.10); new components install on the Host by default (`sandbox_new_components_default` defaults to `false`; when `true`, eligible service-type components install into the sandbox by default in environments that support it), and already-installed components are not migrated automatically; the agent and components run under the same system account, without root; the design must not depend on any particular agent.

## 3 Architecture and Modules

### 3.1 Overall architecture

![](component-sandbox/fig06.svg)

*Figure 4. The sandbox has only three channels to the outside: the agent's commands go through the exec bridge (new); outbound requests, Dashboard APIs, and public callbacks go through the gateway; startup and mounts are handled by the runner. All three are on the host and only read the profile.*

| Module | Status | Responsibility |
|---|---|---|
| Installer | Changed | Reads the manifest, shows the confirmation card, installs dependencies in a temporary sandbox, writes the profile (3.4) |
| profile | Changed | Records the items checked at install time; upgrades only add new items and never revoke approved ones (3.4) |
| Runner | Changed | Launches bwrap, generates mounts (Chapter 4), registers, cleans up; waits for in-flight commands when stopping a service (3.5) |
| Gateway | Minor change | Allows by domain, resolves DNS on the host, connects only to public addresses, logs blocked requests; translates inbound attachment paths (3.6, 4.4) |
| Exec bridge | New | Entry point for component commands in both modes (in Sandbox mode `send.js` also goes through it): picks the sandbox, sets the working directory, returns output (3.7) |
| Caddy | Unchanged | Forwards only registered inbound paths, delivered into the service sandbox through the gateway |

Three objects:

| Object | Produced by | Notes |
|---|---|---|
| Permission manifest | Component author | The `sandbox:` section of SKILL.md; only a request (3.3) |
| profile | Generated by Core, approved by the user | `~/zylos/sandbox/profiles/components/<component>.json`; the only input enforcement points use |
| Sandbox instance | Runner | A bwrap process tree launched according to the profile (bwrap: an isolation tool based on Linux namespaces, also used by Flatpak). A service-type component has one long-running service sandbox; dependency installs and hooks use temporary sandboxes |

### 3.2 Isolation

Each sandbox is a bwrap process tree: separate user, PID, network, IPC, and UTS namespaces, exiting together when the parent process exits; the root directory is read-only, and only the directories listed in Chapter 4 are writable. The network namespace has only a loopback interface, with no external routes and no DNS; the only way out is through the gateway (3.6).

### 3.3 Permission manifest

```
# lark's SKILL.md (excerpt)
bin:
  lark-cli: node_modules/@larksuite/cli/scripts/run.js   # installed with the component, not via npm -g
sandbox:                         # declares requested permissions when running in the sandbox
  persistent_home: true          # lark-cli keeps its user login in HOME
  env: [LARK_APP_ID, LARK_APP_SECRET]
  domains:
    - open.larksuite.com
    - "*.larksuite.com"          # to be completed after testing
  public_web:
    routes: [/lark/webhook]
```

| Field | Meaning | Enforcement point | Host mode |
|---|---|---|---|
| env | `.env` variables passed into the sandbox; all others are invisible | Runner | Not restricted |
| domains | Outbound domains; `*.example.com` is supported; a bare `*` is highlighted on the card | Gateway | Not restricted |
| dashboard_api | Dashboard APIs that may be called; per-channel APIs are limited to this component's channel. The Dashboard card asks for a second confirmation of sensitive and highly sensitive items; the CLI preview marks them `sensitive` and selects them by default, and `--yes` or `--approve` grants every item not removed with `--decline`; `terminal.control` is never granted | Gateway | Applied by the component's self-reported name; not a security boundary |
| persistent_home | `true` asks for a HOME (`/home/component`) kept across runs, stored in the component's data directory; by default HOME is memory-backed and lost when the sandbox exits (when it is turned on or off: below). Not a permission item, so it is not on the confirmation card | Runner | No effect |
| public_web.routes | Inbound paths, such as `/lark/webhook`; only registered paths are forwarded | Gateway + Caddy | Same as today |

When a component switches to sandbox mode, its managed Caddy route block includes a `# zylos-host-ports` comment with its Host ports. Keep this comment so Core can restore the ports on return to Host mode. With public web access disabled, the block may contain only this comment. For components switched to sandbox mode before this fix, switching back uses the manifest defaults. If an old public web socket block remains, Core prompts you to set custom ports again. If public web was disabled and the block was removed, Core uses the defaults silently.

In sandbox mode, public web requests use the port in this comment, or the manifest default when no port was recorded. If you change the component's listening port in sandbox mode, update the corresponding port number in the comment and restart the component.

The lark-cli npm package downloads native binaries from `github.com`, `objects.githubusercontent.com`, and `registry.npmmirror.com` in its postinstall; the temporary sandbox that installs dependencies allows only the npm registry Core provides and the domains approved in the profile (`host-gateway.js`). One of two approaches will be chosen in the lark component PR: declare these download domains in the manifest and allow them at install time; or bundle the binaries into the release package when the component is published.

- **Default install mode**: new components install on the Host by default (`sandbox_new_components_default` defaults to `false`). Setting `sandbox_new_components_default` to `true` (via `zylos config set sandbox_new_components_default true` or the Dashboard Settings toggle) makes Sandbox the default for eligible components. A component is eligible for Sandbox when the environment supports the sandbox, the component is service-type (SKILL.md has `lifecycle.service`), and it does not declare `provides` (providers always install on the Host). Services without a `sandbox` section and services declaring `sandbox.system_packages` are eligible for Sandbox and show a notice during preview/switch instead of being blocked. `zylos add` with no flags uses the default mode; `--host` forces Host, `--sandbox` forces Sandbox (with an error if the component is not eligible), and the two cannot be given together; when Sandbox is selected, `--yes` means accepting the permissions checked by default. The Dashboard host-to-sandbox switch uses the same eligibility check. If Sandbox is the default and the source fails Sandbox validation, `zylos add` stops and asks you to use `--host` to install on the Host (`--json` output reports `SANDBOX_SOURCE_INVALID`).
- **HOME is temporary by default**: declare `persistent_home: true` when the component, or a CLI it runs, keeps login state or config in HOME. Installing into the sandbox and switching to the sandbox turn it on when the manifest declares it (a switch also keeps it on if the owner already turned it on); an upgrade whose new version declares it turns it on, and an upgrade never turns it off. The owner can turn it on or off per component in the Dashboard (4.2).
- **Only the user can set**: extra mounted directories (4.6), cross-channel messaging, auto-upgrade. These are set in the Dashboard, not on the card.
- **What authors need to change**: put the CLI in `package.json` dependencies instead of `npm -g`; make install scripts non-interactive. Commands listed under `bin` in component docs do not change; a script the docs run by path is passed to exec as `/zylos/component/<path>` in Sandbox mode (7.2).

### 3.4 Install, upgrade, and profile

![](component-sandbox/fig08.svg)

*Figure 5. Steps ①–③ do not run component code; ④ installs dependencies inside a temporary sandbox that can only connect to the npm registry and the domains just approved in ③.*

The manifest and the profile are stored separately, following macOS: entitlements are the developer's declaration, and the TCC database records the user's authorization. The user can approve only part of the request, and can also allow domains outside the manifest. The installer writes only items that the manifest requests and the owner checked (`--decline` only accepts items in the manifest); items outside the manifest can only be added by the user. Items that have been approved are always kept on upgrade.

![](component-sandbox/fig09.svg)

*Figure 6. What happens to permission items on upgrade. Only new items need user confirmation; anything already approved is always kept.*

| When | Who | Behavior |
|---|---|---|
| Install | Installer | Writes the checked subset (current state: writes an empty profile) |
| Upgrade | Installer + user | Asks about new items; existing items (requested by the manifest or added by the user) are always kept, including those the new version no longer requests; the owner can remove them in the Dashboard. Until confirmed, the old version keeps running; auto-upgrade pauses the same way |
| Day to day | User (Dashboard) | Adjust permissions, allow blocked domains, add mounted directories |
| Host to sandbox | Installer + user | Same card as install; dependencies are reinstalled inside the sandbox, falling back to host on failure; HOME differs between modes, so login state kept in HOME is not carried over; lark and feishu set up their bot credentials again when the service starts, but a personal user login (for example `lark-cli auth login`) must be done again in a mode where you have not logged in before. "Move into sandbox" in the Dashboard keeps the per-item checkbox dialog and, once confirmed, goes through the same flow |

**If the service does not start after an upgrade.** A sandbox component upgrade or mode switch installs the new files first and restarts the service last. If that restart fails, the upgrade reports `restart_pending` and the sandbox gateway keeps retrying the restart. While it retries, `zylos upgrade --self` is refused with `COMPONENT_OPERATION_IN_PROGRESS`, naming the component and what it is waiting for, and upgrades of that component are also blocked until the restart record is cleared. At the first failure 10 or more minutes after the first one, the gateway stops retrying, tries to stop the service, alerts the owner (delivery is best effort) and then cleans up and clears the restart record; once the record is cleared, Core and component upgrades can be retried. The 10 minutes are counted from the first failure; once that time has been written to the restart record, a gateway restart does not reset it. This rule takes effect only when the running sandbox gateway comes from a Core version that includes it. An instance whose restart was already failing under an older gateway is not released by it, because that gateway keeps retrying and Core upgrades stay blocked. While Core upgrades are blocked, `zylos upgrade --self` mentions the 10 minutes only when the restart record already holds a first-failure time. If the alert says the service could not be stopped, check its state in PM2 first. While the service stays stopped, upgrading the component to a fixed version does not start it. To recover, check `pm2 logs <service>`, upgrade the component to a fixed version, then start the service with `pm2 start ~/zylos/pm2/ecosystem.config.cjs --only <service>`.

### 3.5 Runner and lifecycle

Each sandbox is started, registered, and cleaned up by one runner process (`runner.js`); there is no separate manager process. For a service sandbox, PM2 starts the runner and restarts it automatically on crash; temporary sandboxes are started by the installer on demand.

For each regular sandboxed service, Core handles startup alerts at most once per distinct error in 24 hours after delivery or a skip with operational alerts disabled. See [system alert destinations](status-notices.md#system-alert-destinations). A successful sandbox startup handshake resets that service's cooldowns.

![](component-sandbox/fig10.svg)

*Figure 7. This change: on pm2 stop / restart, first wait for running commands, up to 5 seconds (current state: killed immediately).*

| Situation | Handling |
|---|---|
| Upgrade | Block new runs → wait up to 5 seconds for in-flight sandboxes → force kill → if stopping cannot be confirmed within 5 seconds, the upgrade fails |
| Crash cleanup | When the gateway starts it scans run records: if the process still exists, re-register it; otherwise delete the socket directory and the record |
| Stopping the service (this change) | First wait ≤5 seconds for in-flight commands; the service sandbox gets an `exec.sock` entry point (from #2043) |

### 3.6 Gateway

HTTP requests in the sandbox go via the proxy variables to `127.0.0.1:18080`, and Dashboard requests to `:18765`; `entry.mjs` inside the sandbox forwards them over a unix socket to the host gateway. Connections that bypass the proxy cannot reach the network.

![](component-sandbox/fig11.svg)

*Figure 8. Corresponds to principle ⑤. Both checks happen on the host: the second one prevents an allowed domain from resolving to the internal network. Dashboard APIs are additionally allowed item by item per dashboard_api.*

The structure is the same as Anthropic's sandbox-runtime and Codex's managed proxy. Blocked requests are logged, and the user can allow them in the Dashboard (written to the profile, effective after the gateway reloads); internal and local addresses are only logged and can never be allowed. Prerequisite: #2065 (the gateway does not recognize `HTTPS_PROXY`). The gateway's other responsibility is inbound attachment path translation, see 4.4.

### 3.7 Exec bridge

One entry point for both modes; the agent always adds exec, regardless of install mode: Host mode runs the command directly on the host; Sandbox mode runs it inside that component's service sandbox. In both modes exec uses the shared directory as the working directory (4.3). For Host mode this is a behavior change: commands no longer run in the agent's current directory (7.10).

```
# No files
zylos component exec lark -- lark-cli calendar list --today

# Upload: put the file in share/lark/ first, then refer to it by filename only
cp ~/zylos/workspace/report.pdf ~/zylos/workspace/share/lark/
zylos component exec lark -- lark-cli drive +upload --file report.pdf

# Download: the output is written to share/lark/memo.pdf
zylos component exec lark -- lark-cli drive +download --file-token <token> --output memo.pdf
```

![](component-sandbox/fig12.svg)

*Figure 9. Commands only enter the running service sandbox; no new sandbox is started. Dependency installs and hooks use temporary sandboxes.*

| Scenario | Where it runs | Notes |
|---|---|---|
| Agent calls a component command, C4 sends a message (`send.js`) | Service sandbox | Shares login state, long-lived connections, and permissions; no startup cost |
| Installing dependencies, lifecycle hooks | Temporary sandbox | The service does not exist yet or is being replaced |
| Service restarting / stopped | No new sandbox is created | Wait until ready (≤10 seconds) / error; there is no `--fresh` |
| Several commands at once | Service sandbox | No limit, no queue; for resource limits see #2077 |

- **Not done**: paths in arguments are not recognized, nothing is copied in or out, commands are not rewritten.
- **Output**: the command's output and exit code are returned as-is and treated as data, not as instructions. Core's own messages are written to stderr on a separate line prefixed with `zylos-exec:`. In Sandbox mode, when a command exits with a non-zero code, one fixed hint line is appended: `zylos-exec: Put input files in <shared directory> and pass only their filenames.` The hint is not added for exit codes 69 and 75, which exec uses when it refuses or cannot start a command (a command that itself exits with 69 or 75 gets no hint either), or when the host-side service bridge child process (`service-exec.js`) that exec starts is itself ended by a signal. A command killed by a signal inside the sandbox reports 128 + the signal number and does get the hint. In Host mode, a command that exits nonzero, is ended by a signal, or cannot be started also gets a hint on stderr to put files in the shared directory and pass only their filenames. Core does not parse command output or judge why it failed.
- **Component commands in Sandbox mode**: if the command name is listed under `bin` in SKILL.md, exec maps it to that file inside the sandbox (`/zylos/component/<path>`) and runs it directly through its first line (shebang); exec makes the file executable first if needed. Other command names are looked up on the sandbox `PATH`.
- **Direct component commands**: Core generates an entry in its bin directory for valid commands declared by installed components in either mode. The entry checks the committed declarations before dispatch. If several components declare the name, the entry refuses to run and prints an explicit exec template for each provider without copying the arguments. Use `zylos component exec <name> -- <command>` to select a provider.
- **Bridge**: the service sandbox listens on its own `exec.sock` (0600, no cross-component access; from #2043). Commands from `zylos component exec` run in the shared directory; C4 sends (`send.js`) use the same socket and run in the component directory, `/zylos/component`.

### 3.8 Scheduled tasks

Components can declare periodic jobs in `SKILL.md`. Each schedule names a
current component `bin` entry, with optional fixed arguments and timeout.
Core owns these scheduler rows and reconciles them when an install or upgrade
commits. It removes them at uninstall. An upgrade preserves an owner's pause.

The job resolves its declaration at execution time and follows the current
component mode. It runs on the host in Host mode and inside the running service
in Sandbox mode. Install, upgrade and switch previews show the declarations
with the selected mode.

- `EXEC_UNAVAILABLE` covers refusals before the job starts, including missing
  declarations, unavailable commands and a service that cannot accept the run.
- `UPGRADE_IN_PROGRESS` covers a component lifecycle operation in progress.
- `COMMAND_FAILED` covers a nonzero exit or signal reported by the job.
- `RESULT_UNKNOWN` means execution disconnected before Core could confirm the
  exit. The next scheduled run proceeds at its normal time.

The scheduler records these failures in task history without retaining the
output tail or waking an agent.

When switching from Host to Sandbox, the preview lists matching legacy script
tasks for the owner to approve and pause. Matching is best-effort and checks
direct references to component code or data and calls to its declared command
names. Calls through a verified Core-generated command entry continue to run.
Preview does not resolve the scheduler's PATH. A running matching legacy task,
declared task or verified entry task blocks the switch. During a switch, Host
mode exec for the component returns 75.

Approve a fresh preview if a matching task is added or removed, or if its name,
command, or eligibility for pausing changes. Pending and running tasks both
count as eligible for pausing. Routine runs and rescheduling keep the approval
valid as long as those details match.

Inside a scheduler transaction, the switch verifies the approved tasks, records
the tasks that are now pending, and pauses them. A confirmed rollback resumes
only tasks still paused with the switch's timestamp. An owner edit in the same second
can share that timestamp, so a rollback can resume that task in Host mode.
After an interrupted switch, recovery applies the same rule once it confirms
the return to Host mode. If rollback is unclear or resuming the tasks fails,
the tasks stay paused and the switch failure notice lists their IDs. Core sends
the notice to the agent. Owner delivery follows the
[operational alert setting](status-notices.md#system-alert-destinations), which
defaults to off. Switching back to Host after a successful switch preserves
those pauses.


## 4 Files and Mounts

The sandbox is a filesystem built up from nothing: apart from the directories the runner explicitly mounts, there is nothing in it. So "what a component can touch" is decided entirely by the mount table, and "how the agent and a component exchange files" can only go through some directory in that table. This chapter lays out the table and the reasoning behind it.

### 4.1 Design principles

1. **Allowlist**: each mount states its source, path inside the sandbox, read-only or writable, why it is needed, and who writes to it. Anything not listed is not mounted.
2. **Code read-only, state writable**: a component cannot modify its own code (preventing persistence after compromise); only its own state directories are writable.
3. **Same layout as the host**: inside the sandbox `ZYLOS_DIR=/zylos`, and the component's own code and data appear at the same relative locations as on the host, so component code does not need to change.
4. **Exchange directory at the same path**: the directory the agent and a component use to exchange files has the same absolute path on the host and in the sandbox, so commands are word-for-word identical in both modes.
5. **Mount only this component's own**: other components, Core's data, and the rest of the workspace are never mounted.

### 4.2 What the sandbox can see (service sandbox)

![](component-sandbox/fig14.svg)

*Figure 10. Corresponds to principle ⑥. When a sandbox is destroyed only processes and /tmp are lost; code, dependencies, data, HOME, and the shared directory all remain in host directories.*

| Path in sandbox | Host source | Mode | Why | Who writes |
|---|---|---|---|---|
| `/usr` `/lib` `/lib64` `/bin` `/sbin` `/etc/ssl/certs` | Same path | Read-only | Run system programs and TLS | — |
| `/proc` `/dev` | Created by bwrap | — | Process info for this sandbox and basic devices | — |
| `/zylos/runtime/bin/node` | The Node used by Core | Read-only | Components and the entry script use the same Node | — |
| `/zylos/entry.mjs` (hook sandboxes also get `/zylos/hook-entry.mjs`) | Core's entry script | Read-only | Starts the service and commands inside the sandbox | — |
| `/zylos/component` | `~/zylos/.claude/skills/<component>/` | Read-only | Component code and dependencies. A symlink `/zylos/.claude/skills/<component>` also points to it | Only the installer (outside the sandbox) |
| `/zylos/data` | `~/zylos/components/<component>/` | Writable | The component's config, databases, logs, `media/`. A symlink `/zylos/components/<component>` also points to it | Component |
| `/home/component` | `~/zylos/components/<component>/sandbox-home/` | Writable | CLI login tokens, config, cache. Persistent when persistent HOME is on for the component (3.3); otherwise a memory-backed disk that is lost when the sandbox exits | Component |
| `~/zylos/workspace/share/<component>/` (original host path) | Same path | Writable | File exchange between the agent and the component (4.3); exec's working directory | Agent and component |
| `/tmp` | Memory-backed disk | Writable | Private temporary files, lost when the sandbox exits; a service sandbox's /tmp has the same lifetime as the service | Component |
| `/zylos/.claude/skills/comm-bridge/scripts/*` | Core's built-in C4 client | Read-only | Commands such as `c4-send` are replaced by the client inside the sandbox, sending and receiving through the gateway, only as this component | — |
| `/zylos/sock` | This sandbox's socket directory | Read-only | Unix sockets for reaching the gateway and the exec bridge (`exec.sock`) | Core |
| `/zylos/.env`, `/zylos/environment.json` | Generated by the runner from the profile | Read-only | Contains only approved variables; not the host's `.env` | Core |

Environment variables: the variables listed in `env`; the proxy variables `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` (and their lowercase forms), all pointing at the gateway, plus `NO_PROXY`/`no_proxy` (`localhost,127.0.0.1`) and `NODE_USE_ENV_PROXY=1`; `PATH`, `HOME=/home/component`, `ZYLOS_DIR=/zylos`, `ZYLOS_COMPONENT`, `ZYLOS_SKILL_DIR`, `ZYLOS_DATA_DIR`. Which approved `.env` variables a sandbox gets depends on what runs in it:

| What runs | Approved variables |
|---|---|
| Installing dependencies (npm install in the staging directory) | None |
| C4 hooks (hook scripts a component declares and the user approves, such as `session_start` and `before_send`; Core runs them) | None |
| The service, and commands run through exec | The approved variables as of when the service started |
| Lifecycle scripts (configure, post-install, pre-upgrade, post-upgrade, rollback, pre-uninstall) | The approved variables as of when the script starts |

When a sandbox starts, the runner takes each approved value from the host's `.env`, and falls back to the environment the runner itself inherited. A value missing from both is absent, for example one the user has not yet approved or filled in during a first install; scripts must handle a missing value. Commands run through exec share the service's values; a changed value takes effect after the service restarts.

**Why the layout matches the host**: component code commonly builds paths as `$ZYLOS_DIR/components/<component>/…` and `$ZYLOS_DIR/.claude/skills/<component>/…`. Inside the sandbox `ZYLOS_DIR` is set to `/zylos`, and two symlinks point these two paths at the code and data directories, so components do not need to change paths for the sandbox.

**HOME lives under the data directory**: this way login state travels with the component and is cleaned up together on uninstall; the cost is one extra `sandbox-home/` in the data directory, which the component can also see at `/zylos/data/sandbox-home` (same data, no extra permission). HOME is kept only when persistent HOME is on for the component (`persistentHome` in the profile; 3.3 says when it is turned on); otherwise it is a memory-backed disk that is lost when the sandbox exits, and no `sandbox-home/` is created.

### 4.3 Shared directory: file exchange between the agent and a component

![](component-sandbox/fig13.svg)

*Figure 11. Same path on the host and in the sandbox; exec uses it as the working directory. The command and the location of results are the same in both modes.*

**How it is mounted**: each component gets one `~/zylos/workspace/share/<component>/`, created by Core. In Sandbox mode it is mounted writable at its original host path into that component's sandbox, and only that component's own directory is mounted. This is a directory mount, so files the agent puts there later are visible immediately in the long-running service sandbox, without restarting the service.

**Why the same path**: the same command runs in both modes. In both modes exec sets the working directory to this directory, and the agent's command refers to files by filename only, so relative paths point to the same file on the host and in the sandbox. lark-cli only accepts relative paths under the current directory for sending images and files and for `--output`, which fits exactly.

**Why this approach** (alternatives in 8.1):

| Alternative | Why not |
|---|---|
| Mount the whole workspace | The component could read and write all working files |
| Recognize paths in arguments and copy in/out automatically | Requires guessing which argument is a file; every CLI has a different argument format, and a wrong guess fails silently |
| Separate `in/` and `out/` directories, with Core copying outputs out | More rules for the agent to remember, and commands differ between the two modes |

**Who can mount it**: Core adds this mount when it generates the sandbox arguments (`mounts.js`); it does not go through the extra mounts in the component profile, and components cannot request it. Extra mounts the user adds in the Dashboard cannot overlap it.

**Agent-side rule**: put files in `share/<component>/` and refer to them by filename only in the command; outputs are there too. For downloads, use a filename that does not already exist, or add `--overwrite` (lark-cli refuses to overwrite existing files by default). Files can be deleted after use; v1 adds no automatic cleanup. Uninstalling the component, even with `--purge`, does not delete `share/<component>/`, because it may hold the agent's own files; delete it by hand when no longer needed.

**If the directory is replaced**: the service sandbox mounts this directory when it starts, and its exec listener records the directory's identity (device and inode) at that point. Before each exec command, the listener checks the directory again. If it is missing or not a directory, has a different device or inode (for example, the agent or the user deleted and recreated `share/<component>/`), or has been deleted (zero links), exec refuses to run the command (exit code 69) and asks to restart the component service. After the restart, commands run in the current directory.

**Cost**: the component can write to this directory, so it can place symlinks in it; files put there remain readable by the long-running service sandbox. See 7.1 and 7.8.

### 4.4 Four file flows

| Direction | How | Who checks |
|---|---|---|
| Agent → component (e.g. upload) | The agent puts the file in `share/<component>/` and gives the filename in the command | The agent should not follow existing symlinks when writing; not enforced in v1 (7.1) |
| Component → agent (e.g. download) | The component writes the output in the working directory (i.e. `share/<component>/`), and the agent reads it at the same path | The agent should not follow symlinks when reading; not enforced in v1 (7.1) |
| External user → agent (inbound attachment) | The component saves received files to its own `media/`, and the attachment line at the end of the message contains the path inside the sandbox; the gateway translates it to the host path at `/c4/receive` | Gateway (see below) |
| Agent → external user (outbound attachment) | The agent runs `c4-send --attach <host path>`; Core validates it on the host, copies it to `components/<component>/.c4-outbound/<id>/`, and passes the in-sandbox path to the component's `send.js`; Core automatically cleans up staged copies about an hour after staging; if sending fails, Core tries to remove the affected copies immediately | Core (existing `c4-outbound-media.js`) |

**Inbound attachment translation** (new in v1): without it, the agent receives a sandbox path such as `/zylos/data/media/…`, which cannot be read on the host.

- Only this component's own two prefixes are translated: `/zylos/components/<component>/` and `/zylos/data/`.
- Only regular files under this component's `media/` are accepted: lstat + realpath on the host, no following symlinks, no hard links; if the real path is not under `media/`, it is not translated.
- Only attachment lines after the last `</current-message>` closing tag are translated, and only `---- file:` / `---- image:` entries (XML escaping supported). Channel components must put the user's text between `<current-message>` and `</current-message>` and the attachment lines after it, as the released telegram, feishu, and lark do. A message with no `</current-message>` tag is passed through unchanged: its attachment lines keep the sandbox path, which the agent cannot read on the host, and no error is reported. Content up to and including the last closing tag is left unchanged.
- The gateway replaces rejected attachment entries in that suffix with `---- attachment rejected: not a file in the component's media directory`.

**Outbound attachments** are already implemented on the basis that "directories a component can write are untrusted": source files can only be under the workspace, `/tmp`, and each component's `media/`, validated by real path, rejecting secret-like filenames and hard links; creating, writing, and deleting the staging directory are all done through directory descriptors without following symlinks (`O_NOFOLLOW`, `O_EXCL`). The only v1 change is that `send.js` now goes through the exec bridge into the service sandbox.

### 4.5 Not mounted

The host's `.env` (only approved variables are passed), memory, the C4 database, scheduler and Dashboard data, any part of the workspace other than `share/<component>/`, other components' code and data, user directories such as `~/.ssh`, and the Docker and PM2 sockets.

### 4.6 Other mount cases

- **Installing dependencies**: the temporary sandbox mounts only the staging directory (`~/zylos/.zylos/staging/…`, writable, used as the working directory); HOME and the npm cache live in /tmp; npm connects only to the registry Core provides and the domains approved in the profile; the data directory, HOME, and shared directory are not mounted, and no `.env` variables are given. After install the whole directory is renamed to become the code directory.
- **Lifecycle scripts** (configure, post-install, pre-upgrade, post-upgrade, rollback, pre-uninstall): temporary sandbox, same mounts as the service sandbox, and the approved variables as of when the script starts (4.2).
- **C4 hooks**: temporary sandbox, same mounts as the service sandbox, no `.env` variables.
- **Extra directories added by the user** (Dashboard; components cannot request them): mounted at the original host path; only canonical paths are accepted; writable mounts cannot overlap the component's code, Core's package directory, or `ZYLOS_DIR`; Core's control directories (comms, scheduler, Dashboard, sandbox, sockets, etc.), `~/.pm2`, `docker.sock`, and `/run/user/<uid>` can never be mounted. The instance `.env`, `~/zylos/.zylos` (which stores saved credentials), and runtime engine login directories (such as `~/.claude`, `~/.codex`, `~/.gemini`, and custom `CODEX_HOME` or `CLAUDE_CONFIG_DIR` locations) can never be mounted either, in either access mode, and neither can a directory that contains one of them.

### 4.7 Verification

These were open questions before implementation, and both have since been checked in real bwrap sandboxes:

- bwrap mounting a subdirectory under the workspace writable at its original host path (alongside the mounts under `/zylos`).
- exec setting the working directory to the shared directory inside the service sandbox; stdin forwarding.

Acceptance testing of the whole feature branch is still to be done before it merges into main.

## 5 Handling by Component Type

### 5.1 Service type: supported in v1

![](component-sandbox/fig03.svg)

*Figure 12. The same four paths on the left and right. The right side adds the exec bridge; the blue dashed line is the trust boundary.*

What each module does for service-type components: the author writes a `sandbox` permission section in SKILL.md (3.3); install confirms each item and installs dependencies in a temporary sandbox (3.4); agent commands and `send.js` go through the exec bridge into the service sandbox (3.7); files go through the shared directory (4.3); the gateway translates inbound attachment paths (4.4); the component-management skill states "always add exec when running component commands".

**lark as an example**:

![](component-sandbox/fig07.svg)

*Figure 13. Blue boxes are the three places where the user makes a decision: install, blocked, upgrade. In day-to-day use the user does not notice the sandbox.*

When installing in Sandbox mode (via `--sandbox` or with `sandbox_new_components_default` enabled), the install card checks every requested item by default; unchecked items are not written to the profile:

> Install lark 2.4.0　Install mode: ◉ Sandbox ○ Host
>
> ☑ Access open.larksuite.com, \*.larksuite.com<br>
> ☑ Read environment variables LARK_APP_ID, LARK_APP_SECRET<br>
> ☑ Read session groups of its own channel through the Dashboard (sensitive; the Dashboard card asks for a second confirmation)<br>
> ☑ Receive external requests: &lt;our domain&gt;/lark/webhook
>
> Once approved, the agent can also use these permissions through lark.

| Scenario | User side | System side |
|---|---|---|
| Login | Receives an authorization link, authorizes in the browser, then replies | The login command returns the link and exits; after authorization it runs once more to complete login; the token is stored in HOME, which lark keeps by declaring `persistent_home: true` |
| Day-to-day use | Just asks, e.g. "today's schedule" | The agent calls lark-cli via exec |
| Blocked at runtime | "lark is requesting access to open.feishu.cn. Allow?" | The gateway refuses and logs it; after consent it is written to the profile |
| Upgrade | Confirms only new permissions | The old version keeps running until confirmed; approved items are not revoked |

**Known problems**:

- **Direct invocation**: An agent command that resolves to a Core entry for a Sandbox component goes through exec into its service sandbox. Invoking a script by its host path, such as `node …/kb.js`, can still run it directly on the host. See 7.2.
- **Commands are unavailable when the service is not running**: if the service is stopped, it errors; while restarting, it waits ≤10 seconds; a long-running command hit by a restart or upgrade is interrupted after waiting 5 seconds.
- **Exceptions**: browser (needs system software installed) and recall (needs to write Claude settings files) stay on the host in v1.

### 5.2 Skill type: not supported in v1

|  | Host mode (current state) | Sandbox mode (desired effect) |
|---|---|---|
| Identity | Scripts run on the host as the agent | Run in that component's sandbox, permissions = profile |
| Files | Can read and write everything the agent can reach | Sees only its own code, data directory, and shared directory |
| Network | Unrestricted | Can only access approved domains |

v1 provides only Host mode; agent commands also go through exec and run directly on the host. Why Sandbox mode is not done: there is no Zylos interception point on the agent's execution path, so when the agent runs a script directly, Core has no way to step in.

![](component-sandbox/fig04.svg)

*Figure 14. Red line: bypasses the unified entry point and runs directly on the host. ①②③ are optional interception points.*

Of the products we surveyed, Claude Code, Codex, Cursor, OpenClaw, and Hermes do not isolate per skill; instead they put the agent's entire execution environment in a sandbox. Only approaches with one container per tool, such as [Docker MCP Toolkit](https://docs.docker.com/ai/mcp-catalog-and-toolkit/toolkit/) and [ToolHive](https://docs.stacklok.com/toolhive/guides-cli/custom-permissions), isolate per component. For how this could be supported later, see 7.3.

### 5.3 Docs-only type

No code, so the sandbox does not apply.

### 5.4 v1 scope and delivery

**Not in v1**: Sandbox mode for Skill type; hosted container environments; Core installing system software (browser and pptx stay on the host); CPU / memory limits (#2077); browser access to the internal network and the local machine; automatic migration of Host mode components.

**Core**:

1. Manifest: default install mode is Host by default (`sandbox_new_components_default` defaults to `false`; when `true`, eligible service components without `provides` default to Sandbox when supported); reserve `sandbox.system_packages` (shown as a notice during preview/switch); HOME temporary by default, and the manifest can declare `persistent_home`
2. Install: confirm each item, write the checked subset to the profile; a bare `*` gets a separate warning
3. Network: allow manifest domains when installing dependencies; a command to allow blocked domains
4. Upgrade: ask only about new items, never revoke approved ones; also list new permissions for Host mode components
5. Host to sandbox: validate by the same rules, confirm, reinstall dependencies, fall back on failure
6. Exec bridge: `zylos component exec` (both modes), the shared directory mount and working directory, waiting when stopping a service (depends on #2043)
7. Inbound attachment path translation (4.4)
8. `zylos list` shows each component's install mode, for people to check and for the agent to tell which components need the in-sandbox path for scripts run by path (7.2)

**Release gate (v1)**: every service-type component that has a `sandbox` section must run cleanly in the sandbox before release, with no exceptions. Currently these are telegram, lark, feishu, and openmax.

**Components**: lark, feishu, and wecom change their CLI to a dependency, write a manifest, and make install non-interactive (lark and feishu keep separate login state and need separate logins); pages adds its download domains; recall (needs to write Claude settings files), browser, and pptx (declare system software) stay on the host in v1, where domains are not restricted, so recall does not need to add domains; Skill-type components such as imagegen and notion do not change; everything else does not change.

![](component-sandbox/fig15.svg)

*Figure 15. All Core parts and #2043 are completed on the same development branch, merged into main together, and released once; service-type components that already have a `sandbox` section must all run in the sandbox before release.*

**To be tested** (verified in the component PRs): whether lark-cli can return only the login link; lark's long-lived connection domains; wecom QR-code login; temporary sandbox startup time.

## 6 Security Boundary

**Guarantees** (Sandbox mode components, for code running in the sandbox):

- Cannot access user files, secrets, memory, the chat database, or other components
- Can only connect to approved domains; the internal network, the local machine, and cloud metadata addresses are unreachable
- Cannot modify its own code or install global software
- What the agent can do through a component with `zylos component exec` does not exceed that component's profile (running its files directly on the host is not covered, 7.2)

**Not covered**:

- Abuse of approved permissions, such as sending data out through an allowed domain (7.7)
- Host mode components (Dashboard authorization is applied by the component's self-reported name and is not a security boundary, noted on the card), Skill-type components (7.3)
- The agent running component code directly without exec, including when the component's own docs lead it to; Dashboard running telegram's `scripts/topics.js` on the host (7.2)
- A component placing symlinks in a writable directory, which the agent follows and reads or writes host files through (7.1)
- Kernel or bwrap vulnerabilities (isolation level same as Flatpak); creating new namespaces inside the sandbox (7.6)
- Resource exhaustion (7.5)
- Prompt injection in command output (the agent treats it as data)

**General rule**: files written by a sandboxed component (shared directory, data directory, HOME) are always treated as untrusted. When Core reads or writes these locations it does not follow symlinks and does not accept hard links (outbound attachments and inbound translation are both implemented this way); for the agent's reads and writes this is not enforced in v1 and is a known risk (7.1).

## 7 Known Risks and Follow-up Approaches

Each item gives: the problem, the impact, possible approaches and their costs, and a recommendation. The v1 handling of each is decided; "Recommendation" is a future direction and not decided.

### 7.1 A component places symlinks in a writable directory

**Problem**: a component can write to the shared directory, the data directory (including `media/`), and HOME, so it can create a symlink in them pointing to a host file. Inside the sandbox the symlink cannot reach the host file (that path does not exist in the sandbox), but when the agent reads or writes the same path on the host, it follows the link.

**Impact**:

- **Read**: the component places `share/lark/memo.pdf → ~/zylos/memory/…`; when the agent reads the "download result" it actually reads the host file, and the content enters the agent's context. Sending it out needs a second step; C4 outbound attachments are validated by real path, so links pointing outside the workspace (such as memory) are blocked; links pointing to other files inside the workspace (such as `workspace/proj/…`) still have a real path inside the allowed range and are not blocked (`mediaSourceRoots` in `c4-outbound-media.js`).
- **Write** (more serious): the component places `share/lark/report.pdf → ~/.bashrc`; when the agent runs `cp report.pdf ~/zylos/workspace/share/lark/`, `cp` writes through the destination symlink and overwrites the host file.
- **Hard links** do not cause the same problem: a component can only create hard links to files it can see, and it cannot see host files (reasoning, not tested).

**Possible approaches**:

| Approach | How | What it blocks | Cost |
|---|---|---|---|
| a. Core scans | Before and after each exec, Core scans the shared directory and deletes symlinks and hard links | Component mistakes; links placed while the command runs | Cheap. A long-running service can place a link after the scan, so it does not stop a deliberate attack |
| b. Core reads and writes on the agent's behalf | The agent does not touch the shared directory directly; Core provides put / get instead (a separate command, or exec arguments), and reads and writes with `openat2(RESOLVE_BENEATH \| RESOLVE_NO_SYMLINKS)`, `O_NOFOLLOW \| O_EXCL` | Both read and write directions, reliably | The agent's rule changes from "put it in the directory" to "use a command to put / get"; commands can still be the same in both modes |
| c. Separate `in/` and `out/`, Core copies out | The component can only read `in/` and writes outputs to `out/`; Core safely copies them out to a host directory | Both read and write directions | More rules for the agent; evaluated before and dropped (4.3) |
| d. Separate system account + kernel symlink protection | The component and the exec bridge belong to a separate account; the shared directory is sticky and world-writable; Linux's `fs.protected_symlinks` prevents users from following symlinks created by other users in such directories (both reading and writing count as following); `fs.protected_regular` and `fs.protected_fifos` can also be enabled so the agent cannot open, with O_CREAT, regular files or FIFOs the component placed in advance | Blocked by the kernel; no rule change for the agent | Requires the hard boundary (7.2), with root launching the exec bridge under that account at every boot; not verified |

**v1**: known risk, not handled (decided).

**Recommendation**: to guard against mistakes, a can be done first; to guard against malicious components, b or d is needed. d and the hard boundary in 7.2 are the same piece of work and should be done together; if things need tightening before then, do b.

### 7.2 The agent runs a component directly without exec

**Problem**: the agent and components run under the same system account, so the agent can read component code and run it directly on the host without exec (by forgetting, or by being manipulated). The component itself can cause this: its own documentation can tell the agent to run one of its scripts by path. Code run this way has the agent's access, so for that run the sandbox does not apply.

A hand-written scheduler task that calls a component script directly has the
same access as a direct call by the agent. See [scheduled tasks](#38-scheduled-tasks)
for the switch check.

**Possible approaches**:

| Approach | What it blocks | Cost |
|---|---|---|
| Skill rules (v1): always use exec; for a Sandbox component's script run by path, pass the in-sandbox path `/zylos/component/<path>` (exec does not rewrite paths in arguments, 3.7) | Most normal cases | Core entries cover direct calls to declared names. Script-path calls rely on the agent following the rule |
| Pre-execution hook: detect commands that run sandboxed component code and rewrite them to exec or reject them. Core already hooks into Claude Code's and Codex's pre-execution hooks | Forgotten exec and simple manipulation | Pattern matching, so it can be bypassed with `bash -c`, copying the code elsewhere and running it, etc. |
| Separate system account: component code and the exec bridge belong to another account that the agent's account cannot read | Deliberate bypass | The exec bridge is long-running and started by root at boot; install, upgrade, uninstall, and service startup for sandboxed components all move into that process; needs support from the platform environment |

**v1**: known gap. The sandbox covers code the component runs itself: its service, lifecycle scripts and C4 hooks, dependency installation, and commands run through exec. The pre-execution hook is not planned: it catches mistakes and simple manipulation, but a component that wants to bypass it can.

Core does the same in one place: to name a Dashboard conversation after its Telegram topic, Dashboard runs the telegram component's `scripts/topics.js` on the host, also when telegram is in Sandbox mode (`skills/dashboard/src/lib/workbench/naming-input.js`). This is also a known v1 gap.

**Recommendation**: the separate system account is the fix; it needs platform support and should be done together with 7.1 d and the hosted container problem (7.4).

### 7.3 Skill-type components are not sandboxed

**Approach**: exec changes to run each command in a temporary sandbox, with permissions from the profile, a persistent HOME, and files via the shared directory; the exec bridge rewrites host paths of this component's directory in arguments to in-sandbox paths, so component docs do not need to change; a pre-execution hook (7.2, not planned) would be needed to catch commands that skip exec.

**Cost**: every command pays a sandbox startup cost (not measured); without the hook, it only protects against agents that follow the rules.

### 7.4 Hosted container environments cannot run bwrap

**Problem**: some hosted containers forbid mounting inside a user namespace and do not have bwrap installed, and the kernel has no Landlock to use instead.

**Approach**: the platform pre-installs bwrap and allows mounting inside unprivileged user namespaces. Where that is not possible, only Host mode install is available, and the card states why.

### 7.5 Resource exhaustion

v1 has timeouts only. Later, cgroups will limit CPU, memory, and process count (#2077).

### 7.6 Creating namespaces and mounts inside the sandbox

Claude Code and Codex use seccomp to block creating namespaces and mounts inside the sandbox; this design does not yet. A seccomp filter will be added later.

### 7.7 Abuse within the approved scope

A component can send out data it obtains through an allowed domain. Mitigations: keep manifest domains as narrow as possible, and highlight a bare `*` on the card; the gateway logs outbound requests for auditing. This cannot be solved at the root.

### 7.8 Files in the shared directory stay readable by the component

**Problem**: files placed in `share/<component>/` remain readable by the long-running service sandbox; they also take up disk space.

**Possible approaches**: the skill says "files can be deleted after use" (v1, decided); Core deletes the files put in for a given exec when it finishes (Core would need to know which files belong to that run); automatic time-based cleanup (e.g. 24 hours).

### 7.9 Inbound attachment replaced after translation

After the gateway checks the `media/` file and translates it to a host path, and before the agent reads it, the component can replace the file with a symlink. This is the same kind of problem as 7.1 with the same approaches; another approach is for the gateway to copy the file, at translation time, to a host directory the component cannot see (at the cost of extra disk space).

### 7.10 The working directory changes in Host mode

**Problem**: previously in Host mode, the agent ran component commands directly, and they ran in whatever directory the agent was in at the time (sessions usually start in `ZYLOS_DIR`, and the agent can change directory along the way). Now exec always switches to `share/<component>/`. Commands that use relative paths, or that act on the current directory by default, will behave differently in Host mode; commands that do not involve local files (checking the calendar, sending messages) are not affected. A component's long-running service has its directory set by pm2 and is not affected either.

**Decided**: both modes switch to `share/<component>/` (approach a). The agent remembers just one rule: put files meant for a component in `share/<component>/`, and refer to them by filename only in the command.

Whether absolute paths can be used instead depends on the specific command; it is not a general solution:

- lark-cli does not accept them: `--file` and `--output` must be relative paths inside the current directory; absolute paths and `../` that escapes the current directory are both rejected before any request is sent (tested on 1.0.81). So for lark, in either mode, files must go in `share/lark/`.
- For commands that accept absolute paths (such as doccraft's packaging script), Host mode can use `"$ZYLOS_DIR/…"`, which the agent's shell expands to a host path before handing it to exec. This does not work in Sandbox mode: inside the sandbox `ZYLOS_DIR=/zylos`, and the workspace outside the shared directory is not visible. Whether `ZYLOS_DIR` is always set in agent sessions is to be tested.

**Survey of existing components** (main branches of 36 components; only code and skill docs were searched, nothing was run command by command): there is no command that can only run in the calling directory and cannot be switched to using paths. Affected but usable under the rules above:

| Component | Impact | Follow-up |
|---|---|---|
| multica | `--*-file` and attachment uploads require the file to be under the current directory (unless `--allow-external-file` is added) | Putting the file in the shared directory is enough |
| lark-group-digest | The skill says to download images to `./digest-images/`, and the notification example reads and writes in the current directory | Change "current directory" in the skill to the shared directory |
| doccraft | The packaging script's `<page.html>` and `--root` are not found when given as relative paths | Use absolute paths in the skill |
| recall | `inspect` derives the session log location from the current directory by default, and falls back to the most recently active log if it finds none | Results are usually unchanged; the CLI has no argument to specify the log location, so pinning it exactly needs the component to add one |

**Approaches considered**:

| Approach | Why not |
|---|---|
| b. Components declare "do not switch directory" in the manifest | One more field, and components that declare it are written differently in the two modes; add it later if a command that only works in the calling directory turns up |
| c. Keep the calling directory in Host mode | Commands differ between the two modes, and the agent would need to distinguish by install mode |
| d. Switch to `ZYLOS_DIR` in both modes | The sandbox would need the shared directory mounted separately at `/zylos/workspace/share/<component>/`; outputs written to the current directory by default would be scattered in the `ZYLOS_DIR` root in Host mode, and would land inside the sandbox in Sandbox mode where the agent cannot get them |

### 7.11 Programs other components install on the host are not available in the sandbox

**Problem**: a sandboxed component sees only its own directories and what Core mounts in (4.2), so it cannot run programs that other components install on the host, such as `~/zylos/bin/transcribe` from voice-asr. A component that checks for such a program finds it missing and behaves as if the feature is not installed. Example: a sandboxed telegram cannot transcribe voice messages and asks the sender to send text instead.

**v1**: known limit. Components already installed in Host mode stay in Host mode on upgrade and are not affected; a user who needs voice transcription can switch the channel component back to Host mode in the Dashboard.

**Follow-up**: voice transcription for sandboxed components is tracked in #2240.

## 8 Trade-offs and Comparison

### 8.1 Trade-offs

| Choice | Alternatives | Rationale and cost |
|---|---|---|
| Commands enter the service sandbox | A new sandbox per command | Creating one requires detection, registration, and waiting until ready, and cannot use the service's long-lived connections. Cost: a service restart interrupts in-flight commands; commands are unavailable while the service is stopped |
| No restriction on commands | Command allowlist | An allowlist is costly to maintain and easy to bypass; the boundary is the profile |
| Allow by domain | By IP / port, or all-or-nothing | Authors only know domain names, and IPs change; all-or-nothing is too coarse |
| Per-component shared directory at the same path | Copy in/out per run; recognize paths in arguments; mount the whole workspace | The agent remembers just one rule, and commands are the same in both modes; the whole workspace would expose all working files. Cost: see 7.1, 7.8 |
| bwrap | gVisor, Firecracker, containers | Hosted environments are containers, with no KVM and no Docker; bwrap does not need root. Requires the host to allow mounting inside unprivileged user namespaces |
| Host by default (`sandbox_new_components_default` defaults to `false`; when `true`, eligible service components without `provides` default to Sandbox in supporting environments); already-installed components are not migrated automatically | A separate declaration field written by the author; sandbox by default for everything; automatic migration | Keeps new installs predictable on Host unless the owner opts in to Sandbox by default; eligible service components (including those without a `sandbox` section or with `system_packages`, shown with a notice) can still be installed in or switched to Sandbox; already-installed components are switched by the owner in the Dashboard |

### 8.2 Comparison

|  | Where declared | Approval | New permissions on upgrade | Network | Files | Isolation |
|---|---|---|---|---|---|---|
| Flatpak | finish-args | Flathub review + listed at install | Asked on the command line; GNOME Software holds the update | On / off | document portal | bwrap + seccomp |
| Snap | snapcraft.yaml plugs | Store review; sensitive interfaces are connected manually | Auto-connectable ones connect silently, others stay off | network interface on / off | home and other interfaces | AppArmor + seccomp |
| Chrome extensions | manifest.json | Store review + install prompt | Disabled until the user agrees | Per site | — | In-browser checks |
| Deno | Flags / deno.json | The person running it; prompt on first use | — | Host / port allowlist | --allow-read/write | Runtime checks |
| Claude Code | Settings file | User; prompt for new domains | — | No network + host proxy by domain | Current directory writable | bwrap + seccomp; docs say it is not a security boundary |
| Codex CLI | config.toml | Approval policy | — | No network by default; optional managed proxy (unix socket) | Workspace writable, .git read-only | bwrap + seccomp |
| This design | SKILL.md `sandbox:` | User confirms each item at install | Asks only about new items; old version runs until confirmed | No network + gateway by domain; blocked requests can be allowed | Per-component shared directory | bwrap + gateway |

Sources: [Flatpak](https://docs.flatpak.org/en/latest/sandbox-permissions.html) · [Snap](https://snapcraft.io/docs/explanation/interfaces/all-about-interfaces/) · [Chrome](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings) · [Deno](https://docs.deno.com/runtime/fundamentals/security/) · [Claude Code](https://code.claude.com/docs/en/sandboxing) · [sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime) · [Codex](https://github.com/openai/codex/blob/main/codex-rs/linux-sandbox/README.md)

## Appendix: Decisions Made

| Item | Decision | See |
|---|---|---|
| Default install mode | Host by default (`sandbox_new_components_default` defaults to `false`). When set to `true`, eligible service components (`lifecycle.service`, no `provides`) default to Sandbox when supported; services without a `sandbox` section or with `sandbox.system_packages` are eligible and show a notice. `zylos add` with no flags follows this; `--host` / `--sandbox` force a mode; when Sandbox is selected, `--yes` accepts the default permissions | 3.3 |
| Declaration field | None; service type (`lifecycle.service`) without `provides` determines eligibility, and a `sandbox` section declares permissions | 3.3 |
| Already-installed components | Not switched automatically even if they meet the conditions after upgrade; the Dashboard switch button becomes available and the owner switches | 3.4 |
| Command entry point | Both modes use `zylos component exec`, and the agent always adds it; Host mode runs directly; component docs do not change for commands listed under `bin`; a script run by path in Sandbox mode is passed as `/zylos/component/<path>` | 3.7, 7.2 |
| Agent running component files on the host | Known v1 gap, documented; no pre-execution hook; the fix is a separate system account, which needs platform support; Dashboard's telegram `topics.js` call is not changed in v1 | 7.2 |
| Where commands run | In the service sandbox; while the service is restarting / stopped, wait / error, no new sandbox, no `--fresh`; no limit and no queue for concurrent commands | 3.7 |
| Stopping the service | Wait ≤5 seconds for in-flight commands, then stop | 3.5 |
| File exchange | One `share/<component>/` per component, same path, used by exec as the working directory; arguments are not inspected, nothing is copied; no cleanup in v1 | 4.3 |
| Host mode working directory | Switches to `share/<component>/` like Sandbox mode, files go in the shared directory; no "do not switch directory" field | 7.10 |
| Inbound attachments | Fixed in v1: the gateway translates the path, accepting only regular files under this component's `media/` | 4.4 |
| HOME | Temporary by default; `persistent_home: true` in the manifest keeps it; upgrades only turn it on | 3.3, 4.2 |
| Permission manifest | One per component; each item confirmed at install, only new items asked on upgrade, everything approved (including items the user added) always kept; a bare `*` is highlighted | 3.4 |
| Supported scope | Only service-type components can be sandboxed, determined by Core from `lifecycle.service`; Skill type has Host mode only; hosted containers to be addressed later | 3.3, 5.4 |
| Release gate | Service-type components that already have a `sandbox` section (telegram, lark, feishu, openmax) must all run in the sandbox before release, with no exceptions | 5.4 |
| Release | All Core parts and #2043 are completed on the same development branch, merged into main together, and released once | 5.4 |
| Dashboard "Move into sandbox" | Keeps the per-item checkbox dialog; once confirmed, uses the same flow as host-to-sandbox | 3.4 |
| Symlinks | Known risk in v1; no scanning, no handling | 7.1 |
