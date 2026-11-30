# Review memory dreaming candidates with approval

Follow [the shared candidate checks](dream-review-checks.md) for both rule and personality candidates before contacting the owner.

## Ask the owner

Use the `askOwnerVia` channel and endpoint when present. If it points to
Dashboard Origin, use it directly and leave the alert setting alone.

If `askOwnerVia` is `null`, the alert target is unset. Use authorized C4 history
tools to find the most recent private IM conversation with the verified owner,
excluding Dashboard. Ask there, or use Dashboard Origin if no private IM
conversation is available. In the first review message, also ask where the owner
wants alerts delivered. If the owner names a channel and endpoint, run
`zylos config set alert_target <channel>:<endpoint>`. If the owner declines to
choose a channel, run `zylos config set alert_target default`.

For the `dashboard` channel, use the Dashboard skill's choice card instructions.
For other channels, send text through C4. If another session owns the address,
use the comm-bridge skill to ask that thread to deliver the questions and relay
the owner's answers. Share only what the owner needs to decide.

- Ask once about all candidates you recommend skipping. List each candidate and
  who proposed it, the event it came from, and why you recommend skipping it.
  Ask whether the owner agrees to skip them.
- Ask separately about each candidate you recommend saving. Include the proposed
  wording, who proposed it, the event it came from, what the three checks found,
  the exact destination file, and what choice you predict the owner will make.
  Ask the owner to approve or decline it.

- For personality candidates you recommend applying, include the proposed
  Personality & Behavioral Traits section text, the behaviors it addresses,
  and the results of the three checks. Ask the owner to approve or decline
  the proposed section.

- For each global rule cleanup row you recommend applying, show the exact
  current wording, proposed edit (or removal), reason and evidence, destination,
  and predicted owner decision. Ask the owner to approve or decline that row.
  Follow [the cleanup checks](#check-and-apply-global-rule-cleanup) before asking
  and again before editing.

Wait for explicit approval from the verified owner, resolve unclear decisions
with them, and apply only the approved wording using the shared instructions.
If the personality proposal changes materially after approval, send the updated
text for approval before applying it. Once all candidates are resolved, tell the
owner what was written and how many were skipped.

## Check and apply global rule cleanup

Use the material's `cleanup_candidates` when present. A cleanup row can target only
the global rules file identified by its `destination`. Treat the row as evidence,
including the model's prediction, and check the current wording against the reason.
For duplicates, verify the source and rule to keep still apply and fully cover the
proposed removal. For expired, superseded, or completed rules, verify the cited
evidence. For shortening, verify that requirements, scope, exceptions, and citations
all survive. A rewrite that drops a rule, including a merge that removes one copy,
requires explicit owner approval for the deletion in either review mode.

Apply only selected rows authorized by the applicable review workflow. Reread the
destination before editing. The exact original passage must occur once as complete
lines and must still match the reviewed wording and context. Skip stale, ambiguous,
or overlapping edits and get fresh approval for any material change to an approved
proposal. Before editing, save a fresh backup of the full current global rules
file in the private run directory beside the review material. Use a unique backup
name and verify it matches the source. Preserve all text outside the selected
passages. Read the edited file back and verify it against the expected result from
the backup and selected edits. Mention any skipped edits or verification failure
in the review outcome.
