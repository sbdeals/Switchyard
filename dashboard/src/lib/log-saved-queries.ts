import { MAX_LOG_QUERY_LENGTH, parseLogQuery } from "./log-explorer";

export const LOG_PRESETS = [
  { label: "Errors", query: "@level:error" },
  { label: "5xx", query: "status:5xx" },
  { label: "Warnings", query: "@level:warn" },
];

export const MAX_SAVED_QUERIES = 8;

/** Saved filters are opt-in and project scoped. Never persist matching log lines. */
export function savedLogQueries(raw: string | null): string[] {
  if (!raw || raw.length > (6 * MAX_LOG_QUERY_LENGTH + 3) * MAX_SAVED_QUERIES + 1) return [];
  try {
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    const queries = new Set<string>();
    for (const value of data) {
      if (queries.size === MAX_SAVED_QUERIES) break;
      if (typeof value !== "string") continue;
      const query = value.trim();
      if (query && !LOG_PRESETS.some((preset) => preset.query === query) && !parseLogQuery(query).error) queries.add(query);
    }
    return [...queries];
  } catch {
    return [];
  }
}
