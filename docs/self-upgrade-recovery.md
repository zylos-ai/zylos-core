# Self-upgrade and recovery

`zylos upgrade --self` downloads the target package and hands installation to
its upgrade entry. This page describes how a self-upgrade protects the
installation and how to recover from a failed or interrupted one; it is written
for operators and maintainers. An already current installation does not
download or retry an upgrade.

## Upgrading from 0.9.x

Supported sources start at 0.9.3; older installations use
`zylos upgrade --self --branch release/0.9.3` to reach the fixed 0.9.3 bridge
first. Run `zylos --version` to verify Core 0.9.3, then rerun the original upgrade
command. Stable 0.9.3 and later sources, including 0.9.4, 0.9.5 and 0.9.6, are
supported; 0.9.3 prereleases are not. From 0.9.4–0.9.6, upgrade with
`zylos upgrade --self --version 1.0.0`.

The installed updater runs its preflight before the target release is
installed, so an older updater applies its own rules rather than the new
release's: it may reject additional user tables or columns that the target
release would accept. Retain complete backups and extension data while handling
such a rejection.

### Standalone Dashboard

Zylos 1.0 includes Dashboard in Core, so an installation that still has the
standalone `dashboard` component must uninstall it before upgrading from 0.9.x
to 1.0 or later. Its data is
retained and taken over by the Dashboard in Core.

1. Check `zylos --version` and `zylos list`. Only an installed `dashboard`
   component matters; retained Dashboard data without the installed component
   does not block the upgrade.
2. Explain to the user that Zylos 1.0 includes Dashboard and the standalone
   component must be uninstalled first, keeping its data.
3. Follow the component uninstall confirmation workflow, then run
   `zylos uninstall dashboard --yes`. Do not add `--purge`, and in a chat
   channel use `uninstall dashboard confirm`, not `purge`: purging deletes the
   data the Core Dashboard takes over.
4. Continue the requested Core upgrade.

Do not rely on an older CLI's `--check` to report this prerequisite. If the
standalone component is still installed, `zylos upgrade --self --yes` stops
before changing the installed package or data with `DASHBOARD_STILL_INSTALLED`
("Uninstall standalone Dashboard before upgrading."). Its `next` is "Run zylos
uninstall dashboard --yes while retaining its data before retrying the upgrade."
Uninstall the component as in steps 2–3, then rerun the same upgrade command.

## Terminal and JSON output

The CLI passes its `--json` choice as the optional boolean `jsonOutput` in the
schema-version-1 handoff to the downloaded entry. With `jsonOutput: false`,
success prints the source and target versions; failure prints `Error: <reason>`
to stderr. Both print `Next: <command>` when available. When recovery is required,
the output warns that upgrading is blocked, identifies a rollback reported as
incomplete, and supplies default recovery instructions if `next` is absent.
A leading newline separates the result from the changelog. Warnings remain on
stderr, with runtime warning codes omitted from human output. With `jsonOutput: true`, stdout contains exactly one
JSON result with the existing fields and no leading newline. Exit status remains
0 for success and 1 for failure.

Installed callers predating this preference (including the 0.9.4–0.9.6 bridges)
inherit stdout/stderr and judge success by exit status. They do not forward their
`--json` choice. An absent preference therefore preserves the original JSON
output byte for byte, including no leading newline, so existing agent consumers
can still parse the first upgrade. A manual upgrade from one of those callers
also shows JSON once; human output applies after the upgraded CLI is in use.
Conversely, a new CLI upgrading without `--json` (including with `--branch`) to
an older target package that does not recognize this preference still shows one
JSON result line from that target.

<a id="first-adoption"></a>

## Before installation

The updater refuses unresolved earlier transactions and requires standalone
Dashboard to be uninstalled while retaining its data. It checks database versions
and rejects databases newer than the target supports. Migration rehearsal runs
on isolated copies when needed, after the existing managed-service stop and
before snapshots and installation. A rehearsal failure uses pre-install recovery
to restore only services that were running before the attempt. Additional user tables and columns are supported;
schema collisions and undeclared changes fail the rehearsal.

