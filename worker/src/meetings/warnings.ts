// worker/src/meetings/warnings.ts
// The one builder of the must_include warning, shared by the resolve that
// emits it and the decision 37 redaction that rewrites its task title
// (diff/redact-snapshot.ts), so the two can't drift apart.

export const MUST_INCLUDE_DROPPED_CODE = "must_include_meeting_with_dropped_task";

const PREFIX = `${MUST_INCLUDE_DROPPED_CODE}: Task "`;
const SUFFIX = /^" \(priority (-?\d+(?:\.\d+)?)\) was dropped while a meeting was kept; re-prioritise or pin the meeting to release it\.$/;

export function mustIncludeDroppedWarning(title: string, priority: number): string {
  return `${PREFIX}${title}" (priority ${priority}) was dropped while a meeting was kept; re-prioritise or pin the meeting to release it.`;
}

/** The priority of a warning mustIncludeDroppedWarning built, or null when
 *  `w` is not one. The title may hold quotes, so the suffix is matched from
 *  the end. */
export function parseMustIncludeDroppedWarning(w: string): { priority: number } | null {
  if (!w.startsWith(PREFIX)) return null;
  const rest = w.slice(PREFIX.length);
  for (let i = rest.indexOf('"'); i >= 0; i = rest.indexOf('"', i + 1)) {
    const m = SUFFIX.exec(rest.slice(i));
    if (m) return { priority: Number(m[1]) };
  }
  return null;
}
