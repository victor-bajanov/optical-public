// Delegated access, decision 37, the privacy lens (simplify W2 items 8 and
// 9): requireSubjectOrPrincipal decides once per request whether the reply
// must hide the owner's private titles (`c.var.hidePrivate`, from the
// access_role resolveActAs read with the owner) and who the delegate is
// (`c.var.delegateSubject`, null unless acting for someone else). Handlers
// read those instead of re-deriving them. The route walk below keeps every
// /v1 op whose reply can carry an event title on the lens, so a new handler
// can't silently skip it.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { OpenAPIHono } from "@hono/zod-openapi";
import { requireSubjectOrPrincipal } from "../../src/middleware/require-subject";
import { buildOpenApiDocument } from "../../src/schema/openapi-document";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, type DelegationAccessRole } from "../../src/db/delegations";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const G_DELEGATION = [
  "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send", ...DELEGATION_SCOPES.google,
].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const OFF = { ...env, DELEGATION_ENABLED: "false" } as Env;
const P = "lens-exec@org.test";
const D = "lens-asst@org.test";

async function seedGrant(subject: string) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(env, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: G_DELEGATION }, "google", `sub-${subject}`);
}

/** The gate alone, behind a stand-in for requireBearer. */
function gateApp(actor: string) {
  const app = new OpenAPIHono<{ Bindings: Env; Variables: Record<string, unknown> }>();
  app.use("*", async (c, next) => { c.set("subject", actor); await next(); });
  app.use("*", requireSubjectOrPrincipal() as never);
  app.get("/probe", (c) => c.json({
    owner: c.var.ownerSubject, actor: c.var.actorSubject, hidePrivate: c.var.hidePrivate, delegateSubject: c.var.delegateSubject,
  }));
  return app;
}

async function probe(actor: string, e: Env, header?: string) {
  const res = await gateApp(actor).request("/probe", { headers: header ? { "Optical-On-Behalf-Of": header } : {} }, e);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await seedGrant(P);
  await seedGrant(D);
});

describe("requireSubjectOrPrincipal sets the privacy lens", () => {
  it("the caller's own calendar, flag off or on: hides nothing, no delegate", async () => {
    for (const e of [OFF, ON]) {
      expect(await probe(P, e)).toEqual({ status: 200, body: { owner: P, actor: P, hidePrivate: false, delegateSubject: null } });
      expect((await probe(P, e, P)).body).toMatchObject({ hidePrivate: false, delegateSubject: null });
    }
  });

  it.each([
    ["writerWithoutPrivateAccess", true],
    ["writer", false],
    ["owner", false],
  ] as const)("acting for the owner with role %s: hidePrivate %s, the delegate named", async (role, hides) => {
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: role as DelegationAccessRole });
    expect(await probe(D, ON, P)).toEqual({ status: 200, body: { owner: P, actor: D, hidePrivate: hides, delegateSubject: D } });
  });
});

// Every op whose 2xx reply can carry a title. LENS: the handler applies the
// lens (its source reads hidesPrivate). EXEMPT: titles the user typed into
// Optical itself, never a calendar event's, with the reason.
const LENS_OPS = [
  "createTask", "listTasks", "getTask", "updateTask",
  "getLatestProposedPlan", "getPlan", "resolve", "getSchedule", "replanNow",
];
const EXEMPT: Record<string, string> = {
  createTemplate: "a template's title is the user's own text",
  listTemplates: "a template's title is the user's own text",
  createProject: "a project's title is the user's own text",
  listProjects: "a project's title is the user's own text",
  updateProject: "a project's title is the user's own text",
  getMeetingPoll: "a poll's title is the organiser's own text",
  updateMeetingPoll: "a poll's title is the organiser's own text",
};
// Fields that carry calendar or task titles in a reply.
const TITLE_FIELDS = new Set(["title", "render_snapshot", "unsat_core"]);

const sources = import.meta.glob("../../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

function carriesTitles(schema: unknown, components: Record<string, unknown>, seen: Set<string> = new Set()): boolean {
  if (Array.isArray(schema)) return schema.some((s) => carriesTitles(s, components, seen));
  if (!schema || typeof schema !== "object") return false;
  const s = schema as Record<string, unknown>;
  if (typeof s.$ref === "string") {
    const name = s.$ref.split("/").pop()!;
    if (seen.has(name)) return false;
    seen.add(name);
    return carriesTitles(components[name], components, seen);
  }
  const props = s.properties as Record<string, unknown> | undefined;
  if (props && Object.keys(props).some((k) => TITLE_FIELDS.has(k))) return true;
  return Object.values(s).some((v) => carriesTitles(v, components, seen));
}

describe("route walk: every /v1 op that returns titles honours the lens", () => {
  const doc = buildOpenApiDocument() as {
    paths: Record<string, Record<string, { operationId?: string; responses?: Record<string, unknown> }>>;
    components?: { schemas?: Record<string, unknown> };
  };
  const components = doc.components?.schemas ?? {};
  const titled: string[] = [];
  for (const [path, ops] of Object.entries(doc.paths)) {
    if (!path.startsWith("/v1/")) continue;
    for (const op of Object.values(ops)) {
      const ok = Object.entries(op.responses ?? {}).filter(([code]) => code.startsWith("2")).map(([, r]) => r);
      if (op.operationId && carriesTitles(ok, components)) titled.push(op.operationId);
    }
  }

  it("finds the title-returning ops (the walk itself works)", () => {
    expect(titled).toContain("getLatestProposedPlan");
    expect(titled).toContain("listTasks");
  });

  it("each is on the lens or exempt with a reason", () => {
    const unclassified = titled.filter((id) => !LENS_OPS.includes(id) && !(id in EXEMPT));
    expect(unclassified).toEqual([]);
  });

  it.each(LENS_OPS)("%s: its handler module reads the lens", (opId) => {
    const file = Object.entries(sources).find(([, src]) => src.includes(`operationId: "${opId}"`));
    expect(file, `no source registers ${opId}`).toBeDefined();
    expect(file![1]).toMatch(/hidesPrivate\(/);
  });

  it("no handler re-derives the lens from actorSubject (readerHidesPrivate is gone)", () => {
    const offenders = Object.entries(sources)
      .filter(([, src]) => /readerHidesPrivate\(|actorSubject\s*&&\s*c\.var\.actorSubject\s*!==/.test(src))
      .map(([f]) => f);
    expect(offenders).toEqual([]);
  });
});
