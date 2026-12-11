// Delegated access, decision 37 (card T13): both providers say whether an
// event is private, so a render for a delegate without private-event access
// can show it as "Busy". Google: visibility private|confidential (Google
// documents confidential as "private, provided for compatibility").
// Graph: sensitivity private|confidential (both treated as private: fail
// closed; personal and normal are not).
import { describe, it, expect, vi } from "vitest";
import { GoogleCalendarProvider, GOOGLE_EVENT_ITEM_FIELDS } from "../../src/providers/google-calendar-provider";
import { GRAPH_EVENT_SELECT, toCalendarEventFromGraph } from "../../src/providers/graph-event-mapping";

function googleGet(visibility: string | undefined) {
  const fetchFn = vi.fn(async () => new Response(JSON.stringify({
    id: "e1", status: "confirmed", summary: "Doctor",
    start: { dateTime: "2026-05-19T09:00:00Z" }, end: { dateTime: "2026-05-19T10:00:00Z" },
    ...(visibility ? { visibility } : {}),
  }), { status: 200 }));
  const p = new GoogleCalendarProvider({
    calendarId: "primary", getAccessToken: async () => "t", fetch: fetchFn as unknown as typeof fetch,
  });
  return p.getEvent("e1");
}

const graphBase = {
  id: "AAMk1", subject: "Doctor",
  start: { dateTime: "2026-07-06T09:00:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2026-07-06T09:30:00.0000000", timeZone: "UTC" },
  showAs: "busy", isOrganizer: true,
};

describe("event privacy mapping (decision 37)", () => {
  it("Google requests visibility in the item fields", () => {
    expect(GOOGLE_EVENT_ITEM_FIELDS.split(",")).toContain("visibility");
  });

  it.each([
    ["private", true],
    ["confidential", true],
    ["public", undefined],
    ["default", undefined],
    [undefined, undefined],
  ])("Google visibility %s -> private %s", async (visibility, expected) => {
    const ev = await googleGet(visibility);
    expect(ev?.private).toBe(expected);
    if (expected === undefined) expect(Object.keys(ev!)).not.toContain("private");
  });

  it("Graph selects sensitivity", () => {
    expect(GRAPH_EVENT_SELECT.split(",")).toContain("sensitivity");
  });

  it.each([
    ["private", true],
    ["confidential", true],
    ["personal", undefined],
    ["normal", undefined],
    [undefined, undefined],
  ])("Graph sensitivity %s -> private %s", (sensitivity, expected) => {
    const ev = toCalendarEventFromGraph({ ...graphBase, ...(sensitivity ? { sensitivity } : {}) });
    expect(ev.private).toBe(expected);
    if (expected === undefined) expect(Object.keys(ev)).not.toContain("private");
  });
});
