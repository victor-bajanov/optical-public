// The versions the local e2e launcher was verified against
// (internal design notes, "S0 findings"). The launcher
// drives Miniflare directly and uses wrangler for the bundle, the toml-to-
// bindings conversion and the D1 CLI, so it depends on both APIs: it refuses
// to start on any other wrangler or nested miniflare.
//
// Upgrade check: bump wrangler in worker/package.json AND these constants in
// one PR, then run `npm run test:local-conformance` (the S0 table against a
// stub fake, under the no-egress sandbox) and the full local suite. A wrangler
// that breaks the outbound hook fails there, never in production.
//
// Pure constants and functions: test/config/local-e2e-pins.test.ts imports
// this file inside the workers pool.

export const WRANGLER_VERSION = "4.92.0";
export const MINIFLARE_VERSION = "4.20260515.0";

export const UPGRADE_CHECK =
  "bump wrangler in worker/package.json and WRANGLER_VERSION/MINIFLARE_VERSION in worker/local/versions.mjs " +
  "together, then run `npm run test:local-conformance` (runtime conformance test) before trusting the local stack";

/**
 * Refuses (throws) unless the installed wrangler and its nested miniflare are
 * the verified pair.
 * @param {{ wrangler: string, miniflare: string }} installed
 */
export function checkVersions(installed) {
  const problems = [];
  if (installed.wrangler !== WRANGLER_VERSION) {
    problems.push(`wrangler ${installed.wrangler} (verified: ${WRANGLER_VERSION})`);
  }
  if (installed.miniflare !== MINIFLARE_VERSION) {
    problems.push(`miniflare ${installed.miniflare} (verified: ${MINIFLARE_VERSION})`);
  }
  if (problems.length > 0) {
    throw new Error(`local e2e launcher refuses to start on ${problems.join(" and ")}. Upgrade check: ${UPGRADE_CHECK}.`);
  }
}

const PINNED_GIT = /^git\+(?:ssh|https):\/\/[^\s#]+\.git#[0-9a-f]{40}$/;

/** True only for a `git+ssh://…git#<40 lowercase hex>` (or git+https)
 *  dependency spec: never a branch, tag, short SHA, range or file: path. */
export function isPinnedGitSha(spec) {
  return typeof spec === "string" && PINNED_GIT.test(spec);
}
