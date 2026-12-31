import { LLMList } from "@/components/llms/LLMList";
import { listLLMProviders, listLLMs } from "@/lib/api/llms";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const [llms, providers] = await Promise.all([listLLMs(token), listLLMProviders(token)]);
  return <LLMList initial={llms} providers={providers} />;
}

export default function LLMsPage() {
  return <AdminView load={(token) => render(token)} />;
}
