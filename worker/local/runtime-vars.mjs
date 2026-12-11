// Feature vars on a RUNNING local stack (plan internal design notes,
// "Local-only scenarios"): `POST /__fake/local-vars {"set": {NAME: "value" | null}}`
// on the FAKE's port restarts the worker (Miniflare setOptions) on the
// launch flags with these changes merged in (null drops a flag back to the
// env block's value). Same seed, same state dir, same fake and clock offset,
// so minted tokens and D1 rows survive; only in-memory isolate state is lost,
// as on a redeploy. A local-only scenario uses it to delist a user (a narrower
// MEMBERSHIP_ALLOWLIST) or turn a sweep on mid-run; the names are checked
// exactly as `--flag` checks them (overrides.mjs resolveBindings), so the
// override list and the secrets stay out of reach.
//
// Why the fake's port: the worker origin's /__local/* is served from inside
// workerd (the control worker), and a restart of workerd can't answer the
// request that asked for it. The fake's port is the launcher's own Node
// server, which already takes the launcher's clock jump (/__fake/clock).
// GET /__local/vars on the worker origin still reads what is in force.
import { isLoopbackHost } from "calendar-mocks";

/** The launcher's route on the fake's port (not a calendar-mocks route). */
export const VARS_PATH = "/__fake/local-vars";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function invalidFlags(message) {
  const err = new Error(message);
  err.code = "invalid_flags";
  return err;
}

/**
 * The flags in force and the one way to change them. `resolve(flags)` turns
 * a full flag set into bindings, throwing on a refused name or value;
 * `apply(resolved)` restarts the worker on them. Changes run one at a time;
 * a refused set or a failed restart leaves the flags as they were.
 */
export function createVarsControl({ initialFlags = {}, resolve, apply }) {
  let flags = { ...initialFlags };
  let chain = Promise.resolve();
  const change = async (changes) => {
    if (changes === null || typeof changes !== "object" || Array.isArray(changes)) {
      throw invalidFlags("`set` must be an object of NAME: value (a string, or null to drop the flag)");
    }
    const next = { ...flags };
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) delete next[name];
      else if (typeof value === "string") next[name] = value;
      else throw invalidFlags(`flag ${name} must be a string or null`);
    }
    let resolved;
    try {
      resolved = resolve(next);
    } catch (err) {
      throw invalidFlags(err.message);
    }
    await apply(resolved);
    flags = next;
    return { ...flags };
  };
  const launch = { ...initialFlags };
  const same = (a, b) => {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
  };
  // Back to the launch flags (a snapshot restore in place: the snapshot was
  // taken on them). Nothing to restart when they are in force already.
  const reset = async () => {
    if (same(flags, launch)) return { ...flags };
    await apply(resolve({ ...launch }));
    flags = { ...launch };
    return { ...flags };
  };
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };
  return {
    flags: () => ({ ...flags }),
    launchFlags: () => ({ ...launch }),
    /** True when the flags in force are not the launch flags. */
    changed: () => !same(flags, launch),
    set: (changes) => serial(() => change(changes)),
    reset: () => serial(reset),
  };
}

/** The route: loopback on the fake's own port only (a DNS-rebinding page
 *  can't reach it), JSON only (a form POST can't), then `{set}`. */
export async function handleVarsPost(request, control, { port }) {
  const url = new URL(request.url);
  if (!isLoopbackHost(url.hostname) || url.port !== String(port)) {
    return json({ error: "local_e2e_vars_forbidden", message: `vars change on loopback port ${port} only` }, 403);
  }
  const type = request.headers.get("content-type");
  if (type === null || type.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json({ error: "unsupported_media_type", message: "a vars change needs content-type: application/json" }, 415);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json", message: "the body is not JSON" }, 400);
  }
  if (body === null || typeof body !== "object" || !("set" in body)) {
    return json({ error: "invalid_flags", message: 'the body is {"set": {NAME: value | null}}' }, 400);
  }
  try {
    return json({ ok: true, flags: await control.set(body.set) });
  } catch (err) {
    if (err.code === "invalid_flags") return json({ error: "invalid_flags", message: err.message }, 400);
    return json({ error: "local_e2e_restart_failed", message: err.message }, 500);
  }
}

/** What the fake's port serves: the fake, except that a loopback
 *  `POST /__fake/local-vars` is the launcher's vars change. */
export function varsAwareServeTarget(inner, control, { port }) {
  return {
    async handle(request, context) {
      const url = new URL(request.url);
      if (request.method.toUpperCase() !== "POST" || url.pathname !== VARS_PATH || context?.allowControl !== true) {
        return inner.handle(request, context);
      }
      return handleVarsPost(request, control, { port });
    },
  };
}
