import { defineModule } from "./types";

export default defineModule({
  key: "organizations",
  title: "Organizations (platform)",
  done: false,
  cases: [
    { id: "ORGS-001", title: "Platform admin lists, creates and edits organizations; summary" },
    { id: "ORGS-002", title: "Members tab with bulk CSV" },
    { id: "ORGS-003", title: "Import wings & teams and LLMs (no credentials, no keys)" },
    { id: "ORGS-004", title: "OIDC SSO set up, checked and turned on; sign-in through the stand-in IdP" },
    { id: "ORGS-005", title: "SAML SSO metadata and sign-in" },
    { id: "ORGS-006", title: "Embed settings: host verify URL / OIDC ID token, allowed origins" },
    { id: "ORGS-007", title: "Wallet, features and user signup (domains, one org per domain)" },
    { id: "ORGS-008", title: "An org IdP never signs in a platform admin or another org's people" },
  ],
});
