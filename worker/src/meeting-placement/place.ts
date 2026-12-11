// placeMeeting: the shared placement core (plan internal design notes
// internal-meeting-find.md, "Shared placement core", "Search" steps 2–6, D12).
// The find is its first caller; group-cost moves (D7 v2, plan internal design notes
// internal design notes) are the second, with subject
// `existing` and the organiser's in-flight problem in `prepared`. The result
// hands back every Optical person's weeks (`prepared`), so the next placement
// of the same resolve reads nobody twice.
//
//  1. Prepare each Optical participant's read-only weeks (or take the
//     caller's), every person at once; results are taken in request order.
//     A credential failure on an attendee degrades them to calendar-only
//     (M6 degradeOnCredentialError); any other error fails the find (the
//     first in participant order). Each attendee's provider calls are
//     reported to recordAttendeeRead (DG-C), which the handler wires to the
//     audit log.
//  2. The candidate grid (M7) over everyone's hard busy, in their own tz and
//     hours; shared meetings (D12) are freed on the attendee side unless
//     frozen (a cycle's back-edge, a limited organiser). An existing subject
//     (a group move) freezes every shared meeting but itself: the move moves
//     that one meeting, so any other meeting two participants share stays at
//     its live slot, busy for everyone (group-cost plan G-D19c). Freeing one
//     would offer its slot, which is its attendee's hard busy.
//  3. The objective-unit estimate and the top-K shortlist (M7). An existing
//     subject that may stay put always has its current start priced too
//     (beside the K, when the estimate would have cut it): a fit move must
//     beat staying (group-cost plan G-D4), and it can't beat a slot nobody
//     priced.
//  4. Leaves, wave by wave (organisers before their attendees), through
//     request.leafRunner only. The wall starts at entry, so the prepares
//     spend it too; each leaf gets what remains after them / nOptical,
//     whatever its wave. A slot infeasible for anyone leaves the set for everyone.
//     A leaf that read an attendee's calendar itself (the RPC runner ships no
//     prepared weeks) reports its calls to recordAttendeeRead too; the
//     runner's finish (the fan-out summary line) runs once after the waves.
//  5. The policy (M4) scores the surviving slots in sorted-subject order
//     (never the runner's order) and the options are ranked by (drops,
//     total). An estimate's drop is the person's least exact drop, so it
//     ties their best exact slot on the first key and never beats it.
// Reads no env of its own: limits, budgets, the policy and the runner come in
// on the request. Logs carry counts, never titles or addresses.
import type { Env } from "../env";
import { occurrenceKey, type PreparedProblem } from "../planning/prepare-problem";
import { floorToQuarter, fromLocalNaiveCompatible } from "../planning/datetime";
import type { BusinessHours, ContextConfig, LocalNaive, ObjectiveComponents } from "../planning/solver-contract";
import { log } from "../util/json-log";
import { meetingWidth } from "./bounds";
import { estimatePerson, shortlist as shortlistOf, type EstimatePersonInput } from "./estimate";
import { candidateGrid, findSharedMeetings, type BusyBlock, type GridParticipant, type PlacementSubject, type SharedMeeting } from "./grid";
import type { CandidatePricing, CandidateSource, LeafRunner, PersonLeafRequest, PersonPricing, PlacementBudget, SharedPin } from "./leaf-runner";
import { DEFAULT_LOG_TAG, degradeOnCredentialError, type CalendarOnlyParticipant, type CalendarOnlyReason, type OpticalParticipant, type Participant } from "./participants";
import { rankSlots, type GroupCostPolicy, type PersonTerms } from "./policy";
import { preparePersonWeeks, ZERO_COMPONENTS, type PriceDeps } from "./price";
import { weekMeetingSlot } from "./what-if";

const MINUTE_MS = 60_000;

