# Install Workflow

## Minimum Core version

An installed Core release that supports the `engines.zylos` field checks the candidate component before installing dependencies or running lifecycle scripts. A declaration such as `engines: { zylos: ">=1.3.0" }` sets an inclusive SemVer lower bound.

- `CORE_VERSION_TOO_OLD` includes the required and installed versions. Run `zylos upgrade --self` before retrying.
- `INVALID_ENGINES_ZYLOS` means the manifest is unreadable or its engine declaration is invalid. Correct the component's `SKILL.md` or use a corrected release.
- `CORE_VERSION_UNREADABLE` means Core could not determine its installed version. Check that the Core installation is intact before retrying.

## Session Mode

When user asks to install a component:

**If component is already installed, inform user and suggest using upgrade instead.**

### Step 1. Preview the component and ask for approval

Start with a Host preview. It also reports the default installation mode.

    zylos add <component> --host --check --json

If `defaultMode` is `sandbox`, also preview the sandbox install:

    zylos add <component> --sandbox --check --json

Offer the sandbox as the default choice and Host as the alternative. If `defaultMode` is `host`, offer Host only. The `install.reason` field gives the reason the sandbox is unavailable.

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

Use the same preview, single approval card, and digest-based installation from Session Mode on channels that support cards. On plain-text channels, present the same information with numbered permission choices and identify the mode being offered or recommended. The user can reply with `add <name> confirm` to accept the mode and choices as presented, or explicitly confirm the mode and name the items to uncheck. Use the approved mode and permission IDs to run Step 2.

### Post-Install Actions

After the approved install succeeds, the JSON `skill` field tells you what to do:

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
