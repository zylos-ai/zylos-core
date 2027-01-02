# Install Workflow

## Minimum Core version

An installed Core release that supports the `engines.zylos` field checks the candidate component before installing dependencies or running lifecycle scripts. A declaration such as `engines: { zylos: ">=1.3.0" }` sets an inclusive SemVer lower bound.

- `CORE_VERSION_TOO_OLD` includes the required and installed versions. Run `zylos upgrade --self` before retrying.
- `INVALID_ENGINES_ZYLOS` means the engine declaration is invalid. Correct the component's `SKILL.md` or use a corrected release.
- `CORE_VERSION_UNREADABLE` means Core could not determine its installed version. Check that the Core installation is intact before retrying.

## Session Mode

When user asks to install a component:

**If component is already installed, inform user and suggest using upgrade instead.**

### Step 1. Preview the component and ask for approval

Start with a Host preview. It also reports the default installation mode.

    zylos add <component> --host --check --json

If `install.sandboxAllowed` is `true`, also preview the sandbox install:

    zylos add <component> --sandbox --check --json

Offer both modes with `defaultMode` as the default choice (Host by default, or Sandbox when `sandbox_new_components_default` is enabled). If `install.sandboxAllowed` is `false`, offer Host only; the `install.reason` field gives the reason the sandbox is unavailable.

If the Sandbox preview returns `SANDBOX_SOURCE_INVALID`, offer only the Host installation option.

Show one approval card with the component name, version, source, installation mode, and permission choices for each mode offered. Show a third-party warning when `isThirdParty` is true. When `deliveredVia` is present, show its file path and the checksum status (**Verified** or **NOT VERIFIED**). Use each preview's `items` and default all selectable items to checked. Label Host Dashboard items with `hostDefault: true` as **Enabled by default** and lock them. Show Host items with `enforced: false` as unrestricted by the installer and omit checkboxes for them. Identify sensitive Dashboard actions and prominently flag a standalone wildcard `*` as access to all public domains. Include this sentence on the card.

> After approval, the agent can also use these permissions through this component.

Use the component, source flags, and installation mode from the confirmed card throughout the remaining steps.

### Step 2. Install the approved selection

If the user unchecks any item, repeat the preview with one `--decline <id>` per unchecked item. Use the new `approvalDigest`. Pass the same explicit mode (`--sandbox` or `--host`) and decline arguments when installing. For example, for a sandbox install with one domain declined:

```bash
zylos add <component> --sandbox --check --json --decline domain:b.com
zylos add <component> --sandbox --json --approve <approvalDigest> --decline domain:b.com
```

Use `--host` for Host mode. For example, `zylos add <component> --host --json --approve <approvalDigest>`. With all selectable items approved, use the digest from the original preview and omit `--decline`. If approval no longer matches the preview, repeat Step 1 to get approval for the new preview.

The CLI handles: download, npm install, manifest generation, component registration.
The JSON output includes `skill` field with hooks, config schema, and service info.

If dependency installation fails with `blockedDomains`, show the owner the listed
domains. Temporary allowances are unavailable during installation. Ask the
component maintainer to add missing domains to the manifest. If the manifest
already declares a domain the owner declined, explain the failed request and
ask the owner to review the permission on a fresh preview.

### Step 3: Collect Configuration

Read the `skill.config` from the JSON output (or the installed SKILL.md).

**If no config.required AND no config.optional exists, skip to Step 4.**

For each required config item, ask user to provide the value:

```
Please provide API_KEY (Your API key):
```

For sensitive values, remind user it will be stored securely.

If the install result has `setupRequired: true`, collect the listed values for the setup command in Step 5. Use the standard input examples in Step 5 and keep sensitive values out of command arguments and logs.

### Step 4: Run Component Commands

Core adds its bin directory to PATH when starting an agent session. Use `zylos component exec <name> -- <command>` to select the component explicitly. When multiple components declare a command name, a direct invocation lists the providers and the command template for each.

On older Core versions, add the bin directory to PATH if you need to invoke a Host CLI directly.

### Step 5: Complete Component Setup

When `setupRequired` is true, run the command from `next` once, with `--json` to get separate `configureResult` and `postInstallResult` fields:

```bash
# With configuration values (placeholder example)
printf '%s' '{"API_KEY":"<value>"}' | zylos component setup <name> --json

# Without configuration values
zylos component setup <name> --json < /dev/null
```