A passed rehearsal is only an early warning. While services remain stopped, the
updater takes and verifies the authoritative snapshots and reruns the full
checks and migrations against the actual databases. Each database's migration
chain is atomic; if a later database fails, protected recovery restores all
three databases from the verified snapshots and compensates protected code. The
downloaded target must include rehearsal code, so a `--branch` target that
points at an older release fails rehearsal after the service stop, and
pre-install recovery restores the original service state. Rehearsal copies live
under the private `.backup/db/.rehearsal` directory (mode 0700), which a normal
exit or a worker timeout removes. The next upgrade removes that directory and
legacy `.rehearsal-*` copies after stopping services and before rehearsal; a
symlink, non-directory or wrong-owner entry blocks that cleanup. Formal snapshot
groups are unaffected.

Every attempt creates a private transaction under
`.backup/self-upgrade/<transactionId>/`, freezes recovery material, saves the
original package, stops managed services and known writers, and creates verified
snapshots before installation. New snapshots use format 3 and cover C4, scheduler
and Dashboard, including a missing entry when Dashboard has no database. Formats
1 and 2 retain their original Web Console entries for old recovery records.
A missing Dashboard database remains absent
until its owner's normal creation path. Matching schema versions skip migration
work but still require snapshots. Each database gets its own 600-second deadline
for each worker operation; timeout errors identify the database and active step
(check, copy or rehearsal). Dashboard stopped before the upgrade remains stopped;
completion distinguishes that state from a failed service restore and reports the
restore failure reason without a blanket instruction to run `zylos init`.

There is one protected transaction flow. On Linux, trusted process identity and
`flock` permit interrupted recovery. On macOS and restricted Linux, ordinary
failure compensation requires the original live controller; interruption requires
manual inspection. Missing takeover capabilities do not select a backup-only
installation path.

## Failure and forward repair

Before the durable compensation cutoff, installation or finalizer failure can
restore the original package, code and verified databases. Recovery validates
saved material, stops writers and confirms installer exit before
replacement. Ambiguous identities, damaged snapshots or unconfirmed exits retain
isolation and require operator handling. A failed upgrade remains a failure even
when compensation completes.

Before database compensation captures or moves any file, recovery checks that
no other process has a Core database, `-wal` or `-shm` open (`/proc` on Linux,
`lsof` on macOS). It waits up to 10 seconds; if a file is still open it stops
without touching anything and reports the IDs of the processes holding them.
Stop the related services, then run `zylos recovery resume`. Where nothing can be observed
(macOS without `lsof`), the journal records `databaseHolderCheck: unavailable`.

A connection that closes after the rescue copy was taken (it opened after the
check, or the check could not see it) is the last one: SQLite merges the
`-wal` into the main file and deletes `-wal` and `-shm`, whether or not that
connection wrote. Compensation then accepts the main file's new hash only when
the rescue captured a `-wal`, both sidecars are gone from their place and from
the displaced material, and a check that could actually run finds no other
process holding the database; it records
the hash as `merged` in the journal and moves that file aside. Once the main
file has moved, each recorded sidecar that is neither in place nor displaced
is recorded as `vanished`; one that reappears stops the rollback. The rescue
copies keep the failed generation and the snapshot is restored. A main
file that is missing, or changed while a sidecar remains, still stops the
rollback, as does any change to the snapshot or the packages.

After migration and runtime preparation, the finalizer records the compensation
cutoff before publishing shared settings and instructions. Failures after this
point require forward repair and never restore the old snapshot:

```sh
zylos upgrade --resume-finalize --status --json
zylos upgrade --resume-finalize --json
```

