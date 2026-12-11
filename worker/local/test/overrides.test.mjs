// The one reviewed override list (worker/local/overrides.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  overrideVars, deriveSecrets, resolveBindings, SECRET_NAMES, PROTECTED_NAMES, TURNSTILE_ALWAYS_PASS_SECRET,
} from "../overrides.mjs";

const ORIGIN = "http://127.0.0.1:18901";

test("override vars point every identity at the loopback worker and the fake cast", () => {
  const v = overrideVars(ORIGIN);
  assert.equal(v.OAUTH_ISSUER, ORIGIN);
  assert.equal(v.GOOGLE_OAUTH_REDIRECT_URI, `${ORIGIN}/auth/callback`);
  assert.equal(v.SOLVER_ENGINE, "worker");
  assert.equal(v.BOOKING_DECLINE_GRACE_MINUTES, "1");
  assert.equal(v.DEBUG_LOG, "true");
  assert.equal(v.MICROSOFT_TENANT, "common");
  assert.match(v.GOOGLE_OAUTH_CLIENT_ID, /\.test$/);
  assert.match(v.MICROSOFT_OAUTH_CLIENT_ID, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  // Only reserved test addresses (public release rule).
  for (const addr of `${v.MEMBERSHIP_ALLOWLIST},${v.OPERATOR_EMAIL}`.split(",")) {
    assert.match(addr.trim(), /@example\.test$/, addr);
  }
  // Not an Env field (S0 gotcha): channel tokens are per row.
  assert.equal("WEBHOOK_CHANNEL_TOKEN" in v, false);
});

test("secrets are derived deterministically from the seed, distinct per name and per seed", () => {
  const a = deriveSecrets("seed-a");
  const a2 = deriveSecrets("seed-a");
  const b = deriveSecrets("seed-b");
  assert.deepEqual(a, a2);
  assert.deepEqual(Object.keys(a).sort(), [...SECRET_NAMES].sort());
  assert.equal(a.TURNSTILE_SECRET, TURNSTILE_ALWAYS_PASS_SECRET);
  const derived = SECRET_NAMES.filter((n) => n !== "TURNSTILE_SECRET");
  assert.equal(new Set(derived.map((n) => a[n])).size, derived.length, "distinct per name");
  for (const n of derived) {
    assert.notEqual(a[n], b[n], `${n} differs per seed`);
    assert.ok(a[n].length >= 40, `${n} is long enough`);
  }
  // The split keys are set, like the deployed dev and trial posture.
  for (const n of ["HASHING_KEY", "ENCRYPTION_KEY", "HMAC_KEY", "TOKEN_HASH_PEPPER"]) assert.ok(n in a, n);
});

test("deriveSecrets refuses an empty seed", () => {
  assert.throws(() => deriveSecrets(""), /seed/);
});

test("resolveBindings: toml vars, then overrides, then flags; secrets kept apart", () => {
  const { vars, secrets } = resolveBindings({
    tomlVars: { OAUTH_ISSUER: "https://scheduler.example.com", MS_PROVIDER_ENABLED: "false", KEEP: "x" },
    origin: ORIGIN,
    seed: "s",
    flags: { MS_PROVIDER_ENABLED: "true" },
  });
  assert.equal(vars.OAUTH_ISSUER, ORIGIN);
  assert.equal(vars.MS_PROVIDER_ENABLED, "true");
  assert.equal(vars.KEEP, "x");
  assert.deepEqual(secrets, deriveSecrets("s"));
  for (const n of SECRET_NAMES) assert.equal(n in vars, false, `${n} is not a var`);
});

test("a flag can never replace an override or a secret", () => {
  for (const name of ["OAUTH_ISSUER", "SOLVER_ENGINE", "TOKEN_HASH_PEPPER", "OPERATOR_EMAIL", "HMAC_KEY"]) {
    assert.ok(PROTECTED_NAMES.has(name), name);
    assert.throws(
      () => resolveBindings({ tomlVars: {}, origin: ORIGIN, seed: "s", flags: { [name]: "x" } }),
      /protected/,
      name,
    );
  }
});

test("a flag must be an upper-case name with a string value", () => {
  assert.throws(() => resolveBindings({ tomlVars: {}, origin: ORIGIN, seed: "s", flags: { lower: "x" } }), /name/);
  assert.throws(() => resolveBindings({ tomlVars: {}, origin: ORIGIN, seed: "s", flags: { X_FLAG: true } }), /string/);
});

test("MEMBERSHIP_ALLOWLIST: a flag may narrow it inside the cast's domain (delisting), never widen it past", () => {
  assert.equal(PROTECTED_NAMES.has("MEMBERSHIP_ALLOWLIST"), false);
  const narrowed = "ga@example.test, gc@example.test,mx@other.example.test,*@example.test";
  const { vars } = resolveBindings({ tomlVars: {}, origin: ORIGIN, seed: "s", flags: { MEMBERSHIP_ALLOWLIST: narrowed } });
  assert.equal(vars.MEMBERSHIP_ALLOWLIST, narrowed);
  for (const bad of [
    "", " , ", "victor@example.com", "ga@example.test,someone@gmail.com", "*@example.com", "*@notexample.test",
    "ga@example.test.evil.com",
  ]) {
    assert.throws(
      () => resolveBindings({ tomlVars: {}, origin: ORIGIN, seed: "s", flags: { MEMBERSHIP_ALLOWLIST: bad } }),
      /MEMBERSHIP_ALLOWLIST/,
      JSON.stringify(bad),
    );
  }
});
