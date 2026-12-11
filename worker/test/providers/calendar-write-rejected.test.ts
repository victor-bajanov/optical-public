// SR-32 (b): a provider refusal of the event's content on create (400/422) is
// permanent: the same event is refused at every slot. The providers classify
// it (core code never parses provider text) as CalendarWriteRejectedError,
// carrying the provider's error code and never the response body (which can
// echo attendee addresses). Every other failure keeps its existing type.
import { describe, it, expect, vi } from "vitest";
import { CalendarAccessDeniedError, CalendarWriteRejectedError } from "../../src/providers/calendar-provider";
import { MicrosoftCalendarProvider } from "../../src/providers/microsoft-calendar-provider";
import { GoogleCalendarProvider } from "../../src/providers/google-calendar-provider";

const EV = {
  id: "",
  summary: "x",
  start: "2026-07-06T09:00:00Z",
  end: "2026-07-06T10:00:00Z",
  attendees: [{ email: "x@evil.com\u0001" }],
  extendedProperties: {},
};
const LEAK = "x@evil.com";

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const googleError = (status: number, reason: string) =>
  json({ error: { code: status, message: `Invalid attendee email ${LEAK}`, errors: [{ reason, message: LEAK }] } }, status);
const graphError = (status: number, code: string) => json({ error: { code, message: `Invalid recipient ${LEAK}` } }, status);

const google = (res: Response, delegated = false) =>
  new GoogleCalendarProvider({
    calendarId: "principal@example.com",
    getAccessToken: async () => "tok",
    fetch: vi.fn().mockResolvedValue(res) as unknown as typeof fetch,
    ...(delegated ? { delegated: true } : {}),
  });
const graph = (res: Response, delegated = false) =>
  new MicrosoftCalendarProvider({
    getAccessToken: async () => "tok",
    fetch: vi.fn().mockResolvedValue(res) as unknown as typeof fetch,
    ...(delegated ? { userPath: "/users/principal%40example.com", delegated: true } : {}),
  });

function expectRejected(err: unknown, status: number, reason: string) {
  expect(err).toBeInstanceOf(CalendarWriteRejectedError);
  expect(err).toBeInstanceOf(Error);
  const e = err as CalendarWriteRejectedError;
  expect(e.status).toBe(status);
  expect(e.reason).toBe(reason);
  expect(e.name).toBe("CalendarWriteRejectedError");
  expect(e.message).not.toContain(LEAK);
  expect(String(e)).not.toContain(LEAK);
  expect(JSON.stringify(e)).not.toContain(LEAK);
}

describe("GoogleCalendarProvider.createEvent: provider rejection of the event", () => {
  it.each([400, 422])("a %i throws CalendarWriteRejectedError with the reason, without the body", async (status) => {
    const err = await google(googleError(status, "invalid")).createEvent(EV, {}).catch((e: unknown) => e);
    expectRejected(err, status, "invalid");
  });

  it("a 400 with no Google error JSON uses http_400 as the reason", async () => {
    const err = await google(new Response(`bad ${LEAK}`, { status: 400 })).createEvent(EV, {}).catch((e: unknown) => e);
    expectRejected(err, 400, "http_400");
  });

  it("a 503 still throws the plain (transient) Error", async () => {
    const err = await google(googleError(503, "backendError")).createEvent(EV, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarWriteRejectedError);
  });

  it("a delegated 403 is still CalendarAccessDeniedError", async () => {
    const err = await google(googleError(403, "forbidden"), true).createEvent(EV, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect(err).not.toBeInstanceOf(CalendarWriteRejectedError);
  });

  it("a 400 on updateEvent stays the plain Error (create only)", async () => {
    const err = await google(googleError(400, "invalid")).updateEvent("e1", { summary: "y" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarWriteRejectedError);
  });
});

describe("MicrosoftCalendarProvider.createEvent: provider rejection of the event", () => {
  it.each([400, 422])("a %i throws CalendarWriteRejectedError with the Graph code, without the body", async (status) => {
    const err = await graph(graphError(status, "ErrorInvalidRecipients")).createEvent(EV, {}).catch((e: unknown) => e);
    expectRejected(err, status, "ErrorInvalidRecipients");
  });

  it("a 400 with no Graph error JSON uses http_400 as the reason", async () => {
    const err = await graph(new Response(`bad ${LEAK}`, { status: 400 })).createEvent(EV, {}).catch((e: unknown) => e);
    expectRejected(err, 400, "http_400");
  });

  it("a 503 still throws the plain (transient) Error", async () => {
    const err = await graph(graphError(503, "ServiceNotAvailable")).createEvent(EV, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarWriteRejectedError);
  });

  it("a delegated 403 is still CalendarAccessDeniedError", async () => {
    const err = await graph(graphError(403, "ErrorAccessDenied"), true).createEvent(EV, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect(err).not.toBeInstanceOf(CalendarWriteRejectedError);
  });
});
