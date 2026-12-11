import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import type { CapabilityInput } from "../src/auth/capability";
import {
  MEETING_FIND_TOKEN_TTL_SECONDS, meetingFindAnchorHolds, signCapability, signCapabilityWithEnv,
  verifyCapability, verifyCapabilityForPurpose, verifyMeetingFindCapabilityWithEnv,
  b64url, fromB64url,
} from "../src/auth/capability";
import { capabilityHmacKey } from "../src/auth/crypto-keys";
import { identityAnchorTag } from "../src/auth/identity-rebind";

const PEPPER = "test-pepper";

/** Flip one character in the middle of the signature segment. Never the
 *  final one: its low bits are base64 padding that decoding drops, so
 *  rewriting the tail (the old slice(-2)+"xx") was a no-op whenever the
 *  signature already ended "x" + [w-z], a flake about 6 runs in 4096. */
function tamperSig(token: string): string {
  const dot = token.indexOf(".");
  const i = dot + 1 + Math.floor((token.length - dot - 1) / 2);
  return token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
}

describe("capability tokens", () => {
  it("verifies a freshly signed accept token", async () => {
    const t = await signCapability({ planHash: "abc", subject: "u@example.com", purpose: "accept", ttlSeconds: 60 }, PEPPER);
    const v = await verifyCapability(t, PEPPER);
    expect(v).toMatchObject({ planHash: "abc", subject: "u@example.com", purpose: "accept" });
  });
  it("rejects a tampered token", async () => {
    const t = await signCapability({ planHash: "abc", subject: "u@example.com", purpose: "accept", ttlSeconds: 60 }, PEPPER);
    expect(await verifyCapability(tamperSig(t), PEPPER)).toBeNull();
  });
  it("rejects an expired token", async () => {
    const t = await signCapability({ planHash: "abc", subject: "u@example.com", purpose: "accept", ttlSeconds: -1 }, PEPPER);
    expect(await verifyCapability(t, PEPPER)).toBeNull();
  });
});

