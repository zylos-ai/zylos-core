# Component lifecycle hooks

How `zylos upgrade <component>` and `zylos uninstall <component>` run the
lifecycle hooks a component declares under `lifecycle.hooks` in its SKILL.md.
This page is for component authors and maintainers. The agent-facing workflows
are in `skills/component-management/references/upgrade.md` and
`skills/component-management/references/uninstall.md`. C4 hooks are described
separately in [component-hooks.md](component-hooks.md).

The upgrade steps below apply to components that run on the host. For a
component that runs in the sandbox, `zylos upgrade` requests a sandbox upgrade
instead, which runs as a separate transaction and is not described here;
`zylos sandbox upgrade-status <component>` shows its progress.

If `zylos upgrade --self` reports `COMPONENT_UPGRADE_RECOVERY_REQUIRED`,
check the named component with `zylos sandbox upgrade-status <component>`.
Correct the failure reported by the sandbox gateway (for example, a service
that cannot start). The gateway retries recovery automatically. Leave the
upgrade and restart records in place and retry the Core upgrade after
recovery completes.

## Hook contract

The upgrade hooks receive no additional arguments or environment variables.
Components decide which data to back up, how to back it up, and how to restore
it.

`pre-upgrade` and `rollback` come from the release being installed: the CLI
reads their declarations and scripts from its staged copy and runs them with
that copy as the working directory. A hook first added in a release runs when
upgrading **to** that release. Editing the installed SKILL.md does not fix a
broken hook; publish a release whose hook works. The staged copy has no
dependencies installed, so these two hooks and their local imports may use only
Node.js built-in modules. `post-upgrade` runs from the installed files after
dependency installation and can use the component's dependencies.

## pre-upgrade

The CLI runs the staged release's `lifecycle.hooks.pre-upgrade` script after
stopping the service in step 1 and before taking the code snapshot in step 2. It
is still reported as step 0 (`pre_upgrade_hook`). If `pm2 stop` fails, step 1
continues only when PM2's process list shows no process with the service name or
shows every such process as `stopped`; an unreadable list or a process in any
other state (such as `online` or `errored`) fails step 1, and the hook does not
run. Step 1 also fails when it cannot read PM2's process list at the start and
the staged release declares `pre-upgrade` or `rollback`. If the script is
missing, escapes the skill directory, cannot start, or exits non-zero, the
upgrade aborts with `failedStep: 0` before any installed file is backed up or
replaced, and the CLI attempts to restart any service it stopped.

## rollback

When an upgrade fails after the code snapshot has been created, the CLI runs the
staged release's `lifecycle.hooks.rollback` script, if declared, and then
restores the old files and dependencies. The hook therefore sees the data as the
failed upgrade left it, and the restore runs even when the hook fails. The
service stays stopped during the hook. If the upgrade attempted to start the new
service, the CLI stops it first. If that `pm2 stop` fails, the CLI proceeds only
when PM2's process list shows no process with that name or shows every such
process as `stopped`; an unreadable list or a process in any other state (such
as `online` or `errored`) blocks recovery (`stop_upgraded_service`), and the CLI
runs neither the hook nor the restore.

An unconfirmed stop (`stop_upgraded_service`), a missing, invalid, or failing
hook (`rollback_hook`), or a failed restore (`restore_files`,
`restore_dependencies`) is recorded as a failed rollback step, and the CLI
leaves service restart to the operator. Because the old version's data may not
have been restored, the CLI then tries to keep the service stopped across a PM2
restart, recorded as a separate `keep_service_stopped` step that fails when this
does not succeed: it stops the service again, runs `pm2 save` once so PM2's
saved startup list `dump.pm2` records it as stopped, and reads `dump.pm2` back.
When `dump.pm2` holds no other service (for example, the failed start removed
the only PM2 service), it runs `pm2 save --force` instead, because plain
`pm2 save` skips an empty process list and would leave the old entry in place.
`pm2 save` first copies the previous list to `dump.pm2.bak`, which
`pm2 resurrect` reads only when `dump.pm2` is unreadable; that fallback may
still start the old version.

When every recovery step that applies succeeds (the hook if declared, the file
restore, and the dependency install if the component has a `package.json`), the
CLI restarts a service that was online or errored before the upgrade the same
way step 8 does (from the restored `ecosystem.config.cjs` when the component has
one) and runs `pm2 save`. A failed restart or save is recorded as
`restart_service`.

## post-upgrade and service restart

After the post-upgrade hook, step 8 (`start_service`) restarts a service that
was online or errored before the upgrade. When the component has an
`ecosystem.config.cjs`, the step removes the PM2 process with `pm2 delete` and
starts it again from that file, so a changed `script`, `cwd` or `args` takes
effect; if PM2 then lists no process with the service name (for example, the
file does not define it), the step fails and the upgrade rolls back. Without
that file, it runs `pm2 restart`. The CLI runs `pm2 save` only after the new
baseline is committed; a failed save is reported in `warnings`.

## pre-uninstall

The CLI runs the `pre-uninstall` hook before stopping services and removing
files. Components use it to clean up runtime resources such as PM2 processes,
PID files and connections. If the hook fails, the CLI warns and continues with
the uninstall.
