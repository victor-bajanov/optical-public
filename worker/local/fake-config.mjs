// The fake upstream the launcher mounts (plan internal design notes,
// "Fake upstream design", card H4 Part A): calendar-mocks with every provider
// module it ships, seeded so the REAL worker's calls succeed against it with
// the override list (overrides.mjs) and the run's derived secrets:
//
//  - the worker's Google OAuth client and Entra application (client ids from
//    the override list, secrets derived from the run's seed, redirect URI
//    `<origin>/auth/callback`, the CALLBACK_PATH both providers use), plus the
//    harness's own direct clients (cast.json `direct_client`: a Google
//    installed client and a public Entra app);
//  - the cast (cast.json, reserved addresses only), one Entra tenant plus a
//    personal account (MSA), and a second, unrelated tenant with one attendee;
//  - SMTP2GO accepting the worker's derived SYSTEM_MAIL_API_KEY; Turnstile
//    needs no seed (the launcher's TURNSTILE_SECRET is Cloudflare's
//    always-pass test secret, which the fake honours as Cloudflare does).
//
// The fake's own outbound calls (webhook deliveries) may reach the local
// worker's origin and nothing else.
//
// A new calendar-mocks module joins MODULES (ALL_MODULES) when its pin lands.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { ALL_MODULES, createFake } from "calendar-mocks";

/** The cast, shared with bin/local-smoke.py (which mints it). */
export const CAST = Object.freeze(JSON.parse(readFileSync(new URL("./cast.json", import.meta.url), "utf8")));

// Every module calendar-mocks ships, in its own mount (= interceptor) order:
// the Google and Microsoft provider modules (DEFAULT_MODULES), then the
// SMTP2GO/Turnstile extras. Each runs on its default options; a module that
// ever needs others is rebuilt here from the named exports, in this order.
const MODULES = Object.freeze([...ALL_MODULES]);
export const FAKE_MODULE_NAMES = Object.freeze(MODULES.map((m) => m.name));

/** The redirect URI the worker sends to both IdPs (oauth-provider.ts CALLBACK_PATH). */
export const CALLBACK_PATH = "/auth/callback";

const castName = (address) => address.split("@")[0].toUpperCase();

/** The `POST /__fake/seed` body for a worker on `origin` with these vars and secrets. */
export function localSeed({ origin, vars, secrets }) {
  const redirectUri = `${origin}${CALLBACK_PATH}`;
  const g = CAST.google;
  const m = CAST.microsoft;
  const o = m.other_tenant;
  const msAccount = (address, tenant = m.tenant) => ({ provider: "microsoft", address, tenant: tenant.id, displayName: castName(address) });
  const entraTenant = (t) => ({ id: t.id, provider: "microsoft", kind: "entra", domain: t.domain, displayName: t.displayName });
  return {
    tenants: [entraTenant(m.tenant), entraTenant(o.tenant)],
    accounts: [
      ...[m.a, m.c, ...m.invitees].map((a) => msAccount(a)),
      // B signs in as its UPN but its mailbox (primary SMTP, the address
      // every harness names it by) differs, as in a tenant where they do:
      // delegation-smoke's M.UPN names B by UPN.
      { ...msAccount(m.b), address: m.b_upn, aliases: [m.b], attributes: { mail: m.b } },
      msAccount(o.attendee, o.tenant),
      { provider: "microsoft", address: m.msa, displayName: castName(m.msa), attributes: { msa: true } },
    ],
    googleOAuth: {
      clients: [{
        clientId: vars.GOOGLE_OAUTH_CLIENT_ID, clientSecret: secrets.GOOGLE_OAUTH_CLIENT_SECRET, type: "web",
        redirectUris: [redirectUri],
      }, {
        // bin/google-direct-login.py --local (meeting-find-smoke's C): any loopback port.
        clientId: g.direct_client.id, clientSecret: g.direct_client.secret, type: "installed",
      }],
      accounts: [g.a, g.b, g.c, ...g.invitees].map((email) => ({ email, name: castName(email) })),
    },
    entra: {
      applications: [{
        clientId: vars.MICROSOFT_OAUTH_CLIENT_ID, clientSecret: secrets.MICROSOFT_OAUTH_CLIENT_SECRET,
        redirectUris: [redirectUri], signInAudience: "AzureADandPersonalMicrosoftAccount",
      }, {
        // The harness's own public app (_smoke_lib's control-plane token
        // source where the raw-token route is off: the trial profile).
        clientId: m.direct_client.id, clientSecret: null, redirectUris: [m.direct_client.redirect_uri],
        signInAudience: "AzureADandPersonalMicrosoftAccount",
      }],
    },
    // A is B's Exchange delegate with Send on Behalf, as in the live tenant:
    // delegated mail can leave From B (route 'principal'), and
    // delegation-smoke's M.SOB removes and restores it on this grant.
    graphMail: { permissions: [{ mailbox: m.b, delegate: m.a, sendOnBehalf: true }] },
    smtp2go: { apiKeys: [secrets.SYSTEM_MAIL_API_KEY] },
  };
}

/** The fake's id seed: one-way from the launcher's seed, which every derived
 *  secret comes from, so `GET /__fake/state` and a snapshot (both carry the id
 *  seed) can't rebuild a secret. Same launcher seed, same ids. */
export function fakeIdSeed(seed) {
  return createHmac("sha256", seed).update("calendar-mocks-ids").digest("hex");
}

export const FAKE_OUTBOUND_REFUSED = "local_e2e_fake_outbound_refused";

/** The fake's outbound transport: the worker's own origin only, through `send`. */
export function fakeOutbound(workerOrigin, send = fetch) {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const target = new URL(request.url).origin;
    if (target !== workerOrigin) throw new Error(`${FAKE_OUTBOUND_REFUSED}: ${request.url} is not the local worker ${workerOrigin}`);
    return send(request);
  };
}

/**
 * The seeded fake for one run. `seed` is the launcher's (secret) seed; the
 * fake only ever sees fakeIdSeed(seed). `vars`/`secrets` are the launcher's resolved
 * bindings (overrides.mjs resolveBindings); the seed is applied through the
 * fake's own control plane, so a bad seed fails the start, loudly.
 */
export async function createLocalFake({ seed, origin, vars, secrets, outbound = fakeOutbound(origin) }) {
  const fake = createFake({ seed: fakeIdSeed(seed), modules: MODULES, outbound });
  const res = await fake.handle(
    new Request("http://127.0.0.1/__fake/seed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(localSeed({ origin, vars, secrets })),
    }),
    { allowControl: true, caller: "launcher" },
  );
  if (res.status !== 200) throw new Error(`seeding the local fake failed (${res.status}): ${await res.text()}`);
  return fake;
}
