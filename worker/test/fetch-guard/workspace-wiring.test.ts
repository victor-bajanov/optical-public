/// <reference types="vite/client" />
// The runtime guard test (fetch-guard.test.ts) only proves a project is
// guarded when that project also includes test/fetch-guard/. This one reads
// vitest.workspace.ts as text, so a new project, or an edit that drops or
// reorders the setup, fails here whatever the project includes: every
// project's setupFiles must START with the fetch-guard setup, so nothing
// another setup file does can reach the network first.
import { describe, it, expect } from "vitest";

const workspaceFiles = import.meta.glob("../../vitest.workspace.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const GUARD = "./test/fetch-guard-setup.ts";

function vitestWorkspace(): string {
  const entry = Object.values(workspaceFiles)[0];
  if (entry === undefined) throw new Error("vitest.workspace.ts not found via import.meta.glob");
  return entry;
}

/** Each project's source text, from one define…Project( call to the next. */
function projects(src: string): Array<{ name: string; body: string }> {
  return src.split(/\bdefine(?:Workers)?Project\(/).slice(1).map((body) => ({
    name: /name:\s*"([^"]+)"/.exec(body)?.[1] ?? "<unnamed>",
    body,
  }));
}

describe("vitest.workspace.ts fetch-guard wiring", () => {
  it("defines the projects this test knows about (a parse that finds none proves nothing)", () => {
    expect(projects(vitestWorkspace()).map((p) => p.name)).toEqual(["workers", "contract", "engine", "local-fake"]);
  });

  it("every project's setupFiles starts with the fetch-guard setup", () => {
    const unguarded = projects(vitestWorkspace())
      .filter((p) => /setupFiles:\s*\[\s*"([^"]+)"/.exec(p.body)?.[1] !== GUARD)
      .map((p) => p.name);
    expect(unguarded).toEqual([]);
  });
});
