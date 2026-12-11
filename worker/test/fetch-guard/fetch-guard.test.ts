// The suite-wide outbound fetch guard (test/fetch-guard.ts, installed by
// test/fetch-guard-setup.ts in EVERY vitest project). An unstubbed fetch must
// fail closed with an error naming the method and URL, never reach the
// network, and still fail the test when the code under test swallows the
// error. Per-test stubs (vi.spyOn, vi.stubGlobal, direct assignment) replace
// the guard and restore back to it.
//
// This file is deliberately included by every project in vitest.workspace.ts
// (workers, contract, engine, local-fake), so it proves the guard is wired
// into each one. It must therefore import nothing from cloudflare:test.
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertNoUnstubbedFetches, takeFetchGuardViolations } from "../fetch-guard";

// Reserved TLD (RFC 2606): even without the guard this never resolves, so
// the red run fails on the error message, not by touching a real host.
const URL_A = "https://unstubbed.invalid/calendar/v3/events?x=1";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("fetch guard", () => {
  it("rejects an unstubbed GET, naming the method and URL", async () => {
    await expect(fetch(URL_A)).rejects.toThrow(`unstubbed fetch in test: GET ${URL_A}`);
    expect(takeFetchGuardViolations()).toEqual([`GET ${URL_A}`]);
  });

  it("names the method of a Request object and of init.method", async () => {
    await expect(fetch(new Request("https://unstubbed.invalid/a", { method: "POST" }))).rejects.toThrow(
      "unstubbed fetch in test: POST https://unstubbed.invalid/a",
    );
    await expect(fetch(new URL("https://unstubbed.invalid/b"), { method: "delete" })).rejects.toThrow(
      "unstubbed fetch in test: DELETE https://unstubbed.invalid/b",
    );
    expect(takeFetchGuardViolations()).toEqual([
      "POST https://unstubbed.invalid/a",
      "DELETE https://unstubbed.invalid/b",
    ]);
  });

  it("records a violation even when the caller swallows the rejection", async () => {
    await fetch(URL_A).catch(() => null);
    expect(takeFetchGuardViolations()).toEqual([`GET ${URL_A}`]);
    // Taken: the list is now empty, so afterEach's check passes.
    expect(takeFetchGuardViolations()).toEqual([]);
  });

  it("fails the test (the setup file's afterEach check) after a swallowed unstubbed call", async () => {
    await fetch(URL_A).catch(() => null);
    let message = "";
    try {
      assertNoUnstubbedFetches();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("1 unstubbed fetch call(s)");
    expect(message).toContain(`GET ${URL_A}`);
    // A waitUntil/fire-and-forget fetch can land after its own test's
    // afterEach and be charged to the next test: the message must say so.
    expect(message).toContain("may come from an earlier test's background work");
    // The check consumes what it reports, and passes once nothing is left.
    expect(() => assertNoUnstubbedFetches()).not.toThrow();
  });

  // Meta-test: proves test/fetch-guard-setup.ts's afterEach is actually
  // installed in this project. The body swallows an unstubbed fetch and
  // passes; only the setup afterEach can fail it, and test.fails counts an
  // afterEach error as the test's failure (vitest 2.1). If the afterEach is
  // missing, this test passes, so test.fails reports it red.
  it.fails("is failed by the setup file's afterEach after a swallowed unstubbed call", async () => {
    await fetch(URL_A).catch(() => null);
  });

  it("is replaced by vi.spyOn and restored by vi.restoreAllMocks", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("stubbed"));
    expect(await (await fetch(URL_A)).text()).toBe("stubbed");
    vi.restoreAllMocks();
    await expect(fetch(URL_A)).rejects.toThrow("unstubbed fetch in test");
    takeFetchGuardViolations();
  });

  it("is replaced by vi.stubGlobal and restored by vi.unstubAllGlobals", async () => {
    vi.stubGlobal("fetch", async () => new Response("global"));
    expect(await (await fetch(URL_A)).text()).toBe("global");
    vi.unstubAllGlobals();
    await expect(fetch(URL_A)).rejects.toThrow("unstubbed fetch in test");
    takeFetchGuardViolations();
  });

  it("is replaced by direct assignment and restored by assigning it back", async () => {
    const guard = globalThis.fetch;
    globalThis.fetch = (async () => new Response("direct")) as typeof fetch;
    try {
      expect(await (await fetch(URL_A)).text()).toBe("direct");
    } finally {
      globalThis.fetch = guard;
    }
    await expect(fetch(URL_A)).rejects.toThrow("unstubbed fetch in test");
    takeFetchGuardViolations();
  });
});
