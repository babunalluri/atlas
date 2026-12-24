import { AdminView } from "@/components/layout/AdminView";
import { SecretsVariables } from "@/components/secrets-variables/SecretsVariables";
import { listOrgValues, listPlatformValues } from "@/lib/api/secrets-variables";

async function render(token: string) {
  const [values, platform] = await Promise.all([
    listOrgValues(token),
    listPlatformValues(token).catch(() => []),
  ]);
  return <SecretsVariables initialValues={values} platform={platform} />;
}

export default function SecretsVariablesPage() {
  return <AdminView load={render} />;
}