export interface PlacementRequest {
  subject: PlacementSubject;
  durationMinutes: number;
  window: { start: string; end: string };
  /** Classified (M6 classifyParticipants): the requester first. */
  participants: Participant[];
  /** Weeks the caller already holds, by subject: used as-is, never
   *  re-prepared, no read and no recordAttendeeRead (a group move passes the
   *  organiser's in-flight problem, plus an earlier placement's
   *  PlacementResult.prepared). Never mutated. */
  prepared?: Map<string, PreparedProblem[]>;
  /** wallMs is the whole find's, from entry (the prepares spend it too);
   *  each leaf gets what remains after the prepares / nOptical. */
  budget: PlacementBudget;
  /** K, the shortlist size. */
  shortlist: number;
  minNoticeMinutes: number;
  policy: GroupCostPolicy;
  /** How leaves run (in-process or over RPC). Called once per wave. */
  leafRunner: LeafRunner;
  /** DG-C: called once per Optical attendee (never the requester) with the
   *  provider calls their prepare made on their credential. */
  recordAttendeeRead?: (attendeeSubject: string, calls: number) => Promise<void>;
  /** The prefix of the core's own log lines (`<tag>_attendee_degraded`,
   *  `<tag>_shared_cycle`): participants.ts DEFAULT_LOG_TAG, the find's, when
   *  absent; a group move passes its own. The leaves' lines take theirs from
   *  the runner (PriceDeps.logTag). */
  logTag?: string;
}

export type PlacementDeps = Pick<PriceDeps, "now" | "prepareWeeks" | "calendarFor">;

export interface PricedOpticalAttendee {
  email: string;
  kind: "optical";
  role: "requester" | "attendee";
  /** The person's whole pricing was certified (see PersonPricing). */
  certified: boolean;
  limited: boolean;
  /** exact or estimate (infeasible slots are never offered). */
  source: Exclude<CandidateSource, "infeasible">;
  /** Raw component deltas against their baseline week, their own units. */
  fit: number;
  churn: number;
  drop: number;
  delta: ObjectiveComponents;
  moved: number;
  dropped: number;
  /** n_p: the policy's normalised non-drop cost, in [0, 1]. */
  normalised: number;
  /** d_p: the policy's drop key, in units of their base drop penalty. */
  drops: number;
}

export interface PricedCalendarOnlyAttendee {
  email: string;
  kind: "calendar_only";
  reason: CalendarOnlyReason;
}

export type PricedAttendee = PricedOpticalAttendee | PricedCalendarOnlyAttendee;

export interface PricedSlot {
  start: string;
  end: string;
  /** The policy's first key (Σ d_p), smaller wins. */
  drops: number;
  /** The policy's second key (Σ n_p). */
  total: number;
  /** In participant order. */
  attendees: PricedAttendee[];
}

export interface PlacementResult {
  /** Every surviving shortlisted slot, best first. */
  options: PricedSlot[];
  /** Every Optical person's pricing was certified. */
  certified: boolean;
  /** Emails of participants priced with their meetings frozen. */
  limited: string[];
  degraded: { email: string; reason: "credential_unavailable" }[];
  /** Leaf waves that ran (D12: 2+ when an Optical organiser's shared meeting
   *  is priced before its Optical attendees; 0 when nothing was priced). */
  waves: number;
  /** Shared meetings accepted into the wave order (not frozen). */
  shared: number;
  /** Grid starts never priced: those outside the shortlist. The stay-put
   *  start, priced beside the shortlist, counts as priced. Empty options
   *  with untried > 0 mean only the shortlist failed, not that no common
   *  slot exists (G27). Internal: the find never ships it. Absent (a stub)
   *  reads as 0. */
  untried?: number;
  /** Every Optical participant's weeks as this placement used them, by
   *  subject: the caller's own (the same arrays) and the ones read here. A
   *  new map each call, shaped as PlacementRequest.prepared, so a caller that
   *  feeds it into its next placement causes no second read of these people.
   *  A person whose weeks are all past has an empty list; a degraded or
   *  calendar-only participant has no entry (a degraded one is tried again
   *  next time). The weeks cover THIS request's window (the local weeks it
   *  touches) and a `limited` person's were read with guests frozen: reuse
   *  them only for a window inside the same weeks. They hold titles: never
   *  serialise, log or ship them. */
  prepared: Map<string, PreparedProblem[]>;
}

