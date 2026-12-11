-- 0052_delegation_indexes.sql — delegated access (plan 2026-11-01), indexes only.
--
-- pending_actions: the 20-live and 3-system-mails/24 h caps and the offboard
-- key on the actor (db/pending-actions.ts keyedOn; NULL = the owner), with
-- expires_at for the live window.
--
-- identity_tokens: act-as matches the typed address against every grant's
-- normalised sign-in address (delegations/act-as.ts FAST_SQL uses exactly
-- lower(trim(login_email)), so this expression index serves it).
--
-- Not load-bearing: no code needs the indexes to run, only to avoid a scan.
CREATE INDEX IF NOT EXISTS pending_actions_actor_expires ON pending_actions(actor_subject, expires_at);
CREATE INDEX IF NOT EXISTS identity_tokens_login_email_norm ON identity_tokens(lower(trim(login_email)));
