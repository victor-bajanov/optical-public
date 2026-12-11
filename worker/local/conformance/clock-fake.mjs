// Clock conformance test (card K1): the stub fake (stub-fake.mjs) behind a
// calendar-mocks fake's clock and control plane, with one thing the stub
// lacks: it judges IdP access-token expiry on the VIRTUAL clock, as a real
// provider module would. A bearer the token endpoint minted `expires_in`
// seconds ago (virtual) answers 401 invalid_token. Every data-plane call is
// journaled with its virtual time.
import { createFake } from "calendar-mocks";
import { handle as stubHandle } from "./stub-fake.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function createClockFake() {
  const fake = createFake({ seed: "clock-conformance", modules: [] });
  const expiresAt = new Map(); // access token -> virtual epoch ms
  const journal = [];
  return {
    fake,
    journal,
    clock: fake.clock,
    async handle(request, context) {
      const url = new URL(request.url);
      if (url.pathname === "/__fake" || url.pathname.startsWith("/__fake/")) return fake.handle(request, context);
      const now = fake.clock.now();
      const entry = { seq: journal.length + 1, t: Date.now(), virtual: now, method: request.method, host: url.hostname, path: url.pathname };
      if (request.method === "POST" && /token$/.test(url.pathname)) {
        entry.grant_type = new URLSearchParams(await request.clone().text()).get("grant_type");
      }
      const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      entry.bearer = bearer || null;
      journal.push(entry);
      if (bearer && expiresAt.has(bearer) && now >= expiresAt.get(bearer)) {
        entry.status = 401;
        entry.expired = true;
        return json({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }, 401);
      }
      const res = await stubHandle(request);
      entry.status = res.status;
      if (entry.grant_type && res.ok) {
        const body = await res.clone().json();
        if (body.access_token) expiresAt.set(body.access_token, now + body.expires_in * 1000);
      }
      return res;
    },
  };
}