interface OpticalPerson {
  p: OpticalParticipant;
  homeTz: string;
  weeks: PreparedProblem[];
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function localToIso(local: string, tz: string): string {
  return fromLocalNaiveCompatible(local as LocalNaive, tz);
}

function plusMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * MINUTE_MS).toISOString();
}

function hoursOf(person: OpticalPerson): BusinessHours | null {
  return person.weeks[0]?.problem.business_hours ?? null;
}

function meetingConfigOf(person: OpticalPerson): ContextConfig | undefined {
  return person.weeks[0]?.problem.contexts.find((c) => c.context === "meeting");
}

/** All owned meeting iCalUIDs a person organises (any row, frozen or not). */
function ownedUids(person: OpticalPerson): Set<string> {
  const out = new Set<string>();
  for (const w of person.weeks) for (const uid of w.meetingICalUIDs.values()) out.add(uid);
  return out;
}

/** Owned movable (promoted) meetings, with their current slots. */
function ownedMovable(person: OpticalPerson): BusyBlock[] {
  const out: BusyBlock[] = [];
  for (const w of person.weeks) {
    for (const t of w.problem.tasks) {
      const uid = w.meetingICalUIDs.get(t.id);
      if (uid === undefined) continue;
      // Each occurrence's own task, so a recurring series' occurrences never
      // share a slot.
      const slot = weekMeetingSlot(w, t);
      if (slot) out.push({ ...slot, iCalUID: uid });
    }
  }
  return out;
}

/** Hard busy: the per-event external blocks plus pinned tasks. */
function hardBusy(person: OpticalPerson): BusyBlock[] {
  const out: BusyBlock[] = [];
  for (const w of person.weeks) {
    for (const b of w.busyEvents) out.push({ start: b.start, end: b.end, ...(b.iCalUID !== undefined ? { iCalUID: b.iCalUID } : {}) });
    for (const t of w.problem.tasks) {
      if (!t.pinned_at) continue;
      const start = localToIso(t.pinned_at, w.problem.window.tz);
      const minutes = t.chunks.reduce((n, c) => n + c.duration_minutes, 0);
      out.push({ start, end: plusMinutes(start, minutes) });
    }
  }
  return out;
}

function estimateInput(person: OpticalPerson, exclude: ReadonlySet<string>, subject: PlacementSubject): EstimatePersonInput {
  const meeting = meetingConfigOf(person);
  const weeks = person.weeks;
  if (!meeting || weeks.length === 0) return { key: person.p.subject, kind: "calendar_only" };
  const movable: { start: string; end: string; churnMultiplier: number }[] = [];
  const meetings: { start: string; end: string }[] = [];
  for (const w of weeks) {
    const tz = w.problem.window.tz;
    for (const t of w.problem.tasks) {
      const uid = w.meetingICalUIDs.get(t.id);
      if (uid !== undefined && exclude.has(uid)) continue;
      if (t.pinned_at) continue;
      const duration = new Map(t.chunks.map((c) => [c.chunk_id, c.duration_minutes]));
      for (const pp of t.previous_placement) {
        const start = localToIso(pp.start, tz);
        const block = { start, end: plusMinutes(start, duration.get(pp.chunk_id) ?? 15) };
        movable.push({ ...block, churnMultiplier: t.churn_multiplier ?? 1 });
        if (t.context === "meeting") meetings.push(block);
      }
    }
    for (const b of w.busyEvents) {
      if (b.iCalUID !== undefined && exclude.has(b.iCalUID)) continue;
      meetings.push({ start: b.start, end: b.end });
    }
  }
  // The existing subject's organiser is charged its move, as pricePerson
  // charges them (isOrganiser; multiplier: the subject's, else its task's, else 1).
  let subjectMove: { start: string; churnMultiplier: number } | undefined;
  if (subject.kind === "existing") {
    const week = weeks.find((w) => [...w.meetingICalUIDs.values()].includes(subject.iCalUID));
    if (week !== undefined) {
      const own = week.problem.tasks.find((t) => week.meetingICalUIDs.get(t.id) === subject.iCalUID);
      const given = subject.churnMultiplier;
      const churnMultiplier = typeof given === "number" && Number.isFinite(given) && given >= 0 ? given : own?.churn_multiplier ?? 1;
      subjectMove = { start: floorToQuarter(subject.currentStart), churnMultiplier };
    }
  }
  return {
    key: person.p.subject,
    kind: "optical",
    tz: person.homeTz,
    meeting,
    weights: weeks[0]!.problem.weights,
    movable,
    meetings,
    ...(subjectMove ? { subjectMove } : {}),
  };
}

