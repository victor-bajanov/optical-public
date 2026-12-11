import { v1 } from "../v1";
import { API_OVERVIEW } from "./descriptions";
import { ACT_AS_HEADER } from "../middleware/refuse-act-as";

/** The v1 sub-app is mounted under /v1 in worker/src/index.ts, but the OpenAPI
 *  generator only sees the sub-app's local paths — so every paths key is
 *  prefixed here, making the document match the live routes a client hits. */
const V1_MOUNT_PREFIX = "/v1";

/** THE published API document, built from the live Zod route definitions.
 *
 *  Shared by `scripts/build-openapi.ts` (which writes it to schema/openapi.json)
 *  and `test/openapi.test.ts` (which asserts the committed file still matches).
 *  Both must build it the same way or the drift test is meaningless, so the
 *  construction lives here rather than being duplicated in the script. */
export function buildOpenApiDocument(): Record<string, unknown> {
  const doc = v1.getOpenAPIDocument({
    openapi: "3.1.0",
    info: {
      title: "Weekly Scheduling Assistant",
      version: "0.1.0",
      description: API_OVERVIEW,
    },
  });

  const prefixedPaths: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(doc.paths ?? {})) {
    prefixedPaths[`${V1_MOUNT_PREFIX}${path}`] = value;
  }
  doc.paths = prefixedPaths as typeof doc.paths;
  injectActAsHeader(doc.paths as Record<string, Record<string, any>>);
  return doc as unknown as Record<string, unknown>;
}

/** Ops that work on the caller only (delegated access, decision 21): they
 *  refuse the act-as header, so it is not offered on them. */
const SELF_ONLY_OPS = new Set(["whoami", "listActAs", "deleteAccount", "getCalendarAccessToken"]);
/** A bearer op that declares no `security` (it also takes an emailed
 *  capability token) but whose bearer branch honours the header. */
const BEARER_WITHOUT_SECURITY = new Set(["acceptPlan"]);
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);

/** The act-as header parameter (plan §4.4 "Spec"), inlined on every op so a
 *  client reading one operation sees it (no $ref). The long explanation lives
 *  in API_OVERVIEW. */
const ACT_AS_PARAMETER = {
  name: ACT_AS_HEADER,
  in: "header",
  required: false,
  description: "Owner's address; required once you can act for others (whoami.act_as). Yours for your own calendar.",
  schema: { type: "string" },
};

const OWNER_REQUIRED =
  "owner_required: you can act for others, so name the owner in Optical-On-Behalf-Of (your own address for your own calendar); can_act_for lists who.";

const OWNER_REQUIRED_400 = {
  description: OWNER_REQUIRED,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: {
          error: { type: "string", enum: ["owner_required"] },
          detail: { type: "string", description: "Human-readable detail; not machine-readable." },
          can_act_for: {
            type: "array",
            items: { type: "string" },
            description: "The addresses this caller may name in Optical-On-Behalf-Of: their own first, then each owner they can act for.",
            "x-optical-untrusted": true,
          },
        },
        required: ["error", "can_act_for"],
      },
    },
  },
};

/** Add the act-as header to every op a bearer can act through (BearerAuth, or
 *  acceptPlan's bearer branch) except the self-only ones, and document 400
 *  owner_required on each: a new 400 response where the op had none, else one
 *  more sentence on the existing 400's description. Webhooks (no bearer) are
 *  left alone. */
function injectActAsHeader(paths: Record<string, Record<string, any>>): void {
  for (const methods of Object.values(paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (!HTTP_METHODS.has(method) || !op || SELF_ONLY_OPS.has(op.operationId)) continue;
      const bearer = (op.security ?? []).some((s: Record<string, unknown>) => "BearerAuth" in s)
        || BEARER_WITHOUT_SECURITY.has(op.operationId);
      if (!bearer) continue;
      op.parameters = [...(op.parameters ?? []), { ...ACT_AS_PARAMETER, schema: { ...ACT_AS_PARAMETER.schema } }];
      op.responses ??= {};
      const existing = op.responses["400"];
      if (existing) {
        existing.description = `${existing.description ?? ""} Also ${OWNER_REQUIRED}`.trim();
      } else {
        op.responses["400"] = JSON.parse(JSON.stringify(OWNER_REQUIRED_400));
      }
    }
  }
}

/** The exact bytes that belong in schema/openapi.json. */
export function serializeOpenApiDocument(): string {
  return JSON.stringify(buildOpenApiDocument(), null, 2) + "\n";
}