Forward repair continues recorded publication and finalization steps. Completed
steps are retained; conflicting user edits are reported without overwriting them.
Installers have individual timeouts, with no whole-command deadline. Results
report failed items, warnings, Dashboard readiness and session restart status.
Successful installation can still report degraded Dashboard readiness or require
a manual session restart.

## Session restart

A protected Core upgrade submits its own `restart_all` request to the session
supervisor in every session mode; agents must not submit another. An empty
group-run snapshot completes with `done_empty`. The router handles sessions on
a 0.x baseline separately.

## Status and interrupted recovery

```sh
zylos recovery status
zylos recovery resume
```

Status only reads recovery material. Startup checks and explicit recovery resume
may execute recovery. Use `zylos recovery resume` to continue an interrupted
transaction. If the normal command cannot load during maintenance, the stable
file-only entry remains available for read-only diagnosis:

```sh
node "$HOME/zylos/.zylos/upgrade/bootstrap.cjs" --root "$HOME/zylos" --status
```

Substitute the actual deployment root.

An upgrade interrupted while npm is replacing the package can leave no `zylos`
command at all. The same stable entry then continues recovery:

```sh
node "$HOME/zylos/.zylos/upgrade/bootstrap.cjs" --root "$HOME/zylos" --once
```

It resumes the single interrupted transaction like `zylos recovery resume` and
prints the JSON result; `"stage":"restored_complete"` means the original package,
code and data are back and services are running. Check `zylos --version`
afterwards.

A live controller prevents another from taking over. Data-ready transactions resume validation and preserve subsequent
business writes; verified terminal transactions retry only cleanup. Failed
validation after restored data-ready never replaces databases again.

Before replacing the package, npm moves the installed copy aside to a fixed
sibling of the package directory (`.zylos-` followed by eight characters derived
from that directory's path) and deletes it once the install succeeds. When the
installer is interrupted, the copy stays, and the next install fails with npm
`ENOTEMPTY`. After restoring the original package, recovery checks only that one
name for the package directory recorded in the transaction. It removes the
directory only when every entry in it is identical to the original package
saved by this transaction, so names of other packages, other installation
prefixes or similar names are never touched. Otherwise it leaves the directory
in place, finishes recovery and reports a warning with the path. Remove that
directory manually after checking it before upgrading again. The cleanup is
part of the recovery material frozen from the version being installed, so an
interrupted upgrade to a version without it still needs that manual removal.

Recovery steps run in a child process, followed by a fresh check of the recovery
materials. A failed child, incomplete cleanup or remaining active marker is a
failure. Startup and resume failures report an error code, the underlying reason
and the next action. Transactions past the compensation cutoff still require
`zylos upgrade --resume-finalize`, as described above.

The internal legacy recovery path remains for compatibility; removing it requires
a separate change after older interrupted transactions no longer need it. These
safeguards take effect when a subsequent upgrade deploys the new stable bootstrap
and its matching maintenance module. Installing a package does not rewrite an
already deployed bootstrap or a transaction's frozen recovery files and hashes.

## Retained material and limits

Successful terminal cleanup removes the saved `code/` copy only after service
verification and confirmed child exits. Journals, snapshots and rescue material
remain. Cleanup failures retain the active marker and a retry path. Unpublished
staging lives under `.backup/self-upgrade-staging/`; uncertain published
transactions require inspection rather than deletion.

After interruption without verified automatic takeover, preserve the admission,
journal, package and snapshots. An operator must establish that installers and
database writers have stopped before choosing restoration or retaining new data.
Do not remove a lock just because its PID is absent, or copy a SQLite main file
over an active database. Keep a separate copy before manual replacement.

The protocol controls managed services and known CLI writers, not arbitrary
external SQLite clients or owner-created lifecycle scripts. Node file and
directory synchronization is required; successful fsync is not physical
power-loss certification. Hashes detect inconsistent material but are not
signatures against an owner replacing all records coherently. Native macOS,
restricted Linux and cross-module deployment acceptance remain separate from
isolated fixture tests.
