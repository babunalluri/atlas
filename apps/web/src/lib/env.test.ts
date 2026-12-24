import { afterEach, describe, expect, it, vi } from "vitest";

import { devAuth } from "@/lib/env";

describe("devAuth", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("works on the dev server only, never in a built bundle of any mode", () => {
    vi.stubEnv("VITE_DEV_AUTH", "true");
    vi.stubEnv("DEV", true);
    expect(devAuth()).toBe(true);
    // `vite build --mode staging`: MODE isn't "production", but it is a build.
    vi.stubEnv("DEV", false);
    vi.stubEnv("MODE", "staging");
    expect(devAuth()).toBe(false);
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_DEV_AUTH", "false");
    expect(devAuth()).toBe(false);
  });
});
