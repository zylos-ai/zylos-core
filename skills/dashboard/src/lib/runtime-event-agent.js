// Keep the expression index and its queries in sync. Legacy metadata can be malformed.
export const EVENT_AGENT_ID = "COALESCE(CASE WHEN json_valid(metadata, 2) THEN json_extract(metadata, '$.agent_id') END, '')";
