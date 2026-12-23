import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("notification inbox", () => {
  it("exposes copy action in the inbox bell", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../notifications/NotificationBell.tsx"),
      "utf8",
    );
    expect(source).toContain("navigator.clipboard.writeText");
    expect(source).toContain("notifications.copy");
    expect(source).toContain("CopyGlyph");
  });

});
