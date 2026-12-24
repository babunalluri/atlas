import { AdminView } from "@/components/layout/AdminView";
import { PlatformSecrets } from "@/components/platform-secrets/PlatformSecrets";
import { listPlatformSecrets, listPlatformTools } from "@/lib/api/platform-secrets";

async function render(token: string) {
  const [rows, tools] = await Promise.all([listPlatformSecrets(token), listPlatformTools(token)]);
  return <PlatformSecrets initialRows={rows} tools={tools} />;
}

export default function PlatformSecretsPage() {
  return <AdminView load={render} />;
}
