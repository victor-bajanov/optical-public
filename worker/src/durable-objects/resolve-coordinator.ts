import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { defaultProviders } from "../index-providers";
import { runWebhookReplan } from "../webhooks/google-calendar";
import { isActiveMember } from "../auth/membership";
import { IdentityCredentialMissingError, logCredentialMissingSkip } from "../auth/identity-store";
import { delegationEnabled, type CredentialRoute } from "../auth/credential-route";
import { alignSyncCredential } from "../db/calendar-sync";
import { principalRoute } from "../webhooks/principal-subscription";
import { handleDelegatedDenial } from "../delegations/access-denied";
import { CalendarAccessDeniedError } from "../providers/calendar-provider";

/** Fixed-window debounce: a pending alarm is NOT pushed out by later changes,
 *  so worst-case resolve latency is bounded and a stream of edits cannot starve. */
export const DEBOUNCE_MS = 10_000;

const KEY_ACCOUNT = "accountEmail";
const KEY_DIRTY = "dirty";
/** When the alarm last ran a replan (ms epoch): the poll-mode gate. */
const KEY_LAST_POLL_RUN = "lastPollRunAt";
/** Half a trigger period. The poll pass fires at a fixed 5-minute phase and
 *  the alarm stamps lastPollRunAt seconds (debounce + replan) after a tick,
 *  so without slack the next due tick would land seconds short of the
 *  interval and wait a whole extra period. */
export const POLL_PHASE_SLACK_MS = 150_000;

/** Where a notifyChange came from. A webhook push (or a Graph change
 *  notification) is never gated; a poll from the every-5-minutes poll-mode pass
 *  (cron/delegated-poll-pass.ts) is a no-op while the last replan is younger
 *  than `minIntervalMinutes` (DELEGATION_POLL_MINUTES), so the cadence is a
 *  wrangler var, not a cron expression (plan §4.6, decision 7). */
export interface NotifyChangeOptions {
  source?: "webhook" | "poll";
  minIntervalMinutes?: number;
}

type ReplanRunner = (env: Env, accountEmail: string) => Promise<void>;
let injectedRunner: ReplanRunner | null = null;

/** Test seam: replace the resolve runner so DO tests assert debounce/alarm
 *  logic without standing up a real resolve. Mirrors __setHandlersForTests. */
export function __setReplanRunnerForTests(fn: ReplanRunner | null): void {
  injectedRunner = fn;
}

type WebhookReplan = typeof runWebhookReplan;
let injectedWebhookReplan: WebhookReplan | null = null;

/** Test seam: replace the underlying webhook replan so defaultRunner's
 *  result-handling (e.g. the unsat warn) can be exercised without standing up
 *  real calendar/solver providers. The vitest-pool-workers runtime does not
 *  support module-level vi.mock, so this seam is how the result kind is driven. */
export function __setWebhookReplanForTests(fn: WebhookReplan | null): void {
  injectedWebhookReplan = fn;
}

