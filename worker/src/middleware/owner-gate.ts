// worker/src/middleware/owner-gate.ts
import type { Context } from "hono";
import type { Env } from "../env";
import type { AppVariables } from "../index-providers";
import { requireBearer } from "./auth-bearer";
import { requireSubjectOrPrincipal, type SubjectGateOptions } from "./require-subject";
import { requireScope } from "./require-scope";
import { operationIdOf } from "./operation-ids";
import { requireWriteBudget } from "./write-limit";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;

/** Non-GET operations that are reads and need only scheduler:read (SR-01).
 *  Every other non-safe method behind the owner gate needs scheduler:write.
 *  Adding an exemption is a deliberate edit of this set; the registry walk in
 *  test/auth/write-scope-enforcement.test.ts pins its exact contents. */
export const READ_MUTATIONS: ReadonlySet<string> = new Set(["findMeetingTime"]);
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The SR-01 write-scope check, for a request requireBearer has already
 * authenticated: a non-safe method outside READ_MUTATIONS without
 * scheduler:write answers 403 insufficient_scope; anything else is null.
 * requireOwner runs it; a bearer branch that can't use requireOwner (the
 * dual-auth acceptPlan) calls it directly after requireBearer.
 */
export async function requireWriteScope(c: Ctx): Promise<Response | null> {
  if (SAFE_METHODS.has(c.req.method.toUpperCase()) || READ_MUTATIONS.has(operationIdOf(c) ?? "")) return null;
  const denied = await requireScope("scheduler:write")(c as any, async () => undefined as any);
  return denied ? (denied as unknown as Response) : null;
}

/**
 * Owner gate for bearer-authenticated /v1 routes. Runs requireBearer, then
 * the write-scope check (a non-GET operation outside READ_MUTATIONS needs
 * scheduler:write: 403 insufficient_scope, before act-as resolution so a
 * refused write never resolves a principal, bumps last_seen or writes an
 * acted_for row), then the SR-02 write budget (a non-safe method spends one
 * unit of the bearer subject's V1_WRITE_LIMITER budget: 429 rate_limited,
 * also before act-as; middleware/write-limit.ts), then requireSubject, and
 * returns the resolved ownerSubject,
 * or a Response to short-circuit (401 missing/invalid bearer; 403 no_subject, which also writes
 * the denied_no_subject audit row; the act-as refusals of
 * requireSubjectOrPrincipal). The owner is the bearer's subject, or the
 * principal an Optical-On-Behalf-Of header names (delegated access, §4.4);
 * `c.var.actorSubject` is always the bearer's subject. `opts.selfOnly` marks
 * an op that works on the caller only. Quarantines the `as any` casts the
 * OpenAPIHono v0.19.10 typing issue forces when invoking middleware inline.
 *
 * Usage:
 *   const owner = await requireOwner(c);
 *   if (owner instanceof Response) return owner;
 *   // owner: ownerSubject string
 */
export async function requireOwner(c: Ctx, opts: SubjectGateOptions = {}): Promise<string | Response> {
  const bearer = await requireBearer(c as any, async () => undefined as any);
  if (bearer) return bearer as unknown as Response;
  const denied = await requireWriteScope(c);
  if (denied) return denied;
  const limited = await requireWriteBudget(c); // SR-02
  if (limited) return limited;
  const subject = await requireSubjectOrPrincipal(opts)(c as any, async () => undefined as any);
  if (subject) return subject as unknown as Response;
  return c.var.ownerSubject!;
}

/**
 * Registers requireOwner as scoped middleware on the given path patterns so
 * auth runs BEFORE @hono/zod-openapi's built-in param/body validators —
 * otherwise an unauthenticated request with a malformed body or path param
 * gets a 400 instead of the 401/403 it should, letting the caller
 * distinguish "malformed" from "not allowed to be here at all". Handlers
 * behind the gate read `c.var.ownerSubject!`. One shared implementation of
 * the `gate` closure previously copy-pasted per handler file.
 */
type Mountable = { use: (path: string, mw: (c: Ctx, next: () => Promise<void>) => Promise<Response | void>) => unknown };

export function mountOwnerGate(v1: Mountable, ...paths: string[]) {
  mountOwnerGateWith(v1, {}, ...paths);
}

/** mountOwnerGate with gate options (a self-only op, e.g. listActAs). */
export function mountOwnerGateWith(v1: Mountable, opts: SubjectGateOptions, ...paths: string[]) {
  const gate = async (c: Ctx, next: () => Promise<void>) => {
    const owner = await requireOwner(c, opts);
    if (owner instanceof Response) return owner;
    await next();
    return;
  };
  for (const path of paths) v1.use(path, gate);
}
