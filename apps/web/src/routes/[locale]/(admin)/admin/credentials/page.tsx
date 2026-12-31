import { CredentialsPanel } from "@/components/agent-builder/CredentialsPanel";
import { listCredentials, listToolkitCatalog } from "@/lib/api/admin";
import type { ModelProvider } from "@/lib/api/types";
import { AdminView } from "@/components/layout/AdminView";

const LLM_PROVIDERS: ModelProvider[] = [
  "openai",
  "anthropic",
  "groq",
  "moonshot",
  "nvidia",
  "gemini",
];

async function render(token: string) {
  const [credentials, toolkitCatalog] = await Promise.all([
    listCredentials(token),
    listToolkitCatalog(token),
  ]);
  const llmSet = new Set<string>(LLM_PROVIDERS);
  const toolkitProviders = Array.from(
    new Set(
      toolkitCatalog.flatMap((toolkit) =>
        toolkit.credentials.map((credential) => credential.provider),
      ),
    ),
  )
    .filter((provider) => !llmSet.has(provider))
    .sort();
  return (
    <CredentialsPanel
      initial={credentials}
      providerGroups={[
        { label: "LLM", providers: [...LLM_PROVIDERS] },
        {
          label: "Tools / integrations",
          providers: ["rest_api", ...toolkitProviders],
        },
      ]}
    />
  );
}

export default function CredentialsPage() {
  return <AdminView load={(token) => render(token)} />;
}
