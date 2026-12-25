import { defineModule } from "./types";

export default defineModule({
  key: "onboarding",
  title: "Onboarding and setup guide",
  done: false,
  cases: [
    { id: "ONBOARD-001", title: "An organization without a workspace is sent to create it; creating it provisions the workspace" },
    { id: "ONBOARD-002", title: "The setup guide shows each step (Wing, Teams & Flows, Agent, Tool, LLMs, People & Access, Integrations) with done state from real data" },
    { id: "ONBOARD-003", title: "Leaving the guide to create something offers 'Back to setup' and returns to the step" },
    { id: "ONBOARD-004", title: "Builders see the setup guide; support users and members don't" },
  ],
});
