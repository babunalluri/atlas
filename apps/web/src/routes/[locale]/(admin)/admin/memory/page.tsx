import { AdminView } from "@/components/layout/AdminView";
import { MemoryHome, type HomeTab } from "@/components/memory/MemoryHome";
import { listGroups } from "@/lib/api/memory";
import type { PageProps } from "@/lib/router";

const TABS: HomeTab[] = ["groups", "requests", "audit", "personal"];

async function render(token: string, tab: HomeTab) {
  return <MemoryHome initialTab={tab} initialGroups={await listGroups(token)} />;
}

export default function MemoryPage({ searchParams }: PageProps) {
  const asked = searchParams.get("tab") as HomeTab | null;
  const tab = asked && TABS.includes(asked) ? asked : "groups";
  return <AdminView load={(token) => render(token, tab)} />;
}