export async function defaultRunner(env: Env, accountEmail: string): Promise<void> {
  // Card C: both providers' webhook routes funnel here, so this one check
  // stops every webhook-driven replan (and the booking-decline detection it
  // carries) for a delisted-but-not-offboarded owner, before any provider is
  // built — including a delisting that lands inside the debounce window.
  if (!(await isActiveMember(env, accountEmail, "webhook_replan"))) return;
  // Bind both providers to the webhook OWNER's subject. Omitting it makes
  // subjectFor() fall back to resolveActiveSubject() — the globally
  // most-recently-active user — so the replan would read THAT user's Google
  // calendar and send mail from their Gmail (cross-tenant credential confusion).
  // Mirrors the cron fan-out (cron/scheduled-entry.ts), which threads the
  // subject per user.
  //
  // Delegated access (plan §4.6): the route is resolved first, under
  // DELEGATION_ENABLED only (flag off this is today's path, nothing read).
  // No route at all (no own grant and no usable delegate — a delisted
  // delegate logs delisted_skip {path: "delegated_transport"}) is a skip
  // before any provider is built. The row's sync token is re-keyed to the
  // route's credential before the replan reads it (carry-forward 3: a
  // poll-mode principal has no channel CAS to do it; a channel armed by
  // another credential loses only its token, code-review #3). Both providers
  // are built for that same route, so it is resolved once per replan.
  let route: CredentialRoute | undefined;
  if (delegationEnabled(env)) {
    const resolved = await principalRoute(env, accountEmail);
    if (!resolved) {
      logCredentialMissingSkip("webhook_replan");
      return;
    }
    route = resolved;
    await alignSyncCredential(env.DB, accountEmail, route.credentialSubject);
  }
  const { calendar, notification: notify } = await defaultProviders(env, accountEmail, route);
  const replan = injectedWebhookReplan ?? runWebhookReplan;
  let result;
  try {
    result = await replan({
      env,
      calendar,
      notify,
      accountEmail,
      oauthIssuer: env.OAUTH_ISSUER,
    });
  } catch (e) {
    // A delegated read or write the provider refused: the one handler
    // re-verifies the pair the provider was built for before anything flips
    // (an event-level 403 leaves it active) and, when the access is gone,
    // releases the channel that delegate armed. Not rethrown: the next push
    // or poll retries through whatever route is left. Anything else (an own
    // route's failure) is rethrown as before. A stamped denial the handler
    // did not take (null only when DELEGATION_ENABLED was switched off
    // mid-replan) returns quietly too, as before the one handler (simplify
    // W3): it is not an alarm failure.
    if ((await handleDelegatedDenial(env, e)) !== null) return;
    if (e instanceof CalendarAccessDeniedError && e.delegation) return;
    throw e;
  }
  if (result.kind === "unsat") {
    console.warn("resolve_coordinator_unsat", { account: accountEmail, unsatCore: result.unsatCore });
  }
  console.info("resolve_coordinator_fired", { account: accountEmail, kind: result.kind });
}

export class ResolveCoordinator extends DurableObject<Env> {
  async notifyChange(accountEmail: string, opts: NotifyChangeOptions = {}): Promise<void> {
    if (opts.source === "poll") {
      const last = await this.ctx.storage.get<number>(KEY_LAST_POLL_RUN);
      const intervalMs = Math.max(0, opts.minIntervalMinutes ?? 0) * 60_000;
      if (typeof last === "number" && Date.now() - last < intervalMs - POLL_PHASE_SLACK_MS) return;
    }
    await this.ctx.storage.put(KEY_ACCOUNT, accountEmail);
    await this.ctx.storage.put(KEY_DIRTY, true);
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      await this.ctx.storage.setAlarm(Date.now() + DEBOUNCE_MS);
      console.info("resolve_coordinator_scheduled", { account: accountEmail });
    }
  }

  async alarm(): Promise<void> {
    const accountEmail = await this.ctx.storage.get<string>(KEY_ACCOUNT);
    // Clear dirty BEFORE running, so a change arriving during the resolve
    // re-arms the next cycle instead of being lost.
    await this.ctx.storage.put(KEY_DIRTY, false);
    if (!accountEmail) return;
    // Any replan run counts as a poll: a push-driven run is just as fresh.
    await this.ctx.storage.put(KEY_LAST_POLL_RUN, Date.now());

    const runner = injectedRunner ?? defaultRunner;
    try {
      await runner(this.env, accountEmail);
    } catch (e) {
      // Do NOT re-throw: an uncaught throw makes the runtime auto-retry the
      // alarm, risking a duplicate email. The next webhook re-arms a fresh
      // resolve, and the Monday cron is a backstop. An alarm armed before an
      // admin rebind wiped the credential is a skip, not a failure.
      if (e instanceof IdentityCredentialMissingError) logCredentialMissingSkip("webhook_replan");
      else console.error("resolve_coordinator_alarm_failed", { account: accountEmail, error: String(e) });
    } finally {
      const dirtyAgain = await this.ctx.storage.get<boolean>(KEY_DIRTY);
      if (dirtyAgain) {
        await this.ctx.storage.setAlarm(Date.now() + DEBOUNCE_MS);
      }
    }
  }

  // Offboarding hook (Plan 4 brief D): wipe this user's debounce state + pending
  // alarm so a deleted user never triggers a future resolve.
  async reset(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
