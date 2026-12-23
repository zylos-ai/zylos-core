# Install Workflow

## Session Mode

When user asks to install a component:

**If component is already installed, inform user and suggest using upgrade instead.**

### Step 1: Show Component Info and Confirm

```
Found <component> component:
- <name>@<version>: <description>

Proceed with installation?
```

### Step 2: Execute CLI Installation

After user confirms, run:
```bash
zylos add <component> --yes --json
```

The CLI handles: download, npm install, manifest generation, component registration.
The JSON output includes `skill` field with hooks, config schema, and service info.

### Step 3: Collect Configuration

Read the `skill.config` from the JSON output (or the installed SKILL.md).

**If no config.required AND no config.optional exists, skip to Step 4.**

For each required config item, ask user to provide the value:

```
Please provide API_KEY (Your API key):
```

For sensitive values, remind user it will be stored securely.

After collecting values:

- If `skill.hooks.configure` exists, pipe the collected values as stdin JSON to that hook:

```bash
printf '%s\n' '{"API_KEY":"value"}' | ZYLOS_COMPONENT=<component> ZYLOS_SKILL_DIR=~/zylos/.claude/skills/<component> ZYLOS_DATA_DIR=~/zylos/components/<component> node ~/zylos/.claude/skills/<component>/hooks/configure.js
```

- If the configure hook succeeds, continue.
- If the configure hook fails, clearly report the failure and continue the install flow. The component may need manual configuration before service start succeeds.
- If no configure hook exists, write collected values to `~/zylos/.env` for legacy components.

### Step 4: Set Up PATH for Bin Commands

If the JSON output includes `skill.bin` entries (component provides CLI commands), `~/zylos/bin` must be in PATH. Since each shell command runs in a separate process, **prefix all subsequent commands** that use component CLIs with the PATH export:

```bash
export PATH="$HOME/zylos/bin:$PATH" && <command>
```

### Step 5: Execute Post-Install Hook

If `skill.hooks.post-install` exists in the JSON output, run it. If Step 4 applied (component has bin), include the PATH prefix:

```bash
export PATH="$HOME/zylos/bin:$PATH" && node ~/zylos/.claude/skills/<component>/hooks/post-install.js
```

Set environment variables: `ZYLOS_COMPONENT`, `ZYLOS_SKILL_DIR`, `ZYLOS_DATA_DIR`.
If the hook fails, investigate and fix the issue.

### Step 6: Start Service and Guide User

1. If component has `skill.service`, start it: `pm2 start ecosystem.config.cjs` (or entry point) and verify health
2. If `skill.nextSteps` exists, execute it — see [Next Steps Handling](#next-steps-handling) below
3. Confirm successful installation

## C4 Mode

C4 install uses a two-step confirmation flow (same as upgrade/uninstall).

### Step 1: Preview Component Info

When user says "add \<name\>", run:
```bash
zylos add <name> --check --json
```

This resolves the target and outputs component info (name, version, description, type, repo) without installing. Show the info to the user and ask for confirmation.

### Step 2: Install After Confirmation

When user says "add \<name\> confirm", run:
```bash
zylos add <name> --json
```

### Post-Install Actions

After `zylos add <name> --json` succeeds, the JSON `skill` field tells you what to do:

1. **Bin PATH**: If `skill.bin` exists, prefix all subsequent commands with `export PATH="$HOME/zylos/bin:$PATH" && `.
2. **Config**: If `skill.config.required` exists, inform user which config values are needed. In C4 mode, user provides values via follow-up messages.
   - If `skill.hooks.configure` exists, pipe collected values as stdin JSON to the configure hook with `ZYLOS_COMPONENT`, `ZYLOS_SKILL_DIR`, and `ZYLOS_DATA_DIR` set.
   - If the configure hook fails, report the failure and continue; do not roll back the installation solely because configuration failed.
   - If no configure hook exists, write collected values to `~/zylos/.env` for backward compatibility.
3. **Hooks**: If `skill.hooks.post-install` exists, run it (with PATH prefix if step 1 applied).
4. **Service**: If `skill.service` exists, start it and verify.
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
