// The slice of calendar-mocks' API the provider contract tests use, as the
// worker's typecheck sees it. This directory's tsconfig.json points "calendar-mocks"
// here for `tsc` only (Vite ignores `paths`, so the tests run the real
// package). Why a shim: the package ships TypeScript source written for
// Node's globals (`URL.canParse`, `Headers.getSetCookie`, `.ts` import
// specifiers), and the worker's compiler runs on @cloudflare/workers-types,
// which can't hold both. The fake typechecks in its own repo; a shape that
// drifts from this one fails these tests at run time. Add a member here only
// when a test starts using it, copied from calendar-mocks' src/core/fake.ts.

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface HandleContext {
  caller?: string;
  allowControl?: boolean;
}

/** A provider module (opaque to the tests). */
export interface FakeModule {
  readonly name: string;
}

export interface FakeOptions {
  seed?: string;
  modules?: readonly FakeModule[];
  outbound?: FetchLike;
}

export interface Fake {
  fetcher(caller: string, context?: Omit<HandleContext, "caller">): FetchLike;
  handle(request: Request, context?: HandleContext): Promise<Response>;
}

export function createFake(options?: FakeOptions): Fake;
export const ALL_MODULES: readonly FakeModule[];
