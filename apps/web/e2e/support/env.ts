/** Where the suite's servers listen; scripts/backend.sh and the config read the same variables. */
export const API_PORT = Number(process.env.E2E_API_PORT ?? 7810);
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 3110);
export const SANDBOX_PORT = Number(process.env.E2E_SANDBOX_PORT ?? 7830);
export const API_URL = `http://localhost:${API_PORT}`;
export const WEB_URL = `http://localhost:${WEB_PORT}`;
export const SANDBOX_URL = `http://localhost:${SANDBOX_PORT}`;
export const LOCALE = "en";
/** What scripts/backend.sh gives the API for inbound email. */
export const RESEND_WEBHOOK_SECRET = "whsec_ZTJlLXJlc2VuZC13ZWJob29rLXNlY3JldA==";
/** Signs the stand-in Razorpay's webhooks (RAZORPAY_WEBHOOK_SECRET in scripts/backend.sh). */
export const RAZORPAY_WEBHOOK_SECRET = "rzp-e2e-webhook-secret";
export const INBOUND_DOMAIN = "inbound.e2e.example";
export const TRUSTED_MAIL_SERVER = "mx.e2e.example";
