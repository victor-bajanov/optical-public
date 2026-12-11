// THE override list for the local e2e stack (plan
// internal design notes, decision L5 and "Launcher"). The
// local worker runs a real env block of wrangler.toml (one of ALLOWED_ENVS in
// safety.mjs); this file is the whole, reviewed list of what differs. Keep it
// short: a var that isn't here comes from the env block, so the local stack
// can't drift from the deployment it mirrors.
//
// Everything here is fake-only: reserved test addresses (example.test) and
// throwaway keys valid only against a loopback worker.
import { createHmac } from "node:crypto";

/** The fake cast's domain. Every local account lives under it. */
export const CAST_DOMAIN = "example.test";

/** Cloudflare's documented always-pass Turnstile test secret. The fake answers
 *  siteverify anyway; this keeps the value from looking like a real secret. */
export const TURNSTILE_ALWAYS_PASS_SECRET = "1x0000000000000000000000000000000AA";

/**
 * The plain-text overrides, for a worker served on `origin`
 * (e.g. "http://127.0.0.1:18787").
 */
export function overrideVars(origin) {
  return {
    // Every emailed link, webhook callback, redirect URI and the
    // optical_deployment stamp point at the local worker.
    OAUTH_ISSUER: origin,
    GOOGLE_OAUTH_REDIRECT_URI: `${origin}/auth/callback`,
    GOOGLE_OAUTH_CLIENT_ID: "local-e2e.apps.googleusercontent.test",
    // A real-looking (non-placeholder) id, so /oauth/authorize offers
    // Microsoft wherever the env block enables it.
    MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-4000-8000-00000000c11d",
    MICROSOFT_TENANT: "common",
    // The fake cast: anyone at the reserved domain is a member, and the A
    // account of each provider is an operator (an admin).
    MEMBERSHIP_ALLOWLIST: `*@${CAST_DOMAIN}`,
    OPERATOR_EMAIL: `ga@${CAST_DOMAIN},ma@${CAST_DOMAIN}`,
    // Engine only, in-process (decision L6); SOLVER is bound to a refusing
    // fetcher by the launcher, so a container call can never leave.
    SOLVER_ENGINE: "worker",
    BOOKING_DECLINE_GRACE_MINUTES: "1",
    DEBUG_LOG: "true",
  };
}

/** Secret names the launcher sets, each derived from the run's seed. The
 *  split keys (HASHING/ENCRYPTION/HMAC_KEY) are set too, distinct from the
 *  pepper, as dev and trial deploy them, so a path that keys off the wrong
 *  one fails locally the way it would on dev. */
export const SECRET_NAMES = Object.freeze([
  "TOKEN_HASH_PEPPER",
  "HASHING_KEY",
  "ENCRYPTION_KEY",
  "HMAC_KEY",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "MICROSOFT_OAUTH_CLIENT_SECRET",
  "SYSTEM_MAIL_API_KEY",
  "TURNSTILE_SECRET",
]);

/**
 * The run's secrets, derived deterministically from `seed` (HMAC-SHA256 per
 * name). Keys must outlive a restart: the state dir holds bearer hashes and
 * ciphertexts made with them, so every start on one state dir (and a snapshot
 * restore) passes the same seed. Never written to disk by the launcher.
 */
export function deriveSecrets(seed) {
  if (typeof seed !== "string" || seed.length === 0) throw new Error("deriveSecrets needs a non-empty seed");
  const out = {};
  for (const name of SECRET_NAMES) {
    out[name] =
      name === "TURNSTILE_SECRET"
        ? TURNSTILE_ALWAYS_PASS_SECRET
        : createHmac("sha256", seed).update(`optical-local-e2e:${name}`).digest("base64url");
  }
  return out;
}

/** Overrides a flag may still replace, each with the guard its value must
 *  pass. MEMBERSHIP_ALLOWLIST: a local-only scenario delists a cast member
 *  (bin/local-scenarios/lifecycle.py), which takes a narrower list. The guard
 *  keeps it inside the cast's reserved domain (an exact address or
 *  `*@` a domain under it) and non-empty, so a flag can narrow the list but
 *  never admit a real address or switch the allow-list off. */
const CAST_ENTRY = new RegExp(`^(\\*|[^@\\s*]+)@([a-z0-9-]+\\.)*${CAST_DOMAIN.replace(".", "\\.")}$`, "i");
export const REPLACEABLE_OVERRIDES = Object.freeze({
  MEMBERSHIP_ALLOWLIST(value) {
    const entries = value.split(",").map((e) => e.trim()).filter(Boolean);
    if (entries.length === 0) throw new Error("flag MEMBERSHIP_ALLOWLIST must name at least one cast address");
    const off = entries.filter((e) => !CAST_ENTRY.test(e));
    if (off.length > 0) {
      throw new Error(`flag MEMBERSHIP_ALLOWLIST may name only addresses at ${CAST_DOMAIN}, not ${off.join(", ")}`);
    }
  },
});

/** Names no flag may set: the overrides above (bar REPLACEABLE_OVERRIDES)
 *  and every secret. */
export const PROTECTED_NAMES = new Set(
  [...Object.keys(overrideVars("http://127.0.0.1")), ...SECRET_NAMES].filter((n) => !(n in REPLACEABLE_OVERRIDES)),
);

const FLAG_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * The worker's bindings: the env block's vars, then the overrides, then
 * `flags` (feature flags a local-only scenario or the conformance test turns
 * on; never a protected name; a replaceable override only past its guard). Secrets come back separately so /__local/vars
 * can list them without values.
 */
export function resolveBindings({ tomlVars, origin, seed, flags = {} }) {
  for (const [name, value] of Object.entries(flags)) {
    if (!FLAG_NAME.test(name)) throw new Error(`flag name ${JSON.stringify(name)} is not an upper-case var name`);
    if (PROTECTED_NAMES.has(name)) throw new Error(`flag ${name} is protected: it is set by worker/local/overrides.mjs`);
    if (typeof value !== "string") throw new Error(`flag ${name} must be a string, as wrangler vars are`);
    REPLACEABLE_OVERRIDES[name]?.(value);
  }
  const secrets = deriveSecrets(seed);
  const vars = { ...tomlVars, ...overrideVars(origin), ...flags };
  for (const name of SECRET_NAMES) delete vars[name];
  return { vars, secrets };
}
