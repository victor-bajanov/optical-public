// The fake upstream side of the local e2e stack: which upstream hosts the
// worker may reach, the fail-closed outbound router (calendar-mocks F3) and
// the default fake (calendar-mocks with the provider modules mounted so far).
//
// Plan internal design notes, decisions L2/L3/L13. Every
// fetch the worker makes (request handler, waitUntil, Durable Object fetch and
// alarm, EngineRpc, scheduled, timers) reaches the router through Miniflare's
// `outboundService`. A host in UPSTREAM_HOSTS goes to the fake; anything else,
// an IP literal or plain http answers `599 local_e2e_outbound_refused` and is
// logged. Nothing here can reach the network: the router has no fallthrough to
// fetch().
import {
  createOutboundRouter,
  miniflareOutboundService,
  OUTBOUND_REFUSED_ERROR,
  OUTBOUND_REFUSED_STATUS,
  serve,
} from "calendar-mocks";
import { createLocalFake } from "./fake-config.mjs";

export { createOutboundRouter, miniflareOutboundService, OUTBOUND_REFUSED_ERROR, OUTBOUND_REFUSED_STATUS, serve };

/** Upstream hosts the worker calls, all served by the fake. A new upstream in
 *  worker/src/ fails test/upstream.test.mjs until it is listed here (or in
 *  NOT_FETCHED_HOSTS). */
export const UPSTREAM_HOSTS = Object.freeze([
  // Google: OAuth, userinfo (and its OIDC twin a redirect can name), Calendar, Gmail.
  "accounts.google.com",
  "oauth2.googleapis.com",
  "openidconnect.googleapis.com",
  "www.googleapis.com",
  "gmail.googleapis.com",
  // Microsoft: Entra and Graph.
  "login.microsoftonline.com",
  "graph.microsoft.com",
  // Aux: Turnstile siteverify, SMTP2GO system mail.
  "challenges.cloudflare.com",
  "api.smtp2go.com",
]);

/** Hosts the worker source names only in links, pages or help text, never in
 *  a fetch. Locally a fetch to one would be refused like any unknown host. */
export const NOT_FETCHED_HOSTS = Object.freeze([
  "developers.google.com",
  "myapps.microsoft.com",
  "account.live.com",
  "cdn.plot.ly",
]);

/** The fake the launcher runs when the caller supplies none: calendar-mocks
 *  with every provider module mounted and seeded for a worker on `origin`
 *  with these resolved `vars` and `secrets` (fake-config.mjs). */
export async function defaultUpstream({ seed, origin, vars, secrets }) {
  return createLocalFake({ seed: seed ?? "optical-local-e2e", origin, vars, secrets });
}

/**
 * The router for one run: every upstream host → `upstream` (a calendar-mocks
 * fake or any `{ handle(req, ctx) }`), with `onExchange` hearing every routed
 * call and `onRefuse` every refusal.
 */
export function upstreamRouter({ upstream, onRefuse, onExchange = () => {} }) {
  const target = {
    async handle(request, context) {
      const started = Date.now();
      let response;
      try {
        response = await upstream.handle(request, context);
      } catch (err) {
        response = new Response(JSON.stringify({ error: "local_e2e_upstream_threw", message: String(err) }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      onExchange({ request, response, started, done: Date.now() });
      return response;
    },
  };
  return createOutboundRouter({
    hosts: Object.fromEntries(UPSTREAM_HOSTS.map((h) => [h, target])),
    caller: "app",
    onRefuse,
  });
}
