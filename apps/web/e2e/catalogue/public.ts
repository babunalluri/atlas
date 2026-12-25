import { defineModule } from "./types";

export default defineModule({
  key: "public",
  title: "Public chat, embed and interfaces",
  done: false,
  cases: [
    { id: "PUBLIC-001", title: "A team or flow opened to the public answers anonymous chat; closed ones don't" },
    { id: "PUBLIC-002", title: "Identity challenge and verify (stand-in email code), wrong codes counted" },
    { id: "PUBLIC-003", title: "Per-address and per-channel limits refuse floods" },
    { id: "PUBLIC-004", title: "Embed pages (agent, team, flow, workspace) with host-verified sign-in" },
    { id: "PUBLIC-005", title: "A2A agent card and runs; AG-UI runs" },
    { id: "PUBLIC-006", title: "Public errors say only the kind of failure" },
  ],
});
