-- 0050_pending_actions_actor_subject.sql — delegated access (plan 2026-11-01 §4.1, §4.7).
--
-- The subject who asked for a gated op. NULL means the owner itself, which is
-- every row before 0050. Under act-as it is the delegate: the confirmation
-- mail goes to them, and /confirm requires the clicking bearer to be this
-- actor and the delegation to still be active.
--
-- Load-bearing: the deferral and /confirm paths read it, so deploying ahead
-- of this migration fails every confirm.
ALTER TABLE pending_actions ADD COLUMN actor_subject TEXT;
