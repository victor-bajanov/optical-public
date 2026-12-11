/// <reference types="vite/client" />
// The local e2e stack's version pins (internal design notes,
// "How optical consumes it" and S0 "Version pin"). The launcher
// (worker/local/launch.mjs) was verified against one wrangler and the
// Miniflare nested under it, so wrangler is pinned exactly, and the launcher's
// constants must name the same version (a bump changes both in one PR, whose
// path filter runs the runtime conformance test). calendar-mocks is a git
// dependency on a private repo; only a full commit SHA is reproducible, so a
// branch, tag, range or file: path fails here.
import { describe, it, expect } from "vitest";
import pkgRaw from "../../package.json?raw";
import lockRaw from "../../package-lock.json?raw";
import { WRANGLER_VERSION, MINIFLARE_VERSION, isPinnedGitSha } from "../../local/versions.mjs";

const pkg = JSON.parse(pkgRaw) as { devDependencies: Record<string, string>; dependencies?: Record<string, string> };
const lock = JSON.parse(lockRaw) as { packages: Record<string, { version?: string; resolved?: string }> };

describe("local e2e version pins", () => {
  it("wrangler is pinned to the exact version the launcher checks", () => {
    expect(pkg.devDependencies.wrangler).toBe(WRANGLER_VERSION);
    expect(lock.packages["node_modules/wrangler"]?.version).toBe(WRANGLER_VERSION);
  });

  it("the lockfile's nested miniflare is the one the launcher checks", () => {
    const nested =
      lock.packages["node_modules/wrangler/node_modules/miniflare"] ?? lock.packages["node_modules/miniflare"];
    expect(nested?.version).toBe(MINIFLARE_VERSION);
  });

  it("calendar-mocks is a devDependency pinned to a full 40-char commit SHA", () => {
    expect(pkg.dependencies?.["calendar-mocks"]).toBeUndefined();
    const spec = pkg.devDependencies["calendar-mocks"];
    expect(spec).toBeDefined();
    expect(isPinnedGitSha(spec!)).toBe(true);
    const sha = spec!.split("#")[1];
    expect(lock.packages["node_modules/calendar-mocks"]?.resolved).toContain(`#${sha}`);
  });

  it("the SHA check refuses a branch, a tag, a short SHA, a range, a file: path and a semver range", () => {
    const repo = "git+ssh://git@example.com/owner/calendar-mocks.git";
    expect(isPinnedGitSha(`${repo}#${"a".repeat(40)}`)).toBe(true);
    expect(isPinnedGitSha(`${repo}#main`)).toBe(false);
    expect(isPinnedGitSha(`${repo}#dev/local-e2e`)).toBe(false);
    expect(isPinnedGitSha(`${repo}#v0.1.0`)).toBe(false);
    expect(isPinnedGitSha(`${repo}#${"a".repeat(39)}`)).toBe(false);
    expect(isPinnedGitSha(`${repo}#${"A".repeat(40)}`)).toBe(false);
    expect(isPinnedGitSha(`${repo}#semver:^0.1.0`)).toBe(false);
    expect(isPinnedGitSha(`${repo}`)).toBe(false);
    expect(isPinnedGitSha("file:../../calendar-mocks")).toBe(false);
    expect(isPinnedGitSha("^0.1.0")).toBe(false);
    expect(isPinnedGitSha(`git+https://example.com/owner/calendar-mocks.git#${"b".repeat(40)}`)).toBe(true);
    expect(isPinnedGitSha(`https://example.com/owner/calendar-mocks#${"a".repeat(40)}`)).toBe(false);
    expect(isPinnedGitSha(`github:owner/calendar-mocks#${"a".repeat(40)}`)).toBe(false);
  });
});
