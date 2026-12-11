import { describe, it, expect, vi, afterEach } from "vitest";
import { log } from "../../src/util/json-log";

afterEach(() => vi.restoreAllMocks());

// The delegation modules' one-line JSON log: console.log of a JSON string
// whose first key is `msg`, then the fields in order.
describe("log", () => {
  it("writes one console.log line: JSON with msg first, then the fields", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    log("delegation_status", { from: "active", to: "access_lost", reason: "not_found" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toEqual(['{"msg":"delegation_status","from":"active","to":"access_lost","reason":"not_found"}']);
  });
});