/** D12: accept shared meetings in (organiser, iCalUID) order unless one would
 *  close a cycle; such a back-edge meeting is frozen. Deterministic. */
function acyclicShared(shared: SharedMeeting[]): { accepted: SharedMeeting[]; frozen: SharedMeeting[] } {
  const ordered = [...shared].sort((a, b) => cmp(a.organiser, b.organiser) || cmp(a.iCalUID, b.iCalUID));
  const edges = new Map<string, Set<string>>();
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n === to) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      for (const m of edges.get(n) ?? []) stack.push(m);
    }
    return false;
  };
  const accepted: SharedMeeting[] = [];
  const frozen: SharedMeeting[] = [];
  for (const m of ordered) {
    if (m.attendees.some((a) => reaches(a, m.organiser))) {
      frozen.push(m);
      continue;
    }
    let out = edges.get(m.organiser);
    if (!out) edges.set(m.organiser, (out = new Set()));
    for (const a of m.attendees) out.add(a);
    accepted.push(m);
  }
  return { accepted, frozen };
}

/** Wave index per subject: 0 with no incoming edge, else 1 + the deepest
 *  organiser it attends for. */
function wavesOf(subjects: string[], accepted: SharedMeeting[]): Map<string, number> {
  const organisersOf = new Map<string, Set<string>>();
  for (const m of accepted) {
    for (const a of m.attendees) {
      let s = organisersOf.get(a);
      if (!s) organisersOf.set(a, (s = new Set()));
      s.add(m.organiser);
    }
  }
  const wave = new Map<string, number>();
  const depth = (s: string): number => {
    const known = wave.get(s);
    if (known !== undefined) return known;
    let d = 0;
    for (const o of organisersOf.get(s) ?? []) d = Math.max(d, depth(o) + 1);
    wave.set(s, d);
    return d;
  };
  for (const s of subjects) depth(s);
  return wave;
}

