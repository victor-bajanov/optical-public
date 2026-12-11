import type { Env } from "../env";
import { delegationEnabled, resolveCredentialRoute } from "../auth/credential-route";
import { IdentityCredentialMissingError } from "../auth/identity-store";
import { listPollModePrincipals } from "../db/calendar-sync";
import { logErrorText, logPseudonym } from "../util/log-redact";

// Delegated access, poll mode (plan internal design notes
// §4.6, §4.8, decisions 7 and 27). A principal reached only through a
// delegate normally has a push channel like anyone else (Microsoft too:
// Graph accepts a subscription on /users/{p}/events with the delegate's
// .Shared token). When it has none that is live (the provider refused the
// subscription, a renewal's re-create was refused, or the first one hasn't
// been armed yet), this pass, inside the existing */5 trigger, pokes the
// principal's ResolveCoordinator with a poll-source notifyChange. The DO
// keeps lastPollRunAt and returns at once while the last replan is younger
// than DELEGATION_POLL_MINUTES; its alarm runs today's runWebhookReplan,
// whose incremental fetch answers no_changes cheaply when nothing moved.
// Membership (principal and delegate) is checked by the DO's runner, as for
// a push. The renewal sweep's CREATE pass keeps retrying push daily, and a
// principal leaves poll mode as soon as a channel is live.

export const DEFAULT_DELEGATION_POLL_MINUTES = 15;
/** The trigger period: polling more often than the cron fires is impossible. */
export const MIN_DELEGATION_POLL_MINUTES = 5;

/** DELEGATION_POLL_MINUTES: unset, blank or not a whole number -> 15; 1-4
 *  clamp up to 5 (the 5-minute trigger period); "0" -> null, poll mode off (a kill
 *  switch, not "poll continuously"). */
export function delegationPollMinutes(env: Partial<Pick<Env, "DELEGATION_POLL_MINUTES">>): number | null {
  const raw = (env.DELEGATION_POLL_MINUTES ?? "").trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_DELEGATION_POLL_MINUTES;
  const n = Number(raw);
  if (n === 0) return null;
  return Math.max(MIN_DELEGATION_POLL_MINUTES, n);
}

/** Principals poked at once by the poll-mode pass. */
export const POLL_PASS_CONCURRENCY = 5;

export interface DelegatedPollResult {
  polled: number;
  failed: number;
  /** Principals no delegate can carry right now (their only delegate
   *  delisted, or holding no usable grant): not poked, so the DO doesn't log
   *  a credential_missing_skip for each one every tick. Counted here, in the
   *  pass's one summary line, instead. */
  noRoute: number;
}

export async function runDelegatedPollPass(env: Env, now: Date): Promise<DelegatedPollResult> {
  const out: DelegatedPollResult = { polled: 0, failed: 0, noRoute: 0 };
  if (!delegationEnabled(env)) return out;
  const minIntervalMinutes = delegationPollMinutes(env);
  if (minIntervalMinutes === null) return out;
  const poke = async (owner: string): Promise<void> => {
    try {
      // The DO re-resolves the route (and re-checks membership) when it
      // runs; this quiet pre-check only keeps an unroutable principal from
      // being poked, and logged, every tick.
      try {
        await resolveCredentialRoute(env, owner, { quiet: true });
      } catch (e) {
        if (!(e instanceof IdentityCredentialMissingError)) throw e;
        out.noRoute += 1;
        return;
      }
      const id = env.RESOLVE_COORDINATOR.idFromName(owner);
      await env.RESOLVE_COORDINATOR.get(id).notifyChange(owner, { source: "poll", minIntervalMinutes });
      out.polled += 1;
    } catch (e) {
      // One principal's failing DO call must not stop the others. Every five
      // minutes, so never the address: a keyed pseudonym, also substituted
      // inside the capped error text.
      out.failed += 1;
      const pseudonym = await logPseudonym(env, owner);
      console.error("delegated_poll_failed", { subject: pseudonym, error: logErrorText(e, { subject: owner, pseudonym }) });
    }
  };
  // Independent principals, POLL_PASS_CONCURRENCY at a time: each poke is a
  // D1 read and a DO call, and the pass shares its tick with the booking
  // sweep.
  const owners = await listPollModePrincipals(env.DB, now);
  for (let i = 0; i < owners.length; i += POLL_PASS_CONCURRENCY) {
    await Promise.allSettled(owners.slice(i, i + POLL_PASS_CONCURRENCY).map(poke));
  }
  if (out.polled > 0 || out.failed > 0 || out.noRoute > 0) console.info("delegated_poll_pass", out);
  return out;
}
