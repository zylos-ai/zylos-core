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

Git sources use the highest stable `vX.Y.Z` tag by default; `--branch` selects a branch (also for repositories without tags), and `--beta` on upgrade includes prerelease tags. Retrieval uses the host's Git credential helper or SSH keys. The first contact records the SSH host key; a changed key is refused until you verify the server fingerprint and update the known-hosts entry.
