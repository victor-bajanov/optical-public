// Runtime conformance test: a STUB fake upstream (from the S0 spike), not calendar-mocks.
//
// handle(Request) -> Response answers every provider host the worker calls
// with a canned success, just stateful enough for the real worker's sign-in,
// resolve, commit, webhook replan, meeting find and booking claim to run:
//   - a fake IdP (Google + Entra): approve(authorizeUrl, account) mints a code
//     that the token endpoint redeems with exactly the scopes the worker asked
//     for, so the worker's exact-scope check passes;
//   - Google Calendar / Graph calendars that are empty, accept writes, and
//     hand out push channels / subscriptions;
//   - Gmail / Graph sendMail, Turnstile siteverify, SMTP2GO.
// Switches (set by the driver) inject a redirect to another upstream host,
// a redirect to an unknown host, or a failing mailbox send.

let seq = 0;
const nextId = (p) => `${p}${++seq}`;

export const switches = {
  // userinfo answers 302 -> https://openidconnect.googleapis.com/v1/userinfo
  userinfoRedirectKnown: false,
  // userinfo answers 302 -> https://unknown-upstream.example.net/userinfo
  userinfoRedirectUnknown: false,
  // Gmail send and Graph sendMail fail (drives the system-mail fallback)
  mailboxSendFails: false,
  // access tokens the token endpoint mints live this many seconds
  accessTtl: 3600,
  // Google event inserts answer after this delay (drives the commit-disconnect row)
  writeDelayMs: 0,
};

const codes = new Map(); // code -> { account, scope, provider }
const refresh = new Map(); // refresh token -> account
const access = new Map(); // access token -> account
const events = new Map(); // calendar id -> Map(eventId -> event)

export function approve(authorizeUrl, account) {
  const u = new URL(authorizeUrl);
  const code = nextId("code-");
  // The local worker's 302 names the fake (http://<fake>/<idp host>/...,
  // worker/local/idp-redirect.ts); the IdP host is the first path segment.
  const idpHost = u.hostname === "127.0.0.1" ? u.pathname.split("/")[1] : u.hostname;
  const provider = idpHost === "accounts.google.com" ? "google" : "microsoft";
  codes.set(code, { account, scope: u.searchParams.get("scope") ?? "", provider });
  return code;
}

