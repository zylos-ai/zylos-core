# Terminal delivery notifications

Terminal delivery failures leave the original conversation `failed`; they do
not replay it.

An error before the message is pasted into the session leaves it queued for
another delivery attempt, so do not treat it as a terminal failure. Only an
error after paste starts, or an interrupted delivery, can become terminal.

## Unconfirmed delivery alerts

Core waits five minutes after the final unconfirmed delivery failure before
checking for an attributable reply. A reply is an outbound message with the
same channel and full reply address, recorded at or after the last paste at
one-second precision. Failed sends and system notices do not qualify. A send
still in progress may qualify if the channel has yet to report a failure.

By default, Core alerts the owner if the message has a reply address and
Core finds no attributable reply or cannot complete the lookup. A missing
paste time is handled immediately as a user alert, even without a reply
address. Other terminal delivery failure reasons are also handled immediately.

Run `zylos config set ops_alerts_to_target true` to receive operational alerts
at your configured alert destination. This includes unconfirmed deliveries
that have an attributable reply or lack a reply address. Each audience has a
separate ten-minute cooldown per session group and failure reason. A Router
restart during the five-minute wait discards pending checks.

## Investigating an alert

1. Resolve an unclear short owner reply using
   [Short Replies to Owner Alerts](../SKILL.md#short-replies-to-owner-alerts).
   Agreement to investigate authorizes a read-only investigation.
2. Take the original conversation ID from the alert. Use existing
   [c4-db](c4-db.md) / [c4-fetch](c4-fetch.md) reads to inspect its message state
   and available failure reason. Fetch only this chat's relevant records;
   respect the documented content-projection rules for custom reads. For an
   exact ID, use:

   ```bash
   node ~/zylos/.claude/skills/comm-bridge/scripts/c4-fetch.js --begin ID --end ID --json
   ```

3. Find `session_launch_failed` events with that `conversation_id` in Router
   diagnostics (`$ZYLOS_DIR/comm-bridge/router-events.jsonl`, default
   `~/zylos/comm-bridge/router-events.jsonl`, including retained rotations).
   Compare the recorded phase, cause and timings. Missing retained evidence
   does not establish that delivery succeeded; report any unknown reason.
4. Explain the failure and available evidence to the owner. The original
   message remains failed even if the target is healthy now. Obtain an
   explicit decision before rerunning a task or notifying its original sender;
   never silently replay a message or change it back to pending.
