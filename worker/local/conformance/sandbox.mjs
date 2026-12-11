// Which no-egress sandbox the runtime conformance test runs under (run.mjs).
// macOS: `sandbox-exec -f offline.sb`. Elsewhere there is none yet, so the
// run refuses unless LOCAL_E2E_EGRESS_SANDBOX=none says, explicitly, to go
// without one; that is what the Linux CI job sets (runbook "Local target").
// On macOS the same explicit `none` skips the sandbox too.

export const EGRESS_SANDBOX_ENV = "LOCAL_E2E_EGRESS_SANDBOX";

/** @returns {{kind: "sandbox-exec"} | {kind: "none"} | {kind: "refuse", reason: string}} */
export function chooseEgressSandbox({ platform, env }) {
  if (env[EGRESS_SANDBOX_ENV] === "none") return { kind: "none" };
  if (platform === "darwin") return { kind: "sandbox-exec" };
  return {
    kind: "refuse",
    reason: `no no-egress sandbox for ${platform} yet; set ${EGRESS_SANDBOX_ENV}=none to run without one.`,
  };
}
