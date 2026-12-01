# Git component sources

Use a non-GitHub HTTPS URL, an SSH URL, or Git's `git@host:path` form to add a
component directly from a Git server. GitHub HTTPS URLs continue to use the
GitHub source. Examples:

```sh
zylos add https://gitlab.example/org/zylos-demo.git
zylos add git@github.com:org/zylos-private.git
zylos add ssh://git@git.example/org/zylos-demo.git --branch main
zylos upgrade demo --check
zylos upgrade https://gitlab.example/org/zylos-demo.git --yes
```

Git sources use the highest stable `vX.Y.Z` tag by default. Use `--branch` to
select a branch explicitly, including for repositories without tags. Use
`--beta` on upgrade to include prerelease tags. Tags with build metadata, such
as `v1.2.3+build.1`, are excluded even with `--beta`. The component record stores
the Git address, the acquired ref, and its commit. Git source retrieval
bypasses GitHub upstream mirrors and uses the host's Git credential helper or
SSH keys.

If you cannot log in to the host, ask its agent to generate an SSH key there
and send you the public key to add as a deploy key. For HTTPS, configure an
appropriate credential helper on the host. First contact records an SSH host
key automatically. A changed key is refused until you verify the server
fingerprint and update the known-hosts entry.

Git installs trust the repository's integrity and do not perform an additional
SHA-256 archive check. Older Core versions can read the installation record,
but cannot use its Git address to upgrade the component. An older version
reports no configured repository when the name is absent from its registry.
Use a Git-source-aware Core for upgrades.
