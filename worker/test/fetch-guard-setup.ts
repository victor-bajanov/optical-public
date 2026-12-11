// Installs the outbound fetch guard (test/fetch-guard.ts) for one test file,
// and fails any test that made an unstubbed fetch, even one the code under
// test caught. Listed first in every project's setupFiles in
// vitest.workspace.ts. No cloudflare:test import: the node projects use it too.
import { afterEach } from "vitest";
import { assertNoUnstubbedFetches, installFetchGuard } from "./fetch-guard";

installFetchGuard();

afterEach(() => {
  assertNoUnstubbedFetches();
});
