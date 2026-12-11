// The local worker never sends a browser to a real provider (2026-11-18).
//
// worker/src/ builds its IdP redirects on the real hosts (decision L2: no
// base-URL config), and the outbound router only covers the worker's own
// fetches. A browser that a local worker 302s to https://accounts.google.com
// leaves the machine: that is how a re-mint without --local landed a
// developer on Google's real "Error 401: invalid_client" page for the local
// client id. entry.ts passes every response through rewriteProviderRedirect,
// which moves a Location on an upstream host onto the fake's port, under
// /<host>/... exactly as the fake serves it (calendar-mocks `serve`) and as
// bin/_smoke_lib.provider_url spells it. Nothing under worker/src/ changes.
//
// Only the Location header: no worker page links a browser to an upstream
// host (Turnstile's script tag is a sub-resource, not a navigation), and
// OAuth scope strings in a query are identifiers the fake expects verbatim.
// The conformance test fails if a real host appears in /oauth/authorize's
// Location or body for either provider.

export const UPSTREAM_REWRITE_BINDING = "LOCAL_E2E_UPSTREAM_REWRITE";

export interface UpstreamRewrite {
  /** The fake's served origin: http on loopback, no path. */
  origin: string;
  /** The upstream hosts the fake answers for (worker/local/upstream.mjs). */
  hosts: string[];
}

function isLoopback(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

/** The binding's value, checked: anything but a loopback http origin and a
 *  non-empty list of host names is refused (never a pass-through). */
export function parseUpstreamRewrite(raw: unknown): UpstreamRewrite {
  const refuse = (why: string): never => {
    throw new Error(`${UPSTREAM_REWRITE_BINDING} ${why}: refusing to serve without the provider-redirect rewrite`);
  };
  if (typeof raw !== "string" || raw === "") return refuse("is missing");
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return refuse("is not JSON");
  }
  const { origin, hosts } = (v ?? {}) as { origin?: unknown; hosts?: unknown };
  if (typeof origin !== "string") return refuse("has no origin");
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return refuse(`origin ${JSON.stringify(origin)} is not a URL`);
  }
  if (u.protocol !== "http:" || !isLoopback(u.hostname) || u.origin !== origin) {
    return refuse(`origin ${JSON.stringify(origin)} is not a bare http loopback origin`);
  }
  if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((h) => typeof h === "string" && h !== "")) {
    return refuse("has no upstream hosts");
  }
  return { origin, hosts: [...hosts] };
}

/** `res` with a Location on an upstream host moved onto the fake; `res`
 *  itself when there is nothing to move. */
export function rewriteProviderRedirect(res: Response, rw: UpstreamRewrite): Response {
  const location = res.headers.get("location");
  if (location === null) return res;
  let u: URL;
  try {
    u = new URL(location); // relative locations stay on the worker
  } catch {
    return res;
  }
  const host = u.hostname.toLowerCase();
  if (!rw.hosts.includes(host)) return res;
  const moved = `${rw.origin}/${host}${u.pathname}${u.search}${u.hash}`;
  const out = new Response(res.body, res); // a fresh, mutable copy (headers, status, Set-Cookie)
  out.headers.set("location", moved);
  return out;
}
