/// <reference types="vite/client" />
// The provider boundary (plan internal design notes
// "The contract being restored"): core code calls generic interfaces; Google
// and Microsoft implement them under providers/ and index-providers.ts (the
// factory) builds them. Outside those, only the scope-string tables and the
// identity-provider implementations may name a provider API, so no provider
// HTTP call and no concrete-provider import lives in core, and core decides
// provider policy from providers/provider-traits.ts, never from a provider's
// name. A raw-source scan, the idiom of test/index-providers.test.ts.
//
// Every exemption below is keyed on the file AND the exact thing exempted
// (an import's module, a branch's expression), never on a whole file: a new
// leak in an exempted file still fails.
import { describe, it, expect } from "vitest";

const sources = import.meta.glob("../../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** Path relative to src/, e.g. "delegations/discover.ts". */
const rel = (p: string) => p.replace(/^\.\.\/\.\.\/src\//, "");

const all = Object.entries(sources).map(([p, src]) => [rel(p), src] as const);

/** Everything outside providers/ and the factory. */
const outsideProviders = all.filter(([p]) => !p.startsWith("providers/") && p !== "index-providers.ts");

/** The scope tables and the identity-provider implementations may name
 *  provider APIs (hosts) and compare provider names (their own tables). */
const IDENTITY_AND_SCOPES = new Set([
  "auth/google-identity-provider.ts",
  "auth/microsoft-identity-provider.ts",
  "auth/scope-check.ts",
  "auth/delegation-scopes.ts",
]);

const core = outsideProviders.filter(([p]) => !IDENTITY_AND_SCOPES.has(p));

const PROVIDER_HOST = /graph\.microsoft\.com\/v1\.0|googleapis\.com\/(calendar|gmail)|gmail\.googleapis\.com/;

/** An import (static, re-export or dynamic) of a concrete provider module;
 *  group 1 is the module specifier. */
const CONCRETE_IMPORT =
  /\b(?:from|import)\s*\(?\s*["']([^"']*providers\/(?:google-|microsoft-|gmail-|graph-)[^"']*)["']/g;
/** Concrete-provider exports named by core even without importing their
 *  module (gate 2 of the plan). */
const CONCRETE_NAME = /\b(?:MicrosoftGraphNotificationProvider|gmailSendAsStatus|OPTICAL_DONE_CATEGORY)\b/g;

/** Concrete-provider imports allowed outside providers/ and the factory,
 *  keyed on (file, module). Empty: core reaches providers through the
 *  factory and provider-traits.ts. */
const CONCRETE_IMPORT_ALLOWED: ReadonlyArray<{ file: string; module: string }> = [];

/** A comparison against a provider's name, in either order; the match is the
 *  whole comparison expression. */
const NAME_BRANCH =
  /[\w$.?]+\s*(?:===|!==)\s*["'](?:google|microsoft)["']|["'](?:google|microsoft)["']\s*(?:===|!==)\s*[\w$.?]+/g;

/** Name branches left in core, keyed on (file, exact expression): D9 and
 *  D10 (pre-existing admin branches, deferred to the internal backlog) and D11 (the
 *  webhook route per provider is routing, not policy). Each expected exactly
 *  once. */
const NAME_BRANCH_ALLOWED: ReadonlyArray<{ file: string; expr: string }> = [
  { file: "admin/identity-rebind-route.ts", expr: `target.provider === "google"` },
  { file: "admin/stop-channel-route.ts", expr: `providerName !== "microsoft"` },
  { file: "webhooks/callback-url.ts", expr: `provider === "microsoft"` },
];

/** A provider name compared in SQL (`= 'microsoft'`, `<> 'google'`, either
 *  order, or inside an IN list). Core writes ANCHORING_PROVIDERS_SQL or
 *  binds the provider in hand instead. */
const SQL_NAME = /(?:=|<>|!=)\s*'(?:google|microsoft)'|'(?:google|microsoft)'\s*(?:=|<>|!=)|\bIN\s*\([^)]*'(?:google|microsoft)'/gi;

/** Graph's private-access vocabulary (gate 6). */
const PRIVATE_ACCESS_VOCAB = /calendarPermissions|canViewPrivateItems|delegateWith(?:out)?PrivateEventAccess/g;

/** Every module specifier a source imports (static, re-export, dynamic,
 *  require); group 1 is the specifier. */
const ANY_IMPORT = /\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g;

/** L14 (internal design notes): the fake upstream
 *  (`calendar-mocks`, a devDependency), the local launcher (`worker/local/`)
 *  and the provider contract tests' world (`worker/test/local-fake/`, which
 *  imports the fake) never reach the worker bundle. `file` is relative to
 *  src/; a relative specifier is resolved from it, so `../local/x` from
 *  `index.ts` is caught while `./util/local-time` or `./local` inside src/
 *  stay legal. */
function localE2eImport(file: string, spec: string): boolean {
  if (spec === "calendar-mocks" || spec.startsWith("calendar-mocks/")) return true;
  if (!spec.startsWith(".")) return false;
  // Path from worker/, e.g. ["src", "auth"] for a file in src/auth/.
  const parts = ["src", ...file.split("/").slice(0, -1)];
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts[0] === "local" || (parts[0] === "test" && parts[1] === "local-fake");
}

const hitsOf = (files: ReadonlyArray<readonly [string, string]>, re: RegExp, group = 0) =>
  files.flatMap(([p, src]) => [...src.matchAll(re)].map((m) => ({ file: p, text: m[group]! })));

describe("provider boundary", () => {
  it("the scan sees the source tree", () => {
    const paths = core.map(([p]) => p);
    expect(paths).toContain("delegations/verify-access.ts");
    expect(paths).toContain("delegations/discover.ts");
    expect(paths).not.toContain("index-providers.ts");
    expect(outsideProviders.map(([p]) => p)).toContain("auth/scope-check.ts");
    expect(all.map(([p]) => p)).toContain("providers/google-calendar-provider.ts");
  });

  it("no provider API host is named outside providers/, the factory, the scope tables and the identity providers", () => {
    const hits = core.filter(([, src]) => PROVIDER_HOST.test(src)).map(([p]) => p);
    expect(hits).toEqual([]);
  });

  it("no concrete provider is imported outside providers/ and the factory, except an allowed (file, module)", () => {
    const allowed = (h: { file: string; text: string }) =>
      CONCRETE_IMPORT_ALLOWED.some((a) => a.file === h.file && a.module === h.text);
    const hits = hitsOf(outsideProviders, CONCRETE_IMPORT, 1).filter((h) => !allowed(h));
    expect(hits).toEqual([]);
  });

  it("no concrete provider export is named outside providers/ and the factory", () => {
    expect(hitsOf(outsideProviders, CONCRETE_NAME)).toEqual([]);
  });

  it("core branches on a provider's name only at the allowed (file, expression) sites (D9-D11)", () => {
    const hits = hitsOf(core, NAME_BRANCH).map((h) => ({ file: h.file, expr: h.text }));
    const order = (a: { file: string; expr: string }, b: { file: string; expr: string }) =>
      `${a.file}\n${a.expr}`.localeCompare(`${b.file}\n${b.expr}`);
    expect(hits.sort(order)).toEqual([...NAME_BRANCH_ALLOWED].sort(order));
  });

  it("no provider name is compared in SQL outside providers/ and the factory", () => {
    expect(hitsOf(outsideProviders, SQL_NAME)).toEqual([]);
  });

  // Gate 6 (phase 2, decision 37): how a provider says a delegate sees
  // private events (Graph calendarPermissions roles, a calendar's
  // canViewPrivateItems) is the provider's business; core reads
  // DelegationProvider.readDelegatePrivateAccess and providerTraits
  // privateAccess. Comments included, so the vocabulary can't drift back.
  it("no Graph private-access vocabulary outside providers/", () => {
    const hits = hitsOf(all.filter(([p]) => !p.startsWith("providers/")), PRIVATE_ACCESS_VOCAB).map((h) => h.file);
    expect(hits).toEqual([]);
  });

  it("the import pattern catches static, re-export and dynamic forms and yields the module", () => {
    for (const s of [
      `import { x } from "../providers/google-calendar-provider";`,
      `export { y } from '../providers/microsoft-delegation-provider';`,
      `const m = await import("../providers/gmail-notification-provider");`,
      `import type { Z } from "../providers/graph-event-mapping";`,
    ]) expect([...s.matchAll(CONCRETE_IMPORT)].map((m) => m[1]), s).toHaveLength(1);
    expect([...`import { a } from "../providers/graph-event-mapping";`.matchAll(CONCRETE_IMPORT)][0]![1])
      .toBe("../providers/graph-event-mapping");
    for (const s of [
      `import type { DelegationProvider } from "../providers/delegation-provider";`,
      `import type { ProviderName } from "../providers/provider-name";`,
      `import { providerTraits } from "../providers/provider-traits";`,
      `// see providers/google-delegation-provider.ts`,
    ]) expect([...s.matchAll(CONCRETE_IMPORT)], s).toEqual([]);
  });

  it("src/ never imports calendar-mocks or worker/local/ (L14)", () => {
    const hits = hitsOf(all, ANY_IMPORT, 1).filter((h) => localE2eImport(h.file, h.text));
    expect(hits).toEqual([]);
  });

  it("the local-e2e import check catches the fake and the launcher, in every form, and nothing else", () => {
    const caught = (file: string, s: string) =>
      [...s.matchAll(ANY_IMPORT)].some((m) => localE2eImport(file, m[1]!));
    for (const [file, s] of [
      ["index.ts", `import { createFake } from "calendar-mocks";`],
      ["providers/x.ts", `export { y } from 'calendar-mocks/server';`],
      ["index.ts", `const m = await import("../local/launch.mjs");`],
      ["auth/deep/x.ts", `import o from "../../../local/overrides.mjs";`],
      ["index.ts", `const r = require("../local/outbound.mjs");`],
      ["providers/x.ts", `import { createWorld } from "../../test/local-fake/fake-world";`],
    ] as const) expect(caught(file, s), s).toBe(true);
    for (const [file, s] of [
      ["index.ts", `import { x } from "./util/local-time";`],
      ["util/x.ts", `import { y } from "./local";`],
      ["index.ts", `import { Hono } from "hono";`],
      ["index.ts", `import { env } from "cloudflare:workers";`],
      ["index.ts", `// the fake (calendar-mocks) is a devDependency`],
      ["util/x.ts", `import { y } from "./test/local-fake";`],
    ] as const) expect(caught(file, s), s).toBe(false);
  });

  it("the name-branch pattern catches both orders and yields the whole comparison", () => {
    const m = (s: string) => [...s.matchAll(NAME_BRANCH)].map((x) => x[0]);
    expect(m(`if (row.provider === "microsoft") {`)).toEqual([`row.provider === "microsoft"`]);
    expect(m(`if (grant?.provider !== 'google') {`)).toEqual([`grant?.provider !== 'google'`]);
    expect(m(`if ("microsoft" === p) {`)).toEqual([`"microsoft" === p`]);
    expect(m(`const n: ProviderName = "google";`)).toEqual([]);
    expect(m(`z.enum(["google", "microsoft"])`)).toEqual([]);
  });

  it("the SQL pattern catches =, <>, either order and IN lists, not a COALESCE default", () => {
    for (const s of [
      `WHERE provider = 'microsoft'`,
      `AND provider <> 'google'`,
      `AND ? = 'microsoft'`,
      `WHERE 'microsoft' = provider`,
      `WHERE provider IN ('google', 'microsoft')`,
    ]) expect([...s.matchAll(SQL_NAME)], s).toHaveLength(1);
    for (const s of [
      `COALESCE(provider, 'google') <> ?`,
      "provider IN (${ANCHORING_PROVIDERS_SQL})",
      `provider = ?`,
    ]) expect([...s.matchAll(SQL_NAME)], s).toEqual([]);
  });
});
