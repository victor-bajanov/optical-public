// The digest the prepare/assemble characterisation pins per case (card G24):
// a sha256 over the whole captured output, plus a short readable excerpt so a
// red names what moved before the hash says that something did.

/** JSON with every object's keys sorted: the captured fields were compared
 *  with toStrictEqual (key order ignored), so the hash ignores it too. The
 *  wire problem is hashed as its own JSON string, key order included.
 *
 *  A task row's meeting_attendees (G18) is left out of the hash, so the hash
 *  is exactly G4's pre-extraction recording whatever posture the sync writes
 *  that field under (G22 gates it on GROUP_COST_MOVES_ENABLED). Whether rows
 *  carry it is pinned by the excerpt's meetingAttendeesOnRows instead. It is
 *  never in the wire problem. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => k !== "meeting_attendees")
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export interface Excerpt {
  window: { start: string; end: string; tz: string };
  weights: Record<string, number>;
  /** The solver problem's tasks, in order: id (a meeting by its event id),
   *  chunk count, and availability-window (mask) count or "-". */
  problemTasks: string[];
  /** Promoted meetings, by event id. */
  promoted: string[];
  meetingWarnings: string[];
  counts: { solverTasks: number; priorEvents: number; externalEvents: number; busyEvents: number; externalPinned: number };
  /** Whether any task row carries meeting_attendees (G18; G22 gates it). */
  meetingAttendeesOnRows: boolean;
}

export interface Digest {
  sha256: string;
  excerpt: Excerpt;
}

interface Row {
  id: string;
  source?: { kind?: string; external_id?: string };
  meeting_attendees?: unknown;
}

interface WireProblem {
  window: { start: string; end: string; tz: string };
  weights: Record<string, number>;
  tasks: Array<{ id: string; chunks?: unknown[]; availability_windows?: unknown[] }>;
  external_pinned: unknown[];
}

/** `captured` is the plain-JSON capture of PreparedProblem's fields;
 *  `problemJson` is JSON.stringify(prepared.problem). */
export async function digest(captured: Record<string, unknown>, problemJson: string): Promise<Digest> {
  const bytes = new TextEncoder().encode(`${canonical(captured)}\n${problemJson}`);
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const rows = captured.solverTasks as Row[];
  const label = new Map(rows.filter((r) => r.source?.kind === "meeting").map((r) => [r.id, r.source!.external_id!]));
  const name = (id: string): string => label.get(id) ?? id;
  const problem = JSON.parse(problemJson) as WireProblem;
  const len = (k: string): number => (captured[k] as unknown[]).length;
  return {
    sha256,
    excerpt: {
      window: problem.window,
      weights: problem.weights,
      problemTasks: problem.tasks.map(
        (t) => `${name(t.id)} chunks=${t.chunks?.length ?? 0} masks=${t.availability_windows?.length ?? "-"}`,
      ),
      promoted: (captured.promotedMeetingTaskIds as { set: string[] }).set.map(name),
      meetingWarnings: captured.meetingWarnings as string[],
      counts: {
        solverTasks: len("solverTasks"),
        priorEvents: len("priorEvents"),
        externalEvents: len("externalEvents"),
        busyEvents: len("busyEvents"),
        externalPinned: problem.external_pinned.length,
      },
      meetingAttendeesOnRows: rows.some((r) => r.meeting_attendees !== undefined),
    },
  };
}
