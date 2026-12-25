// Runtime event writers use ISO UTC timestamps. Keep the hour key and tool
// extraction shared by migration, live writes, retention and report queries.
export const SUMMARY_TYPES = "('post_tool_use', 'rotate_done')";
export const SUMMARY_HOUR = "substr(timestamp, 1, 13) || ':00:00.000Z'";
export const SUMMARY_TOOL = "CASE WHEN event_type = 'post_tool_use' THEN COALESCE(json_extract(metadata, '$.tool_name'), 'unknown') ELSE '' END";
export const SUMMARY_GROUP = "COALESCE(session_group, '')";

export const INVALIDATE_USAGE_SERIES = 'UPDATE usage_series_revision SET version = version + 1 WHERE id = 1';
