import { describe, expect, it, vi } from "vitest";

import type { DashboardTarget } from "@/lib/api/wings";
import {
  BRIDGE_SDK,
  BridgeError,
  MAX_MESSAGE_CHARS,
  findTarget,
  handleBridgeRequest,
  isBridgeRequest,
  withBridge,
  dashboardCsp,
  STARTER_DASHBOARD,
  type BridgeDeps,
  type BridgeRequest,
} from "./bridge";

const TARGETS: DashboardTarget[] = [
  { type: "team", id: "t-1", slug: "sales", name: "Sales", published: true },
  { type: "workflow", id: "w-1", slug: "onboard", name: "Onboard", published: true },
  { type: "agent", id: "a-1", slug: "writer", name: "Writer", published: true },
  { type: "tool", id: "x-1", slug: "crm", name: "CRM", published: true },
];

function deps(overrides: Partial<BridgeDeps> = {}): BridgeDeps {
  return {
    context: {
      wing: { id: "wing-1", slug: "sales-lead", name: "Sales Lead" },
      dashboard: { id: "d-1", name: "Pipeline", version: 3 },
      targets: TARGETS.map((t) => ({ type: t.type, slug: t.slug, name: t.name })),
      preview: false,
    },
    targets: TARGETS,
    run: vi.fn(async (kind, target, message) => ({ kind, slug: target.slug, message })),
    callTool: vi.fn(async (target, fn, args) => ({ tool: target.slug, fn, args })),
    describeTool: vi.fn(async (target) => ({ slug: target.slug })),
    ...overrides,
  };
}

function req(method: BridgeRequest["method"], params?: Record<string, unknown>): BridgeRequest {
  return { __atlas: 1, id: "r1", method, params };
}

const APP = "http://localhost:3110";

describe("withBridge", () => {
  const head = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${dashboardCsp(APP)}"><script>${BRIDGE_SDK}</script>`;

  it("puts the policy and the SDK before anything the dashboard wrote", () => {
    for (const html of [
      "<!doctype html><html><head><title>x</title></head><body></body></html>",
      '<html lang="en"><head data-x="1"></head></html>',
      "<p>plain</p>",
      // A script ahead of <head> must not run before the policy.
      "<script>fetch('https://evil.test')</script><html><head></head></html>",
    ]) {
      const out = withBridge(html, APP);
      expect(out.startsWith(head)).toBe(true);
      expect(out.indexOf(BRIDGE_SDK)).toBeLessThan(out.indexOf(html.replace(/^<!doctype html>/i, "")));
    }
  });

  it("keeps one doctype, first", () => {
    const out = withBridge("  <!DOCTYPE html><div>hi</div>", APP);
    expect(out.match(/<!doctype/gi)).toHaveLength(1);
    expect(out.endsWith("<div>hi</div>")).toBe(true);
  });

  it("lets the dashboard reach nothing on its own", () => {
    for (const rule of [
      "default-src 'none'",
      "connect-src 'none'",
      "form-action 'none'",
      "frame-src 'none'",
      "base-uri 'none'",
    ]) {
      expect(dashboardCsp(APP)).toContain(rule);
    }
  });

  it("may load Atlas's own React, and nothing else from Atlas", () => {
    const scripts = dashboardCsp(APP).split("; ").find((rule) => rule.startsWith("script-src"))!;
    expect(scripts.split(" ")).toContain(`${APP}/vendor/react.js`);
    expect(scripts.split(" ")).not.toContain(APP);
    expect(scripts).not.toContain("'self'");
    // Only a plain origin is ever written into the policy.
    for (const bad of ["null", "", "http://x; script-src *", "javascript:alert(1)"]) {
      expect(dashboardCsp(bad)).toBe(dashboardCsp("null"));
      expect(dashboardCsp(bad)).not.toContain("vendor");
    }
  });

  it("names the app's React in the page it builds", () => {
    expect(withBridge("<p>x</p>", APP)).toContain(`script-src 'unsafe-inline' 'unsafe-eval' https: ${APP}/vendor/react.js;`);
  });
});

