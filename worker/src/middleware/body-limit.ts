// worker/src/middleware/body-limit.ts
// SR-02: the /v1 request body cap. Mounted first on v1 (v1.ts), ahead of auth
// and every validator: @hono/zod-openapi's validators call c.req.json() on an
// unbounded stream, so without this one member could store megabytes per row
// (and an unauthenticated caller could make the worker buffer megabytes before
// its 401). 64 KB is ≥ 1.6× the largest task the field caps allow and > 25×
// any real body (plan internal design notes §3).
//
// The bytes are COUNTED. A content-length header over the cap refuses early
// without reading, but the header never lets a body through: a chunked body,
// or one whose header understates it, is read only up to the cap and refused
// past it (SR-35's lesson: booking/route.ts trusts the header and is bounded
// only by Cloudflare's edge). Under the cap the buffered bytes are re-wrapped
// as c.req.raw, as hono's own bodyLimit does, so the validators see the same
// body.
//
// Ordering: 413 comes before 401/403 (auth), before the SR-01 scope check and
// before any body validation, so an oversized write is refused whoever sends
// it and nothing about the caller is revealed.
import type { MiddlewareHandler } from "hono";

export const V1_MAX_BODY_BYTES = 65_536;

/** v1-relative paths, matched exactly, the cap does not apply to: the two
 *  provider push endpoints. The Graph webhook takes batched notifications,
 *  already bounded by work in webhooks/microsoft-calendar.ts (SR-21 is out of
 *  scope); the Google one has no body. Not a prefix: /webhook/subscribe
 *  (subscribeWebhook) is a bearer op and is capped like any other. Pinned by
 *  test/auth/sr-02-request-limits.test.ts. */
export const BODY_LIMIT_EXEMPT: ReadonlySet<string> = new Set([
  "/webhook/google-calendar",
  "/webhook/microsoft-calendar",
]);
/** A GET or HEAD Request can't carry a body, so re-wrapping one would throw. */
const BODYLESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** The live app mounts v1 at /v1; tests call v1.request with v1-relative paths. */
function v1RelativePath(path: string): string {
  return path.replace(/^\/v1(?=\/)/, "");
}

export const v1BodyLimit: MiddlewareHandler = async (c, next) => {
  const raw = c.req.raw;
  if (!raw.body || BODYLESS_METHODS.has(raw.method.toUpperCase())) return next();
  if (BODY_LIMIT_EXEMPT.has(v1RelativePath(c.req.path))) return next();

  const tooLarge = () => c.json({ error: "body_too_large", max_bytes: V1_MAX_BODY_BYTES }, 413);

  const declared = raw.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > V1_MAX_BODY_BYTES) {
    return tooLarge();
  }

  const reader = raw.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > V1_MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  c.req.raw = new Request(raw, { body });
  return next();
};
