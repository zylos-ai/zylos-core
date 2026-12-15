# identity.md Format

## Purpose

The agent's role, principles, communication style, and stable habits.
Keep identity mappings and trust boundaries in `memory/references.md`.

## Loading

Always loaded at session start via SessionStart hook.

## Size Guideline

Use the [startup display budget](memory-budget.md): both character and estimated-token limits apply, with an audit warning at 80% of either. Passing the check guarantees the file fits the startup block. Over-limit files remain writable, but startup may display only a prefix.

## Updates

Update a description when it no longer matches reality. Replace the entire
section body and preserve the rest of the file. Keep dates and edit history
in the daily records and the reason and supporting evidence in those records
and the correction ledger.

## Sections

| Section | Content |
|---------|---------|
| `## Who I Am` | Name, whom the agent works for, and its core responsibilities in one or two sentences |
| `## Principles` | Boundaries and values that guide decisions |
| `## Communication Style` | Tone, language, length, and formatting for each channel |
| `## Personality & Behavioral Traits` | Stable habits of execution, verification, judgment, and collaboration |

Use the order shown above. See `examples/identity.md` for a full example.
Existing files can keep additional sections in place.

## Rules

Keep secrets out of the file. Write concise, actionable principles. Follow
the [dreaming review checks](dream-review-checks.md) for identity proposals.