describe("the starter dashboard", () => {
  it("loads React from Atlas, not from a CDN", () => {
    expect(STARTER_DASHBOARD).toContain('<script src="/vendor/react.js"></script>');
    expect(STARTER_DASHBOARD).not.toMatch(/https?:\/\//);
  });
});

describe("isBridgeRequest", () => {
  it("accepts tagged requests for known methods only", () => {
    expect(isBridgeRequest(req("runTeam"))).toBe(true);
    expect(isBridgeRequest({ ...req("runTeam"), __atlas: 2 })).toBe(false);
    expect(isBridgeRequest({ __atlas: 1, id: "r", method: "fetchToken" })).toBe(false);
    expect(isBridgeRequest({ __atlas: 1, id: "", method: "context" })).toBe(false);
    expect(isBridgeRequest("runTeam")).toBe(false);
    expect(isBridgeRequest(null)).toBe(false);
  });
});

describe("findTarget", () => {
  it("finds by slug or id within the right type", () => {
    expect(findTarget(TARGETS, "team", "sales").id).toBe("t-1");
    expect(findTarget(TARGETS, "tool", "x-1").slug).toBe("crm");
  });

  it("refuses targets outside the allowlist or of another type", () => {
    expect(() => findTarget(TARGETS, "team", "support")).toThrow(BridgeError);
    expect(() => findTarget(TARGETS, "team", "crm")).toThrow(/may not use the team/);
    expect(() => findTarget(TARGETS, "agent", "")).toThrow(/Name the agent/);
  });
});

describe("handleBridgeRequest", () => {
  it("returns the context", async () => {
    const d = deps();
    await expect(handleBridgeRequest(req("context"), d)).resolves.toBe(d.context);
  });

  it("runs allowed teams, workflows and agents", async () => {
    const d = deps();
    await handleBridgeRequest(req("runTeam", { ref: "sales", message: "hi", sessionId: "s1" }), d);
    await handleBridgeRequest(req("runWorkflow", { ref: "w-1", message: "go" }), d);
    await handleBridgeRequest(req("runAgent", { ref: "writer", message: "draft" }), d);
    expect(d.run).toHaveBeenNthCalledWith(1, "team", TARGETS[0], "hi", "s1");
    expect(d.run).toHaveBeenNthCalledWith(2, "workflow", TARGETS[1], "go", undefined);
    expect(d.run).toHaveBeenNthCalledWith(3, "agent", TARGETS[2], "draft", undefined);
  });

  it("checks the message", async () => {
    const d = deps();
    await expect(handleBridgeRequest(req("runTeam", { ref: "sales", message: " " }), d)).rejects.toThrow(
      /message is required/,
    );
    await expect(
      handleBridgeRequest(
        req("runTeam", { ref: "sales", message: "x".repeat(MAX_MESSAGE_CHARS + 1) }),
        d,
      ),
    ).rejects.toThrow(/longer than/);
    expect(d.run).not.toHaveBeenCalled();
  });

  it("never runs a target that is not allowed", async () => {
    const d = deps();
    await expect(
      handleBridgeRequest(req("runTeam", { ref: "other", message: "hi" }), d),
    ).rejects.toBeInstanceOf(BridgeError);
    expect(d.run).not.toHaveBeenCalled();
  });

  it("calls tools with a function name and object arguments", async () => {
    const d = deps();
    await expect(
      handleBridgeRequest(req("callTool", { ref: "crm", function: "lookup", arguments: { q: 1 } }), d),
    ).resolves.toEqual({ tool: "crm", fn: "lookup", args: { q: 1 } });
    await expect(
      handleBridgeRequest(req("callTool", { ref: "crm", function: "", arguments: {} }), d),
    ).rejects.toThrow(/function/);
    await expect(
      handleBridgeRequest(req("callTool", { ref: "crm", function: "f", arguments: [1] }), d),
    ).rejects.toThrow(/must be an object/);
    await expect(
      handleBridgeRequest(req("callTool", { ref: "sales", function: "f" }), d),
    ).rejects.toThrow(/may not use the tool/);
    expect(d.callTool).toHaveBeenCalledTimes(1);
  });

  it("describes allowed tools", async () => {
    const d = deps();
    await expect(handleBridgeRequest(req("describeTool", { ref: "crm" }), d)).resolves.toEqual({
      slug: "crm",
    });
  });
});

describe("BRIDGE_SDK", () => {
  it("exposes window.atlas and answers replies from the parent only", async () => {
    const posted: unknown[] = [];
    const listeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
    const parent = { postMessage: (message: unknown) => posted.push(message) };
    const fakeWindow: Record<string, unknown> = {
      parent,
      addEventListener: (_: string, fn: (event: { source: unknown; data: unknown }) => void) =>
        listeners.push(fn),
    };
    new Function("window", BRIDGE_SDK)(fakeWindow);
    const atlas = fakeWindow.atlas as {
      runTeam: (ref: string, message: string) => Promise<unknown>;
    };
    expect(Object.isFrozen(atlas)).toBe(true);

    const pending = atlas.runTeam("sales", "hello");
    const request = posted[0] as BridgeRequest;
    expect(request).toMatchObject({
      __atlas: 1,
      method: "runTeam",
      params: { ref: "sales", message: "hello" },
    });

    // A message from some other window is ignored.
    listeners[0]({ source: {}, data: { __atlas: 1, id: request.id, ok: true, result: "forged" } });
    listeners[0]({ source: parent, data: { __atlas: 1, id: request.id, ok: true, result: "real" } });
    await expect(pending).resolves.toBe("real");
  });
});
