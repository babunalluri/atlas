import { Link } from "@/i18n/navigation";
import { useEffect, useState } from "react";

import { Switch } from "@/components/team-builder/TeamTaskSettings";
import { Badge } from "@/components/ui/Badge";
import { FieldHint, Label, Select } from "@/components/ui/Field";
import { formatApiError } from "@/lib/agentos/client";
import { groupOptions, type GroupOption } from "@/lib/api/memory";
import { useAgentOsToken } from "@/lib/auth/token";

export interface MemorySettingsValue {
  memoryLearning: boolean;
  memoryRetrieval: boolean;
  memoryGroupId: string | null;
}

/** Memory learning and retrieval for an agent or team, and the group they use. */
export function MemorySettingsSection({
  id,
  value,
  onChange,
  subject,
}: {
  id: string;
  value: MemorySettingsValue;
  onChange: (value: MemorySettingsValue) => void;
  subject: "agent" | "team";
}) {
  const { getAccessToken } = useAgentOsToken();
  const [options, setOptions] = useState<GroupOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<MemorySettingsValue>) => onChange({ ...value, ...patch });
  const on = value.memoryLearning || value.memoryRetrieval;

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const found = await groupOptions(await getAccessToken());
        if (live) setOptions(found);
      } catch (reason) {
        if (live) setError(formatApiError(reason, "Couldn't load memory groups"));
      }
    })();
    return () => {
      live = false;
    };
  }, [getAccessToken]);

  const fallback = options?.find((item) => item.is_default);
  const missing = value.memoryGroupId && options && !options.some((item) => item.id === value.memoryGroupId);

  return (
    <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Memory</h2>
        <Badge tone={on ? "info" : "neutral"} uppercase={false}>
          {value.memoryLearning && value.memoryRetrieval
            ? "Learns and recalls"
            : value.memoryLearning
              ? "Learns"
              : value.memoryRetrieval
                ? "Recalls"
                : "Off"}
        </Badge>
      </div>
      <p className="text-xs text-slate-muted">
        A shared memory of people, things and facts. What the {subject} learns stays with each person until an
        admin approves sharing it with everyone.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Switch
          id={`${id}-learning`}
          label="Memory learning"
          hint="Learn facts from conversations and save them to the memory group"
          checked={value.memoryLearning}
          onChange={(memoryLearning) => set({ memoryLearning })}
        />
        <Switch
          id={`${id}-retrieval`}
          label="Memory retrieval"
          hint="Use relevant facts from the memory group while running"
          checked={value.memoryRetrieval}
          onChange={(memoryRetrieval) => set({ memoryRetrieval })}
        />
      </div>
      {on ? (
        <div className="max-w-sm">
          <Label htmlFor={`${id}-group`}>Memory group</Label>
          <Select
            id={`${id}-group`}
            value={value.memoryGroupId ?? ""}
            onChange={(event) => set({ memoryGroupId: event.target.value || null })}
          >
            <option value="">{fallback ? `${fallback.name} (default)` : "The default group"}</option>
            {(options ?? [])
              .filter((item) => !item.is_default)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            {missing ? <option value={value.memoryGroupId ?? ""}>A deleted group</option> : null}
          </Select>
          <FieldHint>
            The group it learns from and adds to.{" "}
            <Link href="/admin/memory" className="text-teal hover:underline">
              Manage memory
            </Link>
          </FieldHint>
          {error ? <p className="text-sm text-rose">{error}</p> : null}
        </div>
      ) : null}
    </section>
  );
}