/** Simulate someone else's meeting landing on top of the first event. */
export function addBusyOverFirstEvent(calId) {
  const first = [...(events.get(calId)?.values() ?? [])][0];
  if (!first) return null;
  const ev = googleEvent({
    summary: "Outside meeting",
    start: first.start,
    end: first.end,
    organizer: { email: "someone@example.test" },
    creator: { email: "someone@example.test" },
    attendees: [{ email: "someone@example.test", organizer: true, responseStatus: "accepted" }],
  }, calId);
  return { id: ev.id, start: ev.start };
}

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function idToken(account, clientId) {
  // Unsigned is enough: the worker trusts a token-endpoint id_token over TLS
  // and checks aud/exp/tid/oid only (microsoft-identity-provider.ts).
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url({
    aud: clientId,
    exp: Math.floor(Date.now() / 1000) + 3600,
    tid: "00000000-0000-4000-8000-000000000001",
    oid: account.oid,
    preferred_username: account.email,
    email: account.email,
    xms_edov: true,
  })}.`;
}

function bearerAccount(req) {
  const h = req.headers.get("authorization") ?? "";
  return access.get(h.replace(/^Bearer\s+/i, ""));
}

function calendarFor(id) {
  if (!events.has(id)) events.set(id, new Map());
  return events.get(id);
}

async function tokenEndpoint(req) {
  const form = new URLSearchParams(await req.text());
  const grant = form.get("grant_type");
  if (grant === "authorization_code") {
    const c = codes.get(form.get("code"));
    if (!c) return json({ error: "invalid_grant" }, 400);
    codes.delete(form.get("code"));
    const at = nextId("at-");
    const rt = nextId("rt-");
    access.set(at, c.account);
    refresh.set(rt, c.account);
    const body = {
      access_token: at,
      refresh_token: rt,
      expires_in: switches.accessTtl,
      scope: c.scope,
      token_type: "Bearer",
    };
    if (c.provider === "microsoft") body.id_token = idToken(c.account, form.get("client_id"));
    return json(body);
  }
  if (grant === "refresh_token") {
    const account = refresh.get(form.get("refresh_token"));
    if (!account) return json({ error: "invalid_grant" }, 400);
    const at = nextId("at-");
    access.set(at, account);
    return json({ access_token: at, expires_in: switches.accessTtl, token_type: "Bearer" });
  }
  return json({ error: "unsupported_grant_type" }, 400);
}

function googleEvent(body, calId) {
  const id = body.id ?? nextId("gev");
  const ev = {
    kind: "calendar#event",
    etag: `"${nextId("etag")}"`,
    id,
    status: "confirmed",
    organizer: { email: calId, self: true },
    creator: { email: calId, self: true },
    updated: new Date().toISOString(),
    ...body,
  };
  calendarFor(calId).set(id, ev);
  return ev;
}

async function google(req, url) {
  const p = url.pathname;
  if (p === "/oauth2/v2/userinfo" || p === "/v1/userinfo") {
    if (url.hostname === "www.googleapis.com" && switches.userinfoRedirectKnown) {
      return new Response(null, { status: 302, headers: { location: "https://openidconnect.googleapis.com/v1/userinfo" } });
    }
    if (url.hostname === "www.googleapis.com" && switches.userinfoRedirectUnknown) {
      return new Response(null, { status: 302, headers: { location: "https://unknown-upstream.example.net/userinfo" } });
    }
    const a = bearerAccount(req);
    if (!a) return json({ error: "invalid_token" }, 401);
    return json({ id: a.googleId, email: a.email, verified_email: true });
  }
  if (p === "/calendar/v3/freeBusy") {
    const body = await req.json();
    const calendars = {};
    for (const it of body.items ?? []) calendars[it.id] = { busy: [] };
    return json({ kind: "calendar#freeBusy", timeMin: body.timeMin, timeMax: body.timeMax, calendars });
  }
  if (p === "/calendar/v3/users/me/calendarList") {
    const a = bearerAccount(req);
    return json({ items: a ? [{ id: a.email, primary: true, accessRole: "owner", summary: a.email }] : [] });
  }
  if (p === "/calendar/v3/channels/stop") return new Response(null, { status: 204 });
  let m = p.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events\/watch$/);
  if (m) {
    const body = await req.json();
    return json({
      kind: "api#channel",
      id: body.id,
      resourceId: nextId("res-"),
      resourceUri: `https://www.googleapis.com/calendar/v3/calendars/${m[1]}/events`,
      expiration: String(Date.now() + 7 * 864e5),
    });
  }
  m = p.match(/^\/calendar\/v3\/calendars\/([^/]+)\/acl(\/.*)?$/);
  if (m) return req.method === "GET" ? json({ items: [] }) : json({ id: nextId("acl"), role: "reader" });
  m = p.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
  if (m) {
    const calId = decodeURIComponent(m[1]);
    if (req.method === "POST") {
      if (switches.writeDelayMs) await new Promise((r) => setTimeout(r, switches.writeDelayMs));
      return json(googleEvent(await req.json(), calId));
    }
    return json({
      kind: "calendar#events",
      timeZone: "Australia/Sydney",
      items: [...calendarFor(calId).values()],
      nextSyncToken: nextId("sync-"),
    });
  }
  m = p.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/);
  if (m) {
    const calId = decodeURIComponent(m[1]);
    const cal = calendarFor(calId);
    const id = decodeURIComponent(m[2]);
    if (req.method === "DELETE") {
      cal.delete(id);
      return new Response(null, { status: 204 });
    }
    if (req.method === "GET") return cal.has(id) ? json(cal.get(id)) : json({ error: { code: 404 } }, 404);
    const patch = await req.json();
    return json(googleEvent({ ...(cal.get(id) ?? {}), ...patch, id }, calId));
  }
  if (p.startsWith("/calendar/v3/calendars/")) return json({ id: "primary", timeZone: "Australia/Sydney" });
  return null;
}

