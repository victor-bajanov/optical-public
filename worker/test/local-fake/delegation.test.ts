// Provider contract tests, delegation (cards PG and PM): the REAL
// GoogleDelegationProvider and MicrosoftDelegationProvider, handed the fake
// as their `fetch`, read the provider's own sharing (a Google ACL and
// calendar list; Exchange calendarPermissions and the directory) the way
// optical's delegated access does. One scenario for both: the delegate A
// verifies a principal who shared with write access (B), one who shared read
// only (C), one who shared nothing (D) and itself; lists its calendars; reads
// its own identity; and probes whether it may send mail as B, before and
// after B grants that.
//
// GoogleDelegationProvider takes the identity provider's fetchIdentity, which
// calls the global fetch, so the global is the fake here (decision L2: no
// worker/src change).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { vi } from "vitest";
import { GoogleDelegationProvider } from "../../src/providers/google-delegation-provider";
import { MicrosoftDelegationProvider } from "../../src/providers/microsoft-delegation-provider";
import { GoogleIdentityProvider } from "../../src/auth/google-identity-provider";
import { isWritableRole, type DelegationProvider } from "../../src/providers/delegation-provider";
import type { ProviderName } from "../../src/providers/provider-name";
import {
  CAST, GOOGLE_CLIENT, PROVIDERS, TENANT,
  accountSubject, createWorld, seedMore, signIn, staticToken, type World,
} from "./fake-world";

const MORE: Record<ProviderName, { c: string; d: string }> = {
  google: { c: "carol@example.test", d: "dave@example.test" },
  microsoft: { c: "carol@contoso.test", d: "dave@contoso.test" },
};

interface Adapter {
  /** B shares write, C shares read, D shares nothing. */
  seedSharing(world: World): Promise<void>;
  /** B lets A send mail as B. */
  grantSendAs(world: World): Promise<void>;
  build(world: World, token: string): Promise<DelegationProvider>;
}

const ADAPTERS: Record<ProviderName, Adapter> = {
  google: {
    seedSharing: (world) => seedMore(world, {
      googleOAuth: { accounts: [{ email: MORE.google.c }, { email: MORE.google.d }] },
      googleSharing: {
        acl: [
          { calendar: CAST.google.b, scope: { type: "user", value: CAST.google.a }, role: "writer" },
          { calendar: MORE.google.c, scope: { type: "user", value: CAST.google.a }, role: "reader" },
        ],
      },
    }),
    grantSendAs: (world) => seedMore(world, {
      gmail: { sendAs: [{ account: CAST.google.a, sendAsEmail: CAST.google.b, displayName: "Bob", verificationStatus: "accepted" }] },
    }),
    build: async (world, token) => {
      const idp = new GoogleIdentityProvider({ clientId: GOOGLE_CLIENT.id, clientSecret: GOOGLE_CLIENT.secret });
      return new GoogleDelegationProvider({
        getAccessToken: staticToken(token), fetch: world.fetch, fetchIdentity: (t) => idp.fetchIdentity(t),
      });
    },
  },
  microsoft: {
    seedSharing: (world) => seedMore(world, {
      accounts: [
        { provider: "microsoft", address: MORE.microsoft.c, tenant: TENANT.id, displayName: "Carol" },
        { provider: "microsoft", address: MORE.microsoft.d, tenant: TENANT.id, displayName: "Dave" },
      ],
      graphDirectory: {
        permissions: [
          { mailbox: CAST.microsoft.b, address: CAST.microsoft.a, role: "write" },
          { mailbox: MORE.microsoft.c, address: CAST.microsoft.a, role: "read" },
        ],
        // Outlook lists a shared calendar once the share is accepted.
        sharedCalendars: [{ mailbox: CAST.microsoft.a, owner: CAST.microsoft.b }],
      },
    }),
    grantSendAs: (world) => seedMore(world, {
      graphMail: { permissions: [{ mailbox: CAST.microsoft.b, delegate: CAST.microsoft.a, sendAs: true, sendOnBehalf: false, fullAccess: false }] },
    }),
    build: async (world, token) => {
      const anchor = `${TENANT.id}:${await accountSubject(world, "microsoft", CAST.microsoft.a)}`;
      return new MicrosoftDelegationProvider({ getAccessToken: staticToken(token), fetch: world.fetch, delegateAnchor: async () => anchor });
    },
  },
};

const probeMail = async () => ({ subject: "Optical send-as check", text: "check", html: "<p>check</p>" });

