import { defineModule } from "./types";

export const ACCESS_CASES = {
  pageAccess: "[ACCESS-001]",
} as const;

export default defineModule({
  key: "access",
  title: "Page access by role",
  done: true,
  cases: [
    {
      id: "ACCESS-001",
      title:
        "Every page × every visitor (signed out, platform admin, org admin, builder, support L1/L2, member, another org's member): allowed visitors see the page, the rest land on sign-in, their own workspace or their desk",
    },
  ],
});
