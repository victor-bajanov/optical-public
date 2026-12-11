import type { Env } from "../env";
import { runMondayResolve } from "./monday-resolve";
import { runCleanupExpiredPlans } from "./cleanup-proposed-plans";
import { runRenewSubscriptions } from "./renew-subscriptions";
import { runPollSweep } from "./poll-sweep";
import { runBookingDeclineSweep } from "./booking-decline-sweep";
import { runDelegatedPollPass } from "./delegated-poll-pass";
import { runDelegationMaintenance } from "./delegation-maintenance";
import { handleDelegatedDenial } from "../delegations/access-denied";
import { delegationEnabled } from "../auth/credential-route";
import { sweepInactiveUsers } from "../lifecycle/sweep-inactive";
import { defaultProviders } from "../index-providers";
import { IdentityCredentialMissingError, listSubjects, logCredentialMissingSkip } from "../auth/identity-store";
import { writeAudit } from "../db/audit";
import { isActiveMember } from "../auth/membership";
import { pruneExpiredPendingActions } from "../db/pending-actions";

interface Handlers {
  monday: (...args: unknown[]) => Promise<unknown>;
  cleanup: (...args: unknown[]) => Promise<unknown>;
  renew?: (...args: unknown[]) => Promise<unknown>;
  pollSweep?: (...args: unknown[]) => Promise<unknown>;
  bookingDeclineSweep?: (...args: unknown[]) => Promise<unknown>;
  delegatedPoll?: (...args: unknown[]) => Promise<unknown>;
  delegationMaintenance?: (...args: unknown[]) => Promise<unknown>;
}

let injected: Handlers | null = null;
export function __setHandlersForTests(h: Handlers | null) {
  injected = h;
}

export const MONDAY_CRON = "0 15 * * SUN";
export const CLEANUP_CRON = "0 4 * * *";
export const POLL_CRON = "0 * * * *";
export const BOOKING_DECLINE_CRON = "*/5 * * * *";

