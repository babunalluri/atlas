"use client";

import { useState } from "react";

import { WorkspaceDashboardView } from "@/components/metrics/WorkspaceDashboardView";
import { getWorkspaceDashboard, type WorkspaceDashboardData } from "@/lib/api/admin";
import { useAgentOsToken } from "@/lib/auth/token";

export function WorkspaceDashboard({
  initialData,
}: {
  initialData: WorkspaceDashboardData;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [data, setData] = useState(initialData);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setRefreshing(true);
    setError(null);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in to refresh metrics.");
      setData(await getWorkspaceDashboard(token, data.range_days));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Refresh failed");
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <WorkspaceDashboardView
      data={data}
      refreshing={refreshing}
      onRefresh={() => void refresh()}
      error={error}
    />
  );
}
