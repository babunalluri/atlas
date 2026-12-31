import { defineModule } from "./types";

export default defineModule({
  key: "harness",
  title: "Test harness: stand-ins, closed network, seeded accounts",
  done: true,
  cases: [
    { id: "HARNESS-001", title: "Every seeded account signs in with its password and has its role in its organization" },
    { id: "HARNESS-002", title: "A wrong password is refused, even on the test sign-in" },
    { id: "HARNESS-003", title: "The API can't reach the network: a host with no stand-in is refused and recorded; a raw socket to a public address is refused" },
    { id: "HARNESS-004", title: "The scripted model answers like OpenAI: default reply, #reply, #tool then the tool's result, queued answers in order, JSON for a schema, streaming, embeddings" },
    { id: "HARNESS-005", title: "Slack, Telegram, Meta, AgentMail, Resend, web push, Razorpay and the test website answer and are recorded in the outbox (secrets left out)" },
    { id: "HARNESS-006", title: "Resetting the stand-ins empties the outbox and the model's queue" },
    { id: "HARNESS-007", title: "The browser can't reach the network either, not even when a page or the API redirects it to an outside site" },
  ],
});
