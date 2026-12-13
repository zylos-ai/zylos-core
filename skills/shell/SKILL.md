---
name: shell
description: CLI interactive mode channel. Delivers Claude responses to the zylos shell REPL via Unix socket.
user-invocable: false
---

# Shell Channel

Communication channel for `zylos shell` — the CLI interactive mode.

Reply with the `reply via` command given in each message, sending plain text on
stdin as for any C4 channel.
