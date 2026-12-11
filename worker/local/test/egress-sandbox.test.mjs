// How the runtime conformance test (npm run test:local-conformance) picks its
// no-egress sandbox (worker/local/conformance/sandbox.mjs). macOS has one
// (sandbox-exec); elsewhere there is none, so the run refuses unless
// LOCAL_E2E_EGRESS_SANDBOX=none says, explicitly, to go without (card C1: the
// Linux CI job sets it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseEgressSandbox, EGRESS_SANDBOX_ENV } from "../conformance/sandbox.mjs";

test("the opt-out is one named variable", () => {
  assert.equal(EGRESS_SANDBOX_ENV, "LOCAL_E2E_EGRESS_SANDBOX");
});

test("macOS runs under sandbox-exec by default", () => {
  for (const env of [{}, { LOCAL_E2E_EGRESS_SANDBOX: "" }, { LOCAL_E2E_EGRESS_SANDBOX: "macos" }]) {
    assert.deepEqual(chooseEgressSandbox({ platform: "darwin", env }), { kind: "sandbox-exec" });
  }
});

test("none is honoured only when it is set explicitly", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.deepEqual(chooseEgressSandbox({ platform, env: { LOCAL_E2E_EGRESS_SANDBOX: "none" } }), { kind: "none" });
  }
});

test("off macOS, anything but an explicit none refuses", () => {
  for (const env of [{}, { LOCAL_E2E_EGRESS_SANDBOX: "" }, { LOCAL_E2E_EGRESS_SANDBOX: "None" },
    { LOCAL_E2E_EGRESS_SANDBOX: "off" }, { LOCAL_E2E_EGRESS_SANDBOX: "false" }]) {
    const got = chooseEgressSandbox({ platform: "linux", env });
    assert.equal(got.kind, "refuse", JSON.stringify(env));
    assert.match(got.reason, /LOCAL_E2E_EGRESS_SANDBOX=none/);
  }
});
