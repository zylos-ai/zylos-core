# Review and apply memory dreaming candidates

Follow [the shared candidate checks](dream-review-checks.md) for rules and
personality. Apply the candidates that pass and verify the writes using those
instructions. The configured automatic review authorizes these checked changes.

Use [the global rule cleanup checks](dream-rule-review.md#check-and-apply-global-rule-cleanup)
for any cleanup rows. Apply verified shortenings under the automatic setting.
For each duplicate or superseded row you recommend applying, use the
[`askOwnerVia` workflow](dream-rule-review.md#ask-the-owner) to get explicit owner
approval for that exact deletion before editing. This applies to deletions during
merges as well. If a shortening would delete a rule, skip the automatic edit and
request explicit owner approval before proceeding. If the material has no
`askOwnerVia` for a misclassified row, use `notifyOwnerVia` to contact the verified
owner privately, or Dashboard Origin if the destination cannot be used privately.
The approval requirement applies to each deletion. Continue automatic review for
the other eligible rows.

After review, if anything was written, send the owner a short plain-text
notification listing what was written and each destination. Use the material's
`notifyOwnerVia` channel and endpoint. If another session owns the destination,
request delivery through the comm-bridge skill. Use Dashboard Origin if the
configured destination is unavailable.
