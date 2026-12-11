// Suite-wide outbound fetch guard.
//
// The @cloudflare/vitest-pool-workers pool leaves its fetchMock inactive by
// default, so an unstubbed `fetch` from a test, or from worker code a test
// drives, would otherwise reach the real network; the node projects have no
// mock layer at all. test/fetch-guard-setup.ts installs this guard as
// `globalThis.fetch` in EVERY vitest project (vitest.workspace.ts
// setupFiles), so an unstubbed call fails closed instead.
//
// Why a wrapper, not `fetchMock.activate()` + `disableNetConnect()`: it works
// identically in the workers pool and the node projects, its error names the
// method and full URL, and per-test stubs (vi.spyOn(globalThis, "fetch"),
// vi.stubGlobal("fetch"), `globalThis.fetch = …`, an injected `fetch` option)
// simply replace it and restore back to it. Service bindings (env.SOLVER,
// ENGINE_RPC), SELF.fetch and the in-process calendar-mocks fake
// (`fake.fetcher`) never go through the global, so they need no allowance.
//
// Every refused call is also recorded, and the setup file's afterEach fails
// the test that made it: code under test often catches a fetch error and
// degrades (a provider read becomes "unknown", a mail send is best-effort),
// which would otherwise hide the unstubbed call. A test that deliberately
// exercises the guard takes its violations with takeFetchGuardViolations().

const violations: string[] = [];

/** The error an unstubbed fetch rejects with. */
export class UnstubbedFetchError extends Error {
  constructor(readonly method: string, readonly url: string) {
    super(
      `unstubbed fetch in test: ${method} ${url} ` +
        `(stub it with vi.spyOn(globalThis, "fetch"), vi.stubGlobal("fetch", …) or an injected fetch; ` +
        `see test/fetch-guard.ts)`,
    );
    this.name = "UnstubbedFetchError";
  }
}

function describeRequest(input: RequestInfo | URL, init?: RequestInit): { method: string; url: string } {
  if (typeof input === "object" && input !== null && "url" in input && !(input instanceof URL)) {
    const req = input as Request;
    return { method: (init?.method ?? req.method ?? "GET").toUpperCase(), url: req.url };
  }
  return { method: (init?.method ?? "GET").toUpperCase(), url: String(input) };
}

/** The guard itself: never touches the network. */
export const guardedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const { method, url } = describeRequest(input, init);
  violations.push(`${method} ${url}`);
  throw new UnstubbedFetchError(method, url);
};

/** Install the guard as globalThis.fetch. */
export function installFetchGuard(): void {
  globalThis.fetch = guardedFetch as typeof fetch;
}

/** Return and clear the unstubbed calls recorded since the last take. */
export function takeFetchGuardViolations(): string[] {
  return violations.splice(0, violations.length);
}

/** Throw (and clear) if any unstubbed call was made since the last take. */
export function assertNoUnstubbedFetches(): void {
  const made = takeFetchGuardViolations();
  if (made.length > 0) {
    throw new Error(
      `test made ${made.length} unstubbed fetch call(s); stub them (see test/fetch-guard.ts). ` +
        `A call may come from an earlier test's background work (waitUntil or a ` +
        `fire-and-forget fetch that landed after that test's afterEach):\n  ` +
        made.join("\n  "),
    );
  }
}
