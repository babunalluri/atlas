import { defineModule } from "./types";

export default defineModule({
  key: "onboarding",
  title: "Onboarding and setup guide",
  done: true,
  cases: [
    { id: "ONBOARD-001", title: "An organization without a workspace: its admin is sent to create it, and creating it provisions the workspace for the organization in the sign-in (slug checked, one per organization); anyone else is told to ask an admin" },
    { id: "ONBOARD-002", title: "The setup guide shows each step (Wing, Teams & Flows, Agent, Tool, LLMs, People & Access, Integrations) with done state from real data" },
    { id: "ONBOARD-003", title: "Leaving the guide to create or open something offers 'Back to setup', which returns to the step (and can be hidden)" },
    { id: "ONBOARD-004", title: "Admins and builders see the setup guide (builders can't do People or Integrations); support users and members don't" },
  ],
});
