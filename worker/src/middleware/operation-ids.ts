// worker/src/middleware/operation-ids.ts
// The OpenAPI operationId of the route a request matched, for the act-as
// audit row (`acted_for`, table_name = operationId; plan §4.4 step 6). v1.ts
// registers its route definitions once after mounting every route; a request
// is matched back to one by the method and path pattern Hono matched.
import type { Context } from "hono";
import { matchedRoutes } from "hono/route";

interface RouteDefinition {
  type: string;
  route?: { method: string; path: string; operationId?: string };
}

const index = new Map<string, string>();

/** v1's OpenAPI registry definitions (paths relative to the /v1 mount). */
export function registerOperationIds(definitions: readonly RouteDefinition[]): void {
  for (const d of definitions) {
    if (d.type !== "route" || !d.route?.operationId) continue;
    index.set(`${d.route.method.toUpperCase()} ${d.route.path}`, d.route.operationId);
  }
}

/** The matched route's operationId, else null (an unregistered app). The
 *  handler route is the last matched non-middleware route; Hono's `:param`
 *  pattern is the OpenAPI `{param}`, and the live app mounts v1 at /v1. */
export function operationIdOf(c: Context<any>): string | null {
  const routes = matchedRoutes(c);
  for (let i = routes.length - 1; i >= 0; i--) {
    const r = routes[i]!;
    if (r.method === "ALL") continue;
    const path = r.path.replace(/^\/v1(?=\/)/, "").replace(/:([^/]+)/g, "{$1}");
    const id = index.get(`${r.method.toUpperCase()} ${path}`);
    if (id) return id;
  }
  return null;
}
