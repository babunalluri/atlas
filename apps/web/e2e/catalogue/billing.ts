import { defineModule } from "./types";

export default defineModule({
  key: "billing",
  title: "Billing and credits",
  done: false,
  cases: [
    { id: "BILLING-001", title: "Wallet and ledger shown; platform admin grants credits" },
    { id: "BILLING-002", title: "Plans: list and edit; subscribe" },
    { id: "BILLING-003", title: "Checkout for a subscription and a credit pack (stand-in Razorpay order)" },
    { id: "BILLING-004", title: "A Razorpay webhook credits a payment once, for what was paid" },
    { id: "BILLING-005", title: "Runs are refused without credits" },
  ],
});