Replace `<name>` with the component name. Use the first example to send a JSON object with the values collected in Step 3. Supply actual secrets through a secure input source. Use the second example when there are no values to pass. Core runs the hooks in the component's current mode and writes legacy configuration values when the component has no configure hook. In this Core `.env` fallback, passing a nonempty value for an existing key replaces it. Core skips omitted keys and keys passed an empty or space-only value, preserving existing values and leaving missing keys unset. Values containing control characters still cause setup to report an error. If configuration fails, Core still runs the post-install hook. Report either failure before continuing to the service step. Running setup again reruns the hooks.

### Step 6: Start Service and Guide User

1. **Start the service.** If the install JSON has `skill.service`, get the service name from `skill.service.name` or the `service.name` field in `zylos info <name> --json`. Use `mode` from `zylos component setup <name> --json` or the `Installation` line from `zylos list` to check the installation mode.

   List the generated Core apps before starting a service.

   ```bash
   node -e '
     const { homedir } = require("node:os");
     const { apps } = require(homedir() + "/zylos/pm2/ecosystem.config.cjs");
     for (const app of apps) {
       console.log(app.name + "\t" + (app.env?.ZYLOS_COMPONENT ?? ""));
     }
   '
   ```

   The columns are the PM2 app name and the Host component name. The second column is empty for Sandbox apps.

   - **Sandbox component.** Find the service name in the first column. If it is missing, stop and report the error. If a PM2 process with that name already exists, run `pm2 delete <service>` before starting it from Core's ecosystem with `pm2 start ~/zylos/pm2/ecosystem.config.cjs --only <service>`. A Sandbox component's own ecosystem and entry script run it on the host, so always use the Core entry.
   - **Host component.** For every row whose second column matches the component name, use its first column as the service name and start that app from Core's ecosystem in the same way. Otherwise, use the component's own `ecosystem.config.cjs` or its declared entry script if it has no ecosystem file.
   - After starting, use `pm2 list` to confirm that each expected service name appears and is `online`, then verify service health. Report an error if a service is missing or fails to come online.

   These rules also apply when Next Steps or the component's own documentation tells you to start the service. Once the service is running from Core's entry, use `pm2 restart <service>` to restart it.
2. If `skill.nextSteps` exists, execute it — see [Next Steps Handling](#next-steps-handling) below
3. Confirm successful installation

## C4 Mode

Use the same preview, single approval card, and digest-based installation from Session Mode on channels that support cards. On plain-text channels, present the same information with numbered permission choices and identify the mode being offered or recommended. The user can reply with `add <name> confirm` to accept the mode and choices as presented, or explicitly confirm the mode and name the items to uncheck. Use the approved mode and permission IDs to run Step 2.

### Post-Install Actions

After the approved install succeeds, the JSON `skill` field tells you what to do:

1. **Component commands**: Use `zylos component exec <name> -- <command>` as described in [Step 4](#step-4-run-component-commands).
2. **Config**: If `awaitingConfiguration` is true, collect the values listed in `skill.config.required`.
3. **Setup**: If `setupRequired` is true, run the command from `next` once with `--json`. Use the [Step 5 examples](#step-5-complete-component-setup) for JSON on standard input or empty input from `/dev/null`. Report any failure from either hook. For staged installs where Core already ran setup, use the hook results included in `skill`.
4. **Service**: follow [Step 6](#step-6-start-service-and-guide-user).
5. **Next Steps**: If `skill.nextSteps` exists, execute it — see [Next Steps Handling](#next-steps-handling) below.
6. **SKILL.md**: If the component's SKILL.md has additional setup documentation beyond the frontmatter, read and follow it for any remaining configuration steps.

## Next Steps Handling

If `skill.nextSteps` is absent or empty, skip this section.

`skill.nextSteps` contains **actionable post-install instructions** that are part of the install flow. Do NOT collapse them into a single summary message. Read and execute each instruction in order:

- Instructions that provide information → present clearly to the user
- Instructions that require user input or decisions → ask the user and wait for their response before proceeding
- Instructions that direct config changes or service restarts → execute them

**Do NOT report installation as complete until all next-steps instructions have been addressed.**

## Inference providers

A host-installed component can declare inference in its `SKILL.md` frontmatter.

```yaml
provides:
  protocol: 1
  target: 127.0.0.1:3478
  capabilities: [infer]
```

Use a loopback target and implement the
[inference provider protocol](../../dashboard/docs/api.md#inference-capability-v1).
Components calling inference declare `infer.use` under `sandbox.dashboard_api`
in their `SKILL.md` frontmatter. To request a higher quota, use an
`action: infer.use` entry with `quota: { rpm, concurrency }` and supply both
values. The requested quota takes effect after the owner approves it. See the
[Dashboard inference API](../../dashboard/docs/api.md#inference-capability-v1)
for an example and the approval command.
