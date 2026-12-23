import { describe, expect, it } from "vitest";

import {
  sessionLooksSignedIn,
} from "@/lib/auth/auth-session";

describe("sessionLooksSignedIn", () => {
  it("is false for an empty client session", () => {
    expect(sessionLooksSignedIn(null)).toBe(false);
    expect(sessionLooksSignedIn({})).toBe(false);
  });

  it("is true when only an access token is present", () => {
    expect(sessionLooksSignedIn({ accessToken: "access" })).toBe(true);
  });
});
