import { defineModule } from "./types";

export default defineModule({
  key: "auth",
  title: "Sign-in and sessions",
  done: true,
  cases: [
    { id: "AUTH-001", title: "Sign in with email and password from the sign-in dialog; land on the right home for the role (admin app, build pages, support desk, workspace)" },
    { id: "AUTH-002", title: "A wrong password or unknown email gets the same message" },
    { id: "AUTH-003", title: "Repeated wrong passwords from one address lock the account for that address only" },
    { id: "AUTH-004", title: "The sign-in page and dialog return to a safe in-app callbackUrl (also after a signed-out visit to an admin page); outside or tricky URLs (//, backslash, tab) land inside Atlas" },
    { id: "AUTH-005", title: "Forgot password always answers the same; the reset link (stand-in email) sets a new password; the old one stops working; a used link fails" },
    { id: "AUTH-006", title: "Password strength is checked when setting a new password" },
    { id: "AUTH-007", title: "The access token renews in the background; a reload keeps the person signed in" },
    { id: "AUTH-008", title: "Sign out ends the session on the server; the old token and refresh cookie stop working" },
    { id: "AUTH-009", title: "Devices: the person sees their sessions, ends one, and signs out everywhere else" },
    { id: "AUTH-010", title: "A disabled person is signed out at once and can't sign in" },
    { id: "AUTH-011", title: "The sign-in dialog offers the providers the server has configured (Google, Microsoft)" },
    { id: "AUTH-012", title: "Google / Microsoft sign-in through the stand-in identity provider (OIDC code flow with PKCE and nonce); unknown or unverified emails, a cancelled sign-in and a forged state are refused" },
    { id: "AUTH-013", title: "Change own password from Sign-in & security (current password required); other devices are signed out" },
    { id: "AUTH-014", title: "API calls without a token, or with a bad or expired one, are refused with 401; the published signing keys hold nothing private" },
  ],
});