export async function placeMeeting(env: Env, req: PlacementRequest, deps: PlacementDeps = {}): Promise<PlacementResult> {
  const now = deps.now ?? Date.now;
  const nowMs = now();
  // The whole find's wall starts here: the prepares' provider reads spend it
  // too, and the leaves share what remains.
  const deadline = nowMs + req.budget.wallMs;

  // 1. Prepare (or take) each Optical participant's weeks; degrade on a
  //    credential failure. Every person's prepare starts at once (each
  //    person's own weeks stay sequential inside prepareWeeks), so the reads
  //    spend the wall once rather than once per person. The results are then
  //    taken in request order, so the participant order, the degraded order
  //    and the audit rows don't depend on which read answered first.
  /** The person's weeks and the provider calls made reading them (0 when
   *  the caller supplied them). */
  const prepare = async (p: OpticalParticipant): Promise<{ person: OpticalPerson; calls: number }> => {
    const supplied = req.prepared?.get(p.subject);
    if (supplied !== undefined) return { person: { p, homeTz: supplied[0]?.homeTz ?? "UTC", weeks: supplied }, calls: 0 };
    const r = await preparePersonWeeks(env, p, req.window, deps);
    return { person: { p, homeTz: r.homeTz, weeks: r.weeks }, calls: r.calls };
  };
  const settled = await Promise.allSettled(req.participants.map((p) => (p.kind === "optical" ? prepare(p) : Promise.resolve(null))));
  const participants: Participant[] = [];
  const optical = new Map<string, OpticalPerson>();
  const degraded: PlacementResult["degraded"] = [];
  // The first failure that doesn't degrade (any non-credential error, or the
  // requester's), thrown only after every successful prepare's reads are
  // recorded: those reads happened whatever a later person did.
  let failure: { err: unknown } | null = null;
  for (const [i, p] of req.participants.entries()) {
    if (p.kind !== "optical") {
      participants.push(p);
      continue;
    }
    const s = settled[i]!;
    try {
      if (s.status === "rejected") throw s.reason;
      const { person, calls } = s.value!;
      if (p.role === "attendee" && calls > 0) await req.recordAttendeeRead?.(p.subject, calls);
      optical.set(p.subject, person);
      participants.push(p);
    } catch (err) {
      let c: CalendarOnlyParticipant;
      try {
        c = degradeOnCredentialError(p, err, req.logTag);
      } catch (fatal) {
        failure ??= { err: fatal };
        continue;
      }
      degraded.push({ email: p.email, reason: "credential_unavailable" });
      participants.push(c);
    }
  }
  if (failure) throw failure.err;
  // The weeks handed back for the caller's next placement, in participant order.
  const prepared = new Map([...optical].map(([s, x]) => [s, x.weeks]));
  const requester = [...optical.values()].find((x) => x.p.role === "requester");
  if (!requester) throw new Error("placeMeeting: the requester must be an Optical participant");
  const limited = [...optical.values()].filter((x) => x.p.limited).map((x) => x.p.email);
  const sorted = [...optical.values()].sort((a, b) => cmp(a.p.subject, b.p.subject));
  const nOptical = sorted.length;
  // The existing subject, named on the request by iCalUID + current start,
  // matched everywhere by its occurrence key (prepared weeks key every
  // event that way: one series iCalUID covers every Google occurrence).
  const subject: PlacementSubject =
    req.subject.kind === "existing"
      ? { ...req.subject, iCalUID: occurrenceKey(req.subject.iCalUID, req.subject.currentStart) ?? req.subject.iCalUID }
      : req.subject;
  const subjectUid = subject.kind === "existing" ? subject.iCalUID : null;

  // 2. The grid, with D12's shared meetings.
  const grid: GridParticipant[] = participants.map((p) => {
    if (p.kind === "calendar_only") return { key: p.email, kind: "calendar_only", busy: p.busy.map((b) => ({ start: b.start, end: b.end })) };
    const person = optical.get(p.subject)!;
    return {
      key: p.subject,
      kind: "optical",
      tz: person.homeTz,
      hours: hoursOf(person),
      busy: hardBusy(person),
      ownedMovable: ownedMovable(person),
    };
  });
  const frozenShared = new Set<string>();
  for (const x of sorted) if (x.p.limited) for (const uid of ownedUids(x)) frozenShared.add(uid);
  const shared = findSharedMeetings(grid).filter((m) => m.iCalUID !== subjectUid && !frozenShared.has(m.iCalUID));
  // A new meeting (the find): D12, with a cycle's back-edge frozen. An
  // existing one (a group move): every other shared meeting is frozen, on the
  // back-edge's own path (busy for its attendees, held at its slot in its
  // organiser's what-ifs), so there is one wave and no landing.
  const movesSubjectOnly = subject.kind === "existing";
  const { accepted, frozen } = movesSubjectOnly ? { accepted: [], frozen: shared } : acyclicShared(shared);
  if (!movesSubjectOnly && frozen.length > 0) log(`${req.logTag ?? DEFAULT_LOG_TAG}_shared_cycle`, { count: frozen.length });
  for (const m of frozen) frozenShared.add(m.iCalUID);

  const starts = candidateGrid({
    subject,
    window: req.window,
    durationMinutes: req.durationMinutes,
    nowMs,
    minNoticeMinutes: req.minNoticeMinutes,
    requester: { tz: requester.homeTz, hours: hoursOf(requester) },
    participants: grid,
    frozenShared,
  });

  let wavesRun = 0;
  let untried = 0;
  const result = (options: PricedSlot[], certified: boolean): PlacementResult =>
    ({ options, certified, limited, degraded, waves: wavesRun, shared: accepted.length, untried, prepared });
  if (starts.length === 0) return result([], true);

  // 3. Estimates and the shortlist.
  const frozenOwnedOf = (s: string) => frozen.filter((m) => m.organiser === s).map((m) => m.iCalUID);
  const estimateExclude = (s: string) => new Set([...(subjectUid === null ? [] : [subjectUid]), ...frozenOwnedOf(s)]);
  const inputs = new Map(sorted.map((x) => [x.p.subject, estimateInput(x, estimateExclude(x.p.subject), subject)]));
  const perPersonEstimates = new Map<string, Map<string, ReturnType<typeof estimatePerson>>>();
  for (const [s, input] of inputs) {
    perPersonEstimates.set(s, new Map(starts.map((st) => [st, estimatePerson(input, st, req.durationMinutes)])));
  }
  const totals = starts.map((st) => {
    const perPerson: Record<string, number> = {};
    let total = 0;
    for (const [s, m] of perPersonEstimates) {
      const v = m.get(st)!.total;
      perPerson[s] = v;
      total += v;
    }
    return { start: st, total, perPerson };
  });
  const shortlisted = shortlistOf(totals, req.shortlist, requester.homeTz).map((c) => c.start);
  // The stay-put start is priced whatever its estimate (G-D4), matched by
  // instant as the grid offered it.
  if (subject.kind === "existing" && subject.stayPut !== false) {
    const currentMs = Date.parse(subject.currentStart);
    const stay = starts.find((s) => Date.parse(s) === currentMs);
    if (stay !== undefined && !shortlisted.includes(stay)) shortlisted.push(stay);
  }
  untried = starts.length - shortlisted.length;

  // 4. Leaves, wave by wave.
  const wave = wavesOf(sorted.map((x) => x.p.subject), accepted);
  const nWaves = Math.max(0, ...wave.values()) + 1;
  const leafBudget: PlacementBudget = { ...req.budget, wallMs: Math.max(0, deadline - now()) / nOptical };
  const active = new Set(shortlisted);
  const pricing = new Map<string, PersonPricing>();
  const candidateOf = (s: string, start: string): CandidatePricing | undefined =>
    pricing.get(s)?.perCandidate.find((c) => c.start === start);

  /** The attendee's pins for one candidate: every shared meeting they attend,
   *  where its organiser's exact what-if landed it (absent when dropped, so it
   *  leaves their week). Null when an organiser's slot wasn't solved exactly:
   *  where the meeting would land is unknown, so the attendee isn't priced on
   *  a guess for that slot (it keeps their estimate, uncertified). */
  const pinsFor = (attendee: string, start: string): SharedPin[] | null => {
    const pins: SharedPin[] = [];
    for (const m of accepted) {
      if (!m.attendees.includes(attendee)) continue;
      const c = candidateOf(m.organiser, start);
      if (c?.source !== "exact") return null;
      const landed = c.landed.find((l) => l.iCalUID === m.iCalUID);
      if (landed) pins.push(landed);
    }
    return pins;
  };

  const estimateDelta = (s: string, start: string): ObjectiveComponents => {
    const e = perPersonEstimates.get(s)!.get(start)!;
    return { ...ZERO_COMPONENTS, fit: e.fit, churn: e.displacement + e.churn, daily_cap: e.load };
  };

  try {
    for (let w = 0; w < nWaves; w++) {
      const people = sorted.filter((x) => wave.get(x.p.subject) === w);
      if (people.length === 0 || active.size === 0) continue;
      const live = shortlisted.filter((s) => active.has(s));
      const leaves: PersonLeafRequest[] = people.map((x) => {
        const s = x.p.subject;
        return {
          person: {
            subject: s, index: sorted.indexOf(x), limited: x.p.limited,
            // SR-51: an RPC leaf re-reads the weeks; the requester's carries its actor.
            ...(x.p.actor !== undefined ? { actor: x.p.actor } : {}),
          },
          subject,
          window: req.window,
          durationMinutes: req.durationMinutes,
          candidates: live.flatMap((start) => {
            const pins = pinsFor(s, start);
            if (pins === null) return [];
            return [{ start, estimate: perPersonEstimates.get(s)!.get(start)!.total, estimateDelta: estimateDelta(s, start), pins }];
          }),
          sharedOwned: accepted.filter((m) => m.organiser === s).map((m) => m.iCalUID),
          sharedAttended: accepted.filter((m) => m.attendees.includes(s)).map((m) => m.iCalUID),
          frozenOwned: frozenOwnedOf(s),
          budget: leafBudget,
          prepared: x.weeks,
        };
      });
      const results = await req.leafRunner(leaves);
      wavesRun++;
      for (const r of results) pricing.set(r.person.subject, r);
      for (const x of people) {
        // DG-C: a leaf that prepared its own weeks (the RPC runner ships none)
        // read the attendee's calendar again on their credential.
        const calls = pricing.get(x.p.subject)?.providerCalls ?? 0;
        if (x.p.role === "attendee" && calls > 0) await req.recordAttendeeRead?.(x.p.subject, calls);
        for (const c of pricing.get(x.p.subject)?.perCandidate ?? []) if (c.source === "infeasible") active.delete(c.start);
      }
    }
  } finally {
    req.leafRunner.finish?.();
  }

  // 5. Score and rank, in sorted-subject order.
  const finalStarts = shortlisted.filter((s) => active.has(s));
  if (finalStarts.length === 0) return result([], sorted.every((x) => pricing.get(x.p.subject)?.certified === true));
  const priced = (s: string, start: string): { c: CandidatePricing; certified: boolean } => {
    const c = candidateOf(s, start);
    if (c && c.source !== "infeasible") return { c, certified: pricing.get(s)!.certified };
    // A leaf the runner didn't return: the estimate, uncertified.
    return { c: { start, source: "estimate", delta: estimateDelta(s, start), moved: 0, dropped: 0, landed: [] }, certified: false };
  };
  const terms: PersonTerms[] = sorted.map((x) => {
    const s = x.p.subject;
    const weights = x.weeks[0]?.problem.weights;
    const meeting = meetingConfigOf(x);
    // An estimate carries no drop information (its drop is 0), so on the
    // policy's drops key it ties the person's best exact slot and never beats
    // it: the floor is the least exact Δdrop (0 with no exact slot). The
    // response still reports the estimate's own delta.
    const cs = finalStarts.map((st) => priced(s, st).c);
    const exactDrops = cs.filter((c) => c.source === "exact").map((c) => c.delta.drop);
    const floor = exactDrops.length > 0 ? Math.min(...exactDrops) : 0;
    return {
      deltas: cs.map((c) => (c.source === "exact" ? c.delta : { ...c.delta, drop: floor })),
      baseDropPenalty: weights?.base_drop_penalty ?? 0,
      priorityUnit: weights?.priority_unit ?? 0,
      width:
        weights && meeting
          ? meetingWidth({ meeting, weights, window: req.window, durationMinutes: req.durationMinutes, tz: x.homeTz, businessHours: hoursOf(x) })
          : 0,
    };
  });
  const scores = req.policy.score(terms);
  const order = rankSlots(scores);
  const certifiedMemo = new Map<string, boolean>();
  const certifiedOf = (s: string): boolean => {
    let v = certifiedMemo.get(s);
    if (v === undefined) certifiedMemo.set(s, (v = finalStarts.every((st) => priced(s, st).certified)));
    return v;
  };
  const options: PricedSlot[] = order.map((i) => {
    const start = finalStarts[i]!;
    const score = scores[i]!;
    return {
      start,
      end: plusMinutes(start, req.durationMinutes),
      drops: score.drops,
      total: score.total,
      attendees: participants.map((p): PricedAttendee => {
        if (p.kind === "calendar_only") return { email: p.email, kind: "calendar_only", reason: p.reason };
        const k = sorted.findIndex((x) => x.p.subject === p.subject);
        const { c } = priced(p.subject, start);
        return {
          email: p.email,
          kind: "optical",
          role: p.role,
          certified: certifiedOf(p.subject),
          limited: p.limited,
          source: c.source as PricedOpticalAttendee["source"],
          fit: c.delta.fit,
          churn: c.delta.churn,
          drop: c.delta.drop,
          delta: c.delta,
          moved: c.moved,
          dropped: c.dropped,
          normalised: score.perPerson[k]!,
          drops: score.perPersonDrops[k]!,
        };
      }),
    };
  });
  return result(options, sorted.every((x) => certifiedOf(x.p.subject)));
}
