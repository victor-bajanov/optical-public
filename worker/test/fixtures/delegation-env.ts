// Delegated access runs only under a non-empty MEMBERSHIP_ALLOWLIST
// (security fix 1: delegationEnabled fails closed without one, since a
// bootstrapped principal's active users row would otherwise be membership).
// Suites that turn DELEGATION_ENABLED on spread this list in. It admits the
// test domains those suites seed actors and principals under (seedUsers'
// user{n}@org included); evil.test stays out, for the non-member cases.
export const DELEGATION_TEST_ALLOWLIST = [
  "*@org.test", "*@org", "*@x.com", "*@example.com", "*@example.test",
  "*@contoso.com", "*@contoso.test", "*@tenant2.onmicrosoft.com", "*@else.test", "*@other.test",
].join(",");
