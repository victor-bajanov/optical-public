// Final review fix 2: delegateCaller (shared by the Google and Microsoft
// delegation verifiers) classifies a token failure. One that says something
// about the grant passes through for the caller to act on (wipe, 409,
// offboard); any other says nothing about access and is
// DelegationVerifyError("token") (act-as 503 act_as_verify_failed, the daily
// pass skips), never an untyped throw (a 500).
import { describe, it, expect, vi } from "vitest";
import { delegateCaller, DelegationVerifyError } from "../../src/providers/delegation-provider";
import { RefreshGrantRejectedError } from "../../src/auth/identity-provider";
import { IdentityCredentialMissingError } from "../../src/auth/identity-store";
import { ProviderDisabledError } from "../../src/index-providers";

describe("delegateCaller token failures", () => {
  const typed: Array<[string, () => Error]> = [
    ["RefreshGrantRejectedError", () => new RefreshGrantRejectedError("invalid_grant", "rejected")],
    ["IdentityCredentialMissingError", () => new IdentityCredentialMissingError()],
    ["ProviderDisabledError", () => new ProviderDisabledError()],
  ];
  for (const [name, make] of typed) {
    it(`${name} passes through, with no provider call`, async () => {
      const err = make();
      const fetchFn = vi.fn();
      const call = delegateCaller(async () => { throw err; }, fetchFn as unknown as typeof fetch);
      await expect(call("https://example.test/x")).rejects.toBe(err);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  }

  it("any other failure (the IdP's 5xx) is DelegationVerifyError(\"token\"), with no provider call", async () => {
    const fetchFn = vi.fn();
    const call = delegateCaller(async () => { throw new Error("google refresh failed: 503"); }, fetchFn as unknown as typeof fetch);
    const got = await call("https://example.test/x").catch((e: unknown) => e);
    expect(got).toBeInstanceOf(DelegationVerifyError);
    expect((got as DelegationVerifyError).status).toBe("token");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("logs the wrapped failure by error name only (no message text) and keeps it as the cause", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const original = new TypeError("invalid_client for secret-subject@org.test");
    const call = delegateCaller(async () => { throw original; }, vi.fn() as unknown as typeof fetch);
    const got = await call("https://example.test/x").catch((e: unknown) => e);
    expect((got as DelegationVerifyError).cause).toBe(original);
    expect(warn).toHaveBeenCalledWith("delegation_verify_token_failed", { error: "TypeError" });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("invalid_client");
    expect(logged).not.toContain("secret-subject");
    warn.mockRestore();
  });

  it("does not log a typed grant failure it passes through", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const call = delegateCaller(async () => { throw new IdentityCredentialMissingError(); }, vi.fn() as unknown as typeof fetch);
    await call("https://example.test/x").catch(() => {});
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("the force-refreshed retry after a 401 is classified the same way", async () => {
    const fetchFn = vi.fn(async () => new Response("", { status: 401 }));
    let n = 0;
    const call = delegateCaller(async () => { if (n++ === 0) return "t"; throw new Error("network down"); }, fetchFn as unknown as typeof fetch);
    const got = await call("https://example.test/x").catch((e: unknown) => e);
    expect(got).toBeInstanceOf(DelegationVerifyError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
