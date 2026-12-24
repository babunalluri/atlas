import { describe, expect, it } from "vitest";

import { inboxBody, targetKey } from "./agent-mail";

const input = {
  orgId: "org-1",
  inboxId: " support@agentmail.to ",
  apiKey: " am_key ",
  webhookSecret: "",
  target: "team:t-1",
  enabled: true,
};

describe("inboxBody", () => {
  it("sends the org, inbox, key and target when creating", () => {
    expect(inboxBody(input, false)).toEqual({
      org_id: "org-1",
      inbox_id: "support@agentmail.to",
      api_key: "am_key",
      webhook_secret: null,
      target_kind: "team",
      target_id: "t-1",
      enabled: true,
    });
  });

  it("keeps the key and secret on an edit that doesn't type them", () => {
    const body = inboxBody({ ...input, apiKey: " ", target: "" }, true);
    expect(body).toEqual({ target_kind: null, target_id: null, enabled: true });
    expect(inboxBody({ ...input, webhookSecret: "whsec_x" }, true)).toHaveProperty(
      "webhook_secret",
      "whsec_x",
    );
  });

  it("clears the secret only when asked, whatever was typed", () => {
    const body = inboxBody({ ...input, webhookSecret: "whsec_x", clearWebhookSecret: true }, true);
    expect(body).toHaveProperty("clear_webhook_secret", true);
    expect(body).not.toHaveProperty("webhook_secret");
  });

  it("names a target by kind and id", () => {
    expect(targetKey({ kind: "workflow", id: "w-1" })).toBe("workflow:w-1");
    expect(targetKey(null)).toBe("");
  });
});
