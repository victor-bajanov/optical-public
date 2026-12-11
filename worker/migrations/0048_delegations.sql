-- 0048_delegations.sql — delegated access (internal design notes §4.1).
--
-- A mirror of the provider's calendar sharing: one row per (principal,
-- delegate) pair where discovery found the delegate can write the principal's
-- calendar (Google "Make changes and see event details", Outlook delegate
-- access). There is no create, approve or revoke operation in Optical: a row
-- appears when discovery verifies write access, flips active -> access_lost
-- when a provider 403/404 or the daily re-verify says the access is gone, and
-- back when it returns. Rows are deleted only by offboard of either party,
-- admin rebind, and a provider switch (rows of the other provider).
--
-- The principal column is named owner_subject so the owner-scoped-table guard
-- forces a registry entry (lifecycle/owner-scoped-tables.ts), whose
-- extraDeletes also clears the rows where the leaver is the delegate.
-- Accessors: worker/src/db/delegations.ts.
CREATE TABLE delegations (
  owner_subject    TEXT NOT NULL,  -- principal (executive)
  delegate_subject TEXT NOT NULL,  -- actor (assistant)
  provider         TEXT NOT NULL,  -- 'google' | 'microsoft': how the delegate reaches the calendar
  calendar_target  TEXT NOT NULL,  -- Google: principal's primary calendar id (their address);
                                   -- Microsoft: the mailbox address for /users/{...} (owner.address)
  status           TEXT NOT NULL,  -- 'active' | 'access_lost'  (mirrors the provider; nothing else)
  access_role      TEXT,           -- last verified: 'writer' | 'owner' | 'writerWithoutPrivateAccess' (Google);
                                   -- 'write' | 'write_private' (Microsoft)
  mail_route       TEXT,           -- how mail for the principal goes through this delegate's credential:
                                   -- 'principal' (Gmail verified send-as alias / Graph send succeeded) |
                                   -- 'delegate' (no alias / Graph 403 ErrorSendAsDenied) | NULL = not yet probed
  principal_anchor TEXT,           -- Microsoft only: 'tid:oid' of the principal from GET /users/{address}
                                   -- (User.ReadBasic.All), so the principal's first sign-in binds to this
                                   -- subject even if their token email differs; NULL for Google
  verified_at      TEXT,
  created_at       TEXT NOT NULL,
  lost_at          TEXT,
  PRIMARY KEY (owner_subject, delegate_subject)
);
CREATE INDEX delegations_delegate ON delegations(delegate_subject, status);
CREATE INDEX delegations_owner_status ON delegations(owner_subject, status);