async function gmail(req, url) {
  if (/\/messages\/send$/.test(url.pathname)) {
    if (switches.mailboxSendFails) return json({ error: { code: 503, message: "backendError" } }, 503);
    return json({ id: nextId("msg"), threadId: nextId("thr"), labelIds: ["SENT"] });
  }
  if (/\/settings\/sendAs$/.test(url.pathname)) return json({ sendAs: [] });
  if (/\/messages$/.test(url.pathname)) return json({ messages: [], resultSizeEstimate: 0 });
  return null;
}

async function graph(req, url) {
  const p = url.pathname.replace(/^\/v1\.0/, "");
  if (p.endsWith("/sendMail")) {
    if (switches.mailboxSendFails) return json({ error: { code: "ServiceUnavailable" } }, 503);
    return new Response(null, { status: 202 });
  }
  if (p === "/subscriptions" && req.method === "POST") {
    const body = await req.json();
    return json({ id: nextId("sub-"), resource: body.resource, expirationDateTime: body.expirationDateTime, clientState: body.clientState }, 201);
  }
  if (p.startsWith("/subscriptions/")) return req.method === "DELETE" ? new Response(null, { status: 204 }) : json({ id: p.split("/")[2], expirationDateTime: new Date(Date.now() + 2 * 864e5).toISOString() });
  if (/\/calendar\/getSchedule$/.test(p)) {
    const body = await req.json();
    return json({ value: (body.schedules ?? []).map((s) => ({ scheduleId: s, scheduleItems: [], availabilityView: "" })) });
  }
  if (/\/(calendarView|events)\/delta$/.test(p) || /\/calendarView$/.test(p)) {
    return json({ value: [], "@odata.deltaLink": `https://graph.microsoft.com/v1.0${p}?$deltatoken=${nextId("dt")}` });
  }
  if (/\/events$/.test(p) && req.method === "POST") {
    const body = await req.json();
    return json({ id: nextId("mev"), changeKey: nextId("ck"), ...body }, 201);
  }
  if (/\/events\/[^/]+$/.test(p)) {
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    const body = req.method === "PATCH" ? await req.json() : {};
    return json({ id: p.split("/").pop(), changeKey: nextId("ck"), ...body });
  }
  if (/\/events$/.test(p)) return json({ value: [] });
  if (p === "/me") {
    const a = bearerAccount(req);
    return json({ id: a?.oid, mail: a?.email, userPrincipalName: a?.email, displayName: a?.email });
  }
  if (p.endsWith("/mailboxSettings")) return json({ timeZone: "AUS Eastern Standard Time" });
  if (/calendarPermissions$/.test(p)) return json({ value: [] });
  if (/\/calendars?$/.test(p)) return json({ value: [{ id: "cal1", isDefaultCalendar: true, canEdit: true }], id: "cal1" });
  return null;
}

/** The whole stub: one canned answer per provider host. */
export async function handle(req) {
  const url = new URL(req.url);
  let res = null;
  switch (url.hostname) {
    case "oauth2.googleapis.com":
      if (url.pathname === "/token") res = await tokenEndpoint(req);
      else if (url.pathname === "/revoke") res = json({});
      break;
    case "login.microsoftonline.com":
      if (url.pathname.endsWith("/oauth2/v2.0/token")) res = await tokenEndpoint(req);
      break;
    case "www.googleapis.com":
    case "openidconnect.googleapis.com":
      res = await google(req, url);
      break;
    case "gmail.googleapis.com":
      res = await gmail(req, url);
      break;
    case "graph.microsoft.com":
      res = await graph(req, url);
      break;
    case "challenges.cloudflare.com":
      res = json({ success: true, hostname: "127.0.0.1", challenge_ts: new Date().toISOString() });
      break;
    case "api.smtp2go.com":
      res = json({ request_id: nextId("smtp"), data: { succeeded: 1, failed: 0, email_id: nextId("e") } });
      break;
  }
  // Strict: an endpoint the stub doesn't know is a loud 501, never a silent 200.
  return res ?? json({ error: "stub_fake_unhandled", method: req.method, url: req.url }, 501);
}

export const STUB_HOSTS = [
  "oauth2.googleapis.com",
  "accounts.google.com",
  "www.googleapis.com",
  "openidconnect.googleapis.com",
  "gmail.googleapis.com",
  "login.microsoftonline.com",
  "graph.microsoft.com",
  "challenges.cloudflare.com",
  "api.smtp2go.com",
];
