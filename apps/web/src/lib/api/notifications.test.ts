import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { notificationTarget, typeTone } from "@/lib/api/notifications";
import { deviceLabel, urlBase64ToUint8Array } from "@/lib/push";

const here = dirname(fileURLToPath(import.meta.url));

describe("notificationTarget", () => {
  it("opens an activity in the console for admins and in traces for members", () => {
    const item = { link: null, activity_id: "a1" };
    expect(notificationTarget(item, "admin")).toEqual({
      kind: "path",
      path: "/admin/activities/a1",
    });
    expect(notificationTarget(item, "workspace")).toEqual({ kind: "activity", id: "a1" });
  });

  it("prefers an explicit in-app link and refuses links to other sites", () => {
    expect(notificationTarget({ link: "/admin/approvals", activity_id: "a1" }, "admin")).toEqual({
      kind: "path",
      path: "/admin/approvals",
    });
    expect(notificationTarget({ link: "//evil.test/x", activity_id: null }, "admin")).toBeNull();
    expect(notificationTarget({ link: "https://evil.test", activity_id: null }, "admin")).toBeNull();
    expect(notificationTarget({ link: null, activity_id: null }, "workspace")).toBeNull();
  });

  it("refuses links a browser would read as another site", () => {
    // "\\" reads as "/", and tabs and newlines are dropped: both make "//host".
    for (const link of ["/\\evil.test/x", "/\tevil.test", "/\n/evil.test", "/admin\\..\\x", "javascript:alert(1)"]) {
      expect(notificationTarget({ link, activity_id: null }, "admin")).toBeNull();
    }
    // With a bad link and an activity, the activity still opens.
    expect(notificationTarget({ link: "/\\evil.test", activity_id: "a1" }, "workspace")).toEqual({ kind: "activity", id: "a1" });
  });
});

describe("typeTone", () => {
  it("colours alerts and approvals so they stand out", () => {
    expect(typeTone("alert")).toBe("danger");
    expect(typeTone("approval_request")).toBe("warning");
    expect(typeTone("general")).toBe("neutral");
  });
});

describe("web push helpers", () => {
  it("decodes a base64url VAPID key", () => {
    expect(Array.from(urlBase64ToUint8Array("AQID_-8"))).toEqual([1, 2, 3, 255, 239]);
  });

  it("names the device from its user agent", () => {
    const mac =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
    const edge = "Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36 Edg/131.0";
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1";
    expect(deviceLabel(mac)).toBe("Chrome on Mac");
    expect(deviceLabel(edge)).toBe("Edge on Windows");
    expect(deviceLabel(iphone)).toBe("Safari on iOS");
  });

  it("only opens Atlas pages from a push", () => {
    const worker = readFileSync(join(here, "../../../public/atlas-push-sw.js"), "utf8");
    const safePath = new Function(
      `${worker.match(/function safePath[\s\S]*?\n}/)![0]}; return safePath;`,
    )() as (value: unknown) => string;
    expect(safePath("/admin/approvals")).toBe("/admin/approvals");
    expect(safePath("//evil.test")).toBe("/");
    expect(safePath("https://evil.test")).toBe("/");
    expect(safePath(undefined)).toBe("/");
    // Browsers read "\\" as "/" and drop tabs: both would leave Atlas.
    expect(safePath("/\\evil.test")).toBe("/");
    expect(safePath("/\t/evil.test")).toBe("/");
  });
});
