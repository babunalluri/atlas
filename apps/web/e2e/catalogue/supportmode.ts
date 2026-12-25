import { defineModule } from "./types";

export default defineModule({
  key: "supportmode",
  title: "Support mode",
  done: false,
  cases: [
    { id: "SUPPORTMODE-001", title: "Platform admin creates a one-time support link with a reason" },
    { id: "SUPPORTMODE-002", title: "The link signs in as the person with a banner; it is listed in their devices" },
    { id: "SUPPORTMODE-003", title: "Either side ends the support session" },
    { id: "SUPPORTMODE-004", title: "Support sessions can't mint keys, connect accounts, add devices, change password or vault, or sign out other devices" },
    { id: "SUPPORTMODE-005", title: "Never for a platform admin or oneself; audit entries written" },
  ],
});