export async function dispatchScheduled(
  event: ScheduledController | ScheduledEvent,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  if (event.cron === MONDAY_CRON) {
    // Master switch: default OFF. Any value other than exactly "true" leaves the
    // weekly cron inert (e.g. during the multi-user rollout).
    if (env.WEEKLY_CRON_ENABLED !== "true") {
      console.info("monday-cron disabled", { weekly_cron_enabled: env.WEEKLY_CRON_ENABLED ?? null });
      return;
    }
    ctx.waitUntil(
      (async () => {
        const subjects = await listSubjects(env);
        // Sequential per-user fan-out. Concurrency-pool / staggering hardening is
        // explicitly DEFERRED to a later plan; one user's failure must not abort
        // the others, so each resolve is independently try/caught.
        for (const subject of subjects) {
          try {
            // Card C: a delisted-but-not-offboarded subject gets no resolve,
            // no calendar read and no replan email while an allow-list is set.
            if (!(await isActiveMember(env, subject, "monday_resolve"))) continue;
            if (injected) {
              await injected.monday(subject);
              await writeAudit(env.DB, { subject, action: "monday_resolve", source: "cron" });
              continue;
            }
            const { calendar: cal, notification: notify } = await defaultProviders(env, subject);
            await runMondayResolve({ env, calendar: cal, notification: notify, accountEmail: subject });
            await writeAudit(env.DB, { subject, action: "monday_resolve", source: "cron" });
          } catch (e) {
            // An admin rebind wiped the credential: the account is idle until
            // its next sign-in, which is not a failure.
            if (e instanceof IdentityCredentialMissingError) logCredentialMissingSkip("monday_resolve");
            // Delegated access (plan §4.3, invariant 4): a provider refusal
            // under a delegate's credential re-verifies the pair the provider
            // was built for, and a pair whose access is gone releases the
            // channel it armed. Logged by the handler (reasons only); the
            // next route retries next week.
            else if ((await handleDelegatedDenial(env, e)) !== null) continue;
            else console.error("monday-resolve failed", { subject, error: String(e) });
          }
        }
      })(),
    );
    return;
  }
  if (event.cron === CLEANUP_CRON) {
    if (injected) {
      ctx.waitUntil(injected.cleanup());
      if (injected.renew) ctx.waitUntil(injected.renew());
      if (injected.delegationMaintenance && delegationEnabled(env)) ctx.waitUntil(injected.delegationMaintenance());
      return;
    }
    ctx.waitUntil(
      runCleanupExpiredPlans(env.DB, new Date()).catch((e: unknown) =>
        console.error("cleanup failed", e),
      ),
    );
    // Keep Google push channels alive (they expire silently after ~7 days).
    ctx.waitUntil(
      runRenewSubscriptions(env, new Date()).catch((e: unknown) =>
        console.error("subscription-renewal sweep failed", e),
      ),
    );
    // Inactive-user retention sweep (Plan 6 brief C). Its own gates live inside
    // sweepInactiveUsers: idle-user warning/offboard runs only when
    // RETENTION_DAYS is a positive integer, and the deactivated-row purge only
    // when DELETED_ACCOUNT_RETENTION_DAYS > 0. Deliberately NOT gated on
    // membership (card C): it must still reach delisted users.
    ctx.waitUntil(
      sweepInactiveUsers(env, new Date()).catch((e: unknown) =>
        console.error("inactive-user sweep failed", e),
      ),
    );
    // Delegated access daily maintenance (plan §4.8): re-verify every
    // delegation, re-probe mail routes, release channels of delegates whose
    // access is gone. DELEGATION_ENABLED only; never offboards or deletes.
    if (delegationEnabled(env)) {
      ctx.waitUntil(
        runDelegationMaintenance(env, new Date()).catch((e: unknown) =>
          console.error("delegation-maintenance failed", { error: e instanceof Error ? e.name : "unknown" }),
        ),
      );
    }
    // Expired agent-confirm actions: blank payload/summary at expiry, delete a
    // week later. Deferral also runs this, but an idle deployment never
    // defers. Not membership-gated, like the retention sweep above.
    ctx.waitUntil(
      pruneExpiredPendingActions(env.DB, new Date())
        .then((r) => console.info("pending_actions_pruned", r))
        .catch((e: unknown) => console.error("pending-actions sweep failed", e)),
    );
    return;
  }
  if (event.cron === POLL_CRON) {
    // Master switch: default OFF, same idiom as WEEKLY_CRON_ENABLED — any
    // value other than exactly "true" leaves the hourly sweep inert.
    if (env.MEETING_POLL_ENABLED !== "true") {
      console.info("poll-sweep disabled", { meeting_poll_enabled: env.MEETING_POLL_ENABLED ?? null });
      return;
    }
    if (injected) {
      if (injected.pollSweep) ctx.waitUntil(injected.pollSweep());
      return;
    }
    ctx.waitUntil(
      (async () => {
        // T9's booking module (worker/src/polls/booking.ts) is a parallel
        // Wave-2 task; see poll-sweep.ts's header comment for why it isn't
        // imported there. Real wiring lives only here, at the dispatch edge.
        const { bookAtDeadline } = await import("../polls/booking");
        await runPollSweep(env, new Date(), { bookAtDeadline });
      })().catch((e: unknown) => console.error("poll-sweep failed", e)),
    );
    return;
  }
  if (event.cron === BOOKING_DECLINE_CRON) {
    // Delegated access poll mode (plan §4.6): rides this trigger under
    // DELEGATION_ENABLED, independently of the booking page flag below. The
    // pass itself reads DELEGATION_POLL_MINUTES ("0" = off).
    if (delegationEnabled(env)) {
      if (injected) {
        if (injected.delegatedPoll) ctx.waitUntil(injected.delegatedPoll());
      } else {
        ctx.waitUntil(
          runDelegatedPollPass(env, new Date()).catch((e: unknown) =>
            console.error("delegated-poll-pass failed", { error: e instanceof Error ? e.name : "unknown" }),
          ),
        );
      }
    }
    // Rides BOOKING_PAGE_ENABLED — no separate flag (plan decision 4). Any
    // value other than exactly "true" leaves the 5-minute sweep inert.
    if (env.BOOKING_PAGE_ENABLED !== "true") {
      console.info("booking-decline-sweep disabled", { booking_page_enabled: env.BOOKING_PAGE_ENABLED ?? null });
      return;
    }
    if (injected) {
      if (injected.bookingDeclineSweep) ctx.waitUntil(injected.bookingDeclineSweep());
      return;
    }
    ctx.waitUntil(
      runBookingDeclineSweep(env, new Date()).catch((e: unknown) =>
        console.error("booking-decline-sweep failed", e),
      ),
    );
    return;
  }
  console.warn("scheduled: unknown cron expression", { cron: event.cron });
}
