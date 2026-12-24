import { useEffect } from "react";

import { useRouter } from "@/i18n/navigation";

/** Moved: tenants are now managed under Organizations. */
export default function PlatformTenantsPage() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/admin/organizations");
  }, [router]);
  return null;
}
