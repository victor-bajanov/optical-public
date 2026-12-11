// Shared fakes for the delegation provider tests (lifted from
// test/delegations/verify-access.test.ts when the provider reads moved into
// providers/{google,microsoft}-delegation-provider.ts).

export interface Call { method: string; url: string; body: unknown; auth: string | null }

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A fetch that answers each call from `responder` and records it. */
export function fakeFetch(responder: (call: Call, n: number) => Response) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get("authorization"),
    };
    calls.push(call);
    return responder(call, calls.length);
  }) as typeof fetch;
  return { fn, calls };
}

/** A token getter that records each call: "tok", or "fresh-token" when forced. */
export function tokens() {
  const seen: Array<{ forceRefresh?: boolean } | undefined> = [];
  return {
    seen,
    getAccessToken: async (opts?: { forceRefresh?: boolean }) => {
      seen.push(opts);
      return opts?.forceRefresh ? "fresh-token" : "tok";
    },
  };
}