describe.each(PROVIDERS)("DelegationProvider against the fake's sharing (%s)", (provider) => {
  const adapter = ADAPTERS[provider];
  const a = CAST[provider].a;
  const b = CAST[provider].b;
  const { c, d } = MORE[provider];
  let world: World;
  let dp: DelegationProvider;

  beforeAll(async () => {
    world = await createWorld();
    vi.stubGlobal("fetch", world.fetch);
    await adapter.seedSharing(world);
    dp = await adapter.build(world, (await signIn(world, provider, a)).accessToken);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("verify: a principal who shared with write access is writable, targeting their calendar", async () => {
    const v = await dp.verify(b, { insert: true });
    expect(v.kind).toBe("writable");
    if (v.kind === "writable") {
      expect(isWritableRole(v.accessRole)).toBe(true);
      expect(v.calendarTarget).toBe(b);
    }
  });

  it("verify: a read-only share is not_writable", async () => {
    const v = await dp.verify(c, { insert: true });
    expect(v.kind).toBe("not_writable");
  });

  it("verify: no share at all is not_found", async () => {
    expect((await dp.verify(d, { insert: true })).kind).toBe("not_found");
  });

  it("verify: the delegate's own calendar is never a principal", async () => {
    expect((await dp.verify(a, { insert: true })).kind).toBe("not_found");
  });

  it("list: the delegate's own calendar as primary, and the writable share", async () => {
    const listed = await dp.list();
    const own = listed.find((l) => l.calendarTarget === a);
    expect(own?.primary).toBe(true);
    const shared = listed.find((l) => l.calendarTarget === b);
    expect(shared).toBeDefined();
    expect(shared!.primary).toBe(false);
    expect(isWritableRole(shared!.accessRole)).toBe(true);
    // The read-only share is never offered as something to act for.
    expect(listed.filter((l) => l.calendarTarget === c && isWritableRole(l.accessRole))).toEqual([]);
  });

  it("readOwnIdentity names the account the credential belongs to", async () => {
    const me = await dp.readOwnIdentity();
    expect(me?.email).toBe(a);
  });

  it("probeSendAs: without a send-as grant mail goes by the delegate's route", async () => {
    const p = await dp.probeSendAs(b, probeMail);
    expect(p.route).toBe("delegate");
  });

  it("probeSendAs: once the principal grants send-as, mail goes as the principal", async () => {
    await adapter.grantSendAs(world);
    const p = await dp.probeSendAs(b, probeMail);
    expect(p.route).toBe("principal");
  });

  it("the fake answered every request: no 501 fake_unimplemented and no fault in the journal", async () => {
    const faults = await world.control("GET", "/__fake/journal?fault=true");
    expect((faults.json as { entries: unknown[] }).entries).toEqual([]);
  });
});

describe("readDelegatePrivateAccess (the principal reads its own sharing)", () => {
  it("Google: always unknown, without a call (the delegate-side accessRole is the whole answer)", async () => {
    const world = await createWorld();
    const token = (await signIn(world, "google", CAST.google.b)).accessToken;
    const dp = await ADAPTERS.google.build(world, token);
    const before = (await world.control("GET", "/__fake/journal")).json as { lastSeq: number };
    expect(await dp.readDelegatePrivateAccess([CAST.google.a])).toBe("unknown");
    expect(((await world.control("GET", "/__fake/journal")).json as { lastSeq: number }).lastSeq).toBe(before.lastSeq);
  });

  it("Microsoft: granted only for a delegateWithPrivateEventAccess permission", async () => {
    const world = await createWorld();
    await seedMore(world, {
      accounts: [{ provider: "microsoft", address: MORE.microsoft.c, tenant: TENANT.id, displayName: "Carol" }],
      graphDirectory: {
        permissions: [
          { mailbox: CAST.microsoft.b, address: CAST.microsoft.a, role: "write" },
          { mailbox: CAST.microsoft.b, address: MORE.microsoft.c, role: "delegateWithPrivateEventAccess" },
        ],
      },
    });
    const token = (await signIn(world, "microsoft", CAST.microsoft.b)).accessToken;
    const principal = new MicrosoftDelegationProvider({
      getAccessToken: staticToken(token), fetch: world.fetch, delegateAnchor: async () => null,
    });
    expect(await principal.readDelegatePrivateAccess([CAST.microsoft.a])).toBe("denied");
    expect(await principal.readDelegatePrivateAccess([MORE.microsoft.c])).toBe("granted");
  });
});
