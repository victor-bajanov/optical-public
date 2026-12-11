// Runtime conformance test: a tiny auxiliary worker for the origins the real worker lacks
// (a fetch inside a setTimeout callback) and a second, synthetic DO alarm. It
// runs under the same outboundService router as the real worker.
import { DurableObject } from "cloudflare:workers";

export class AlarmProbe extends DurableObject {
  async arm() {
    await this.ctx.storage.setAlarm(Date.now() + 200);
  }
  async alarm() {
    await fetch("https://www.googleapis.com/conformance-probe/do-alarm");
  }
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.pathname === "/timeout") {
      ctx.waitUntil(new Promise((resolve) => setTimeout(() => {
        fetch("https://www.googleapis.com/conformance-probe/set-timeout").then(resolve, resolve);
      }, 100)));
      return new Response("armed");
    }
    if (u.pathname === "/alarm") {
      await env.PROBE.get(env.PROBE.idFromName("x")).arm();
      return new Response("armed");
    }
    if (u.pathname === "/unknown") {
      const r = await fetch("https://unknown-upstream.example.net/direct");
      return new Response(String(r.status));
    }
    if (u.pathname === "/ip-literal") {
      const r = await fetch("https://1.1.1.1/");
      return new Response(String(r.status));
    }
    if (u.pathname === "/plain-http") {
      const r = await fetch("http://www.googleapis.com/plain");
      return new Response(String(r.status));
    }
    if (u.pathname === "/connect") {
      // A raw TCP socket (cloudflare:sockets) is NOT a fetch: check whether
      // the outbound hook sees it at all.
      try {
        const { connect } = await import("cloudflare:sockets");
        const s = connect({ hostname: "unknown-upstream.example.net", port: 443 });
        await s.opened;
        return new Response("opened");
      } catch (e) {
        return new Response("socket_error: " + String(e), { status: 502 });
      }
    }
    return new Response("aux", { status: 404 });
  },
};