// Meeting find (plan internal design notes, "API", D6): the
// opaque token findMeetingTime returns and bookMeetingTime redeems.
describe("meeting-find capability tokens", () => {
  const FIND = {
    purpose: "meeting-find" as const,
    subject: "req@example.com",
    attendees: ["jim@x.com", "fred@x.com"],
    window: { start: "2026-11-09T00:00:00Z", end: "2026-11-14T00:00:00Z" },
    durationMinutes: 30,
    options: [
      { start: "2026-11-10T01:00:00Z", end: "2026-11-10T01:30:00Z" },
      { start: "2026-11-11T03:00:00Z", end: "2026-11-11T03:30:00Z" },
    ],
    findId: "find-123",
    anchor: "anchor-tag-1",
  };

  afterEach(() => { vi.useRealTimers(); });

  it("the TTL is 15 minutes", () => {
    expect(MEETING_FIND_TOKEN_TTL_SECONDS).toBe(900);
  });

  it("always mints exp = now + 15 minutes, whatever ttlSeconds a caller slips in", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
    const now = Math.floor(Date.now() / 1000);
    for (const extra of [{}, { ttlSeconds: 86400 }, { ttlSeconds: -1 }]) {
      const t = await signCapability({ ...FIND, ...extra } as CapabilityInput, PEPPER);
      expect((await verifyCapabilityForPurpose(t, PEPPER, "meeting-find"))?.exp).toBe(now + 900);
    }
  });

  it("round-trips requester, sorted attendees, window, duration, options, find id and anchor", async () => {
    const t = await signCapability(FIND, PEPPER);
    const v = await verifyCapabilityForPurpose(t, PEPPER, "meeting-find");
    expect(v).toEqual({
      purpose: "meeting-find",
      subject: "req@example.com",
      attendees: ["fred@x.com", "jim@x.com"],
      window: FIND.window,
      durationMinutes: 30,
      options: FIND.options,
      findId: "find-123",
      anchor: "anchor-tag-1",
      exp: expect.any(Number),
    });
  });

  // Card M9, code-review 1: book refuses busy the find didn't see, so the
  // token carries, per option and attendee, the busy intervals the find's
  // free/busy read saw over that option (absent key = free).
  it("round-trips busyAtFind (per option and attendee, the busy intervals the find saw)", async () => {
    const busyAtFind: Array<Record<string, [string, string][]>> = [
      { "fred@x.com": [["2026-11-10T10:00:00.000Z", "2026-11-10T10:30:00.000Z"]] },
      {},
    ];
    const t = await signCapability({ ...FIND, busyAtFind }, PEPPER);
    busyAtFind[0]!["fred@x.com"]![0]![1] = "mutated after signing";
    const v = await verifyCapabilityForPurpose(t, PEPPER, "meeting-find");
    expect(v?.busyAtFind).toEqual([
      { "fred@x.com": [["2026-11-10T10:00:00.000Z", "2026-11-10T10:30:00.000Z"]] },
      {},
    ]);
  });

  // A large find's token: the encoder must not spread the whole payload into
  // one call (String.fromCharCode(...bytes) throws RangeError past ~100k).
  it("the base64url encoder round-trips a 200 KB payload", () => {
    const bytes = new Uint8Array(200_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7919 + (i >> 8)) & 0xff;
    const enc = b64url(bytes);
    expect(enc).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(fromB64url(enc)).toEqual(bytes);
  });

  it("signs through signCapabilityWithEnv", async () => {
    const t = await signCapabilityWithEnv(FIND, env);
    const v = await verifyMeetingFindCapabilityWithEnv(t, env);
    expect(v?.findId).toBe("find-123");
    expect(await verifyCapabilityForPurpose(t, capabilityHmacKey(env), "meeting-find")).not.toBeNull();
  });

  it("refuses a token past its 15 minutes (fake clock)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
    const t = await signCapability(FIND, PEPPER);
    vi.setSystemTime(new Date("2026-11-07T00:14:59Z"));
    expect(await verifyCapabilityForPurpose(t, PEPPER, "meeting-find")).not.toBeNull();
    vi.setSystemTime(new Date("2026-11-07T00:15:01Z"));
    expect(await verifyCapabilityForPurpose(t, PEPPER, "meeting-find")).toBeNull();
  });

  it("refuses a tampered option list", async () => {
    const t = await signCapability(FIND, PEPPER);
    const [payload, sig] = t.split(".");
    const pad = payload!.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(pad));
    claims.options = [{ start: "2026-11-12T05:00:00Z", end: "2026-11-12T05:30:00Z" }];
    const forged = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await verifyCapability(`${forged}.${sig}`, PEPPER)).toBeNull();
    expect(await verifyCapabilityForPurpose(`${forged}.${sig}`, PEPPER, "meeting-find")).toBeNull();
  });

  it("an accept, poll or confirm token is not a meeting-find token", async () => {
    const others = [
      await signCapability({ purpose: "accept", planHash: "abc", subject: FIND.subject, ttlSeconds: 60, anchor: "a" }, PEPPER),
      await signCapability({ purpose: "poll-response", pollId: "p", inviteeId: "i", subject: FIND.subject, expiresAt: Math.floor(Date.now() / 1000) + (60) }, PEPPER),
      await signCapability({ purpose: "poll-status", pollId: "p", subject: FIND.subject, ttlSeconds: 60, anchor: "a" }, PEPPER),
      await signCapability({ purpose: "confirm-action", actionId: "x", subject: FIND.subject, ttlSeconds: 60 }, PEPPER),
    ];
    for (const t of others) {
      expect(await verifyCapability(t, PEPPER)).not.toBeNull();
      expect(await verifyCapabilityForPurpose(t, PEPPER, "meeting-find")).toBeNull();
    }
  });

  it("a meeting-find token is not an accept, poll or confirm token", async () => {
    const t = await signCapability(FIND, PEPPER);
    // signCapability must mint meeting-find claims, never fall through to
    // another variant (its last ternary branch is confirm-action).
    expect((await verifyCapability(t, PEPPER))?.purpose).toBe("meeting-find");
    for (const purpose of ["accept", "poll-response", "poll-status", "confirm-action"] as const) {
      expect(await verifyCapabilityForPurpose(t, PEPPER, purpose)).toBeNull();
    }
  });

  describe("meetingFindAnchorHolds", () => {
    const SUBJECT = "mf-anchor@example.com";
    beforeEach(async () => {
      await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(SUBJECT).run();
      await env.DB.prepare(
        "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject, login_email) VALUES (?,?,?,?,?,?,?)",
      ).bind(SUBJECT, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "google", "sub-1", SUBJECT).run();
    });

    it("holds while the subject's anchor is unchanged", async () => {
      const anchor = await identityAnchorTag(env, SUBJECT);
      expect(await meetingFindAnchorHolds(env, { subject: SUBJECT, anchor })).toBe(true);
    });

    it("is refused after a rebind changes the anchor", async () => {
      const anchor = await identityAnchorTag(env, SUBJECT);
      await env.DB.prepare("UPDATE identity_tokens SET provider_subject = ? WHERE account_email = ?")
        .bind("sub-2", SUBJECT).run();
      expect(await meetingFindAnchorHolds(env, { subject: SUBJECT, anchor })).toBe(false);
    });

    it("refuses a claim-less token outright", async () => {
      expect(await meetingFindAnchorHolds(env, { subject: SUBJECT })).toBe(false);
    });
  });
});
