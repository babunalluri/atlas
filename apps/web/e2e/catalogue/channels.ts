import { defineModule } from "./types";

export default defineModule({
  key: "channels",
  title: "Slack, Telegram, WhatsApp and email channels",
  done: false,
  cases: [
    { id: "CHANNELS-001", title: "Admin binds a Slack workspace to a team; a signed Slack event is answered (stand-in)" },
    { id: "CHANNELS-002", title: "Slack people: guests / match / members; DMs run as the matched member" },
    { id: "CHANNELS-003", title: "Telegram: webhook registered with the secret; messages without it are refused; answered" },
    { id: "CHANNELS-004", title: "WhatsApp: verify token challenge; X-Hub-Signature-256 required; answered" },
    { id: "CHANNELS-005", title: "Inbound email (Resend webhook): DMARC-authenticated sender is the member, others are guests" },
    { id: "CHANNELS-006", title: "Events are deduplicated and bodies over 1 MB refused" },
  ],
});
