# Shell channel

This page describes how the `zylos shell` channel delivers messages, for
maintainers of `cli/commands/shell.js` and `skills/shell/scripts/send.js`. The
agent only needs the shell skill's `SKILL.md`: reply with the message's reply-via
command.

## How it works

1. `zylos shell` starts a readline REPL and a Unix domain socket server.
2. User input is sent to the agent via `c4-receive` (channel `shell`, endpoint
   the socket path).
3. The agent responds via `c4-send`, which invokes `scripts/send.js`.
4. `send.js` connects to the Unix socket and delivers the response to the REPL.
5. The REPL prints the response and prompts for the next input.

## Socket protocol

- The endpoint is the socket path inside a private session directory, such as
  `/tmp/zylos-shell-<suffix>/shell.sock`.
- `send.js` connects, writes the full message as UTF-8, then closes the
  connection.
- The REPL reassembles the message from socket data events.
