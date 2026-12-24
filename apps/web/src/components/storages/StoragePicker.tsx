import { Link } from "@/i18n/navigation";
import { useEffect, useMemo, useState } from "react";

import { Switch } from "@/components/team-builder/TeamTaskSettings";
import { Badge } from "@/components/ui/Badge";
import { Label, Select } from "@/components/ui/Field";
import { CloseIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_ATTACHED,
  storageOptions,
  type StorageOption,
  type StorageScope,
  type ToolStorageAccess,
  type ToolStorageSettings,
} from "@/lib/api/storages";
import { useAgentOsToken } from "@/lib/auth/token";

function useStorageOptions() {
  const { getAccessToken } = useAgentOsToken();
  const [options, setOptions] = useState<StorageOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const found = await storageOptions(await getAccessToken());
        if (live) setOptions(found);
      } catch (reason) {
        if (live) setError(formatApiError(reason, "Couldn't load storages"));
      }
    })();
    return () => {
      live = false;
    };
  }, [getAccessToken]);

  return { options, error };
}

/** "All storages" or "Only these", with a list to pick from for the latter. */
function StorageChooser({
  id,
  scope,
  ids,
  onScope,
  onIds,
}: {
  id: string;
  scope: StorageScope;
  ids: string[];
  onScope: (scope: StorageScope) => void;
  onIds: (ids: string[]) => void;
}) {
  const { options, error } = useStorageOptions();
  const byId = useMemo(() => new Map((options ?? []).map((item) => [item.id, item])), [options]);
  const choices = (options ?? []).filter((item) => !ids.includes(item.id));
  const full = ids.length >= MAX_ATTACHED;

  return (
    <div className="space-y-2">
      <div>
        <Label htmlFor={`${id}-scope`}>Which storages</Label>
        <Select
          id={`${id}-scope`}
          value={scope}
          onChange={(event) => onScope(event.target.value as StorageScope)}
        >
          <option value="all">All storages in this workspace</option>
          <option value="selected">Only the ones I choose</option>
        </Select>
      </div>
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {options && options.length === 0 ? (
        <p className="text-sm text-slate-muted">
          No storages yet.{" "}
          <Link href="/admin/storages/new" className="text-teal hover:underline">
            Create one
          </Link>
          .
        </p>
      ) : null}
      {scope === "selected" ? (
        <div>
          {ids.length ? (
            <ul className="mb-2 space-y-1.5" aria-label="Chosen storages">
              {ids.map((storageId) => {
                const item = byId.get(storageId);
                return (
                  <li
                    key={storageId}
                    className="flex items-center justify-between gap-2 rounded-md border border-line px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      {item ? (
                        <Link
                          href={`/admin/storages/${item.id}`}
                          className="block truncate text-sm font-medium hover:underline"
                        >
                          {item.display_name}
                        </Link>
                      ) : (
                        <p className="truncate text-sm text-slate-muted">
                          {options ? "A deleted storage" : "Loading…"}
                        </p>
                      )}
                      {item ? (
                        <p className="truncate text-xs text-slate-muted">
                          {item.name}
                          {item.active ? "" : " · turned off"}
                        </p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="rounded p-1 text-slate-muted hover:bg-mist hover:text-ink"
                      aria-label={`Remove ${item?.display_name ?? "storage"}`}
                      onClick={() => onIds(ids.filter((value) => value !== storageId))}
                    >
                      <CloseIcon />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mb-2 text-xs text-amber-700">
              Choose at least one storage, or it can't reach any.
            </p>
          )}
          {full ? (
            <p className="text-xs text-slate-muted">{MAX_ATTACHED} is the most you can choose.</p>
          ) : choices.length ? (
            <ul className="max-h-48 space-y-1 overflow-y-auto" aria-label="Storages to choose">
              {choices.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => onIds([...ids, item.id])}
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-dashed border-line px-2.5 py-1.5 text-left hover:bg-mist"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm">{item.display_name}</span>
                      <span className="block truncate text-xs text-slate-muted">
                        {item.description || item.name}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs text-teal">Choose</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface StorageSettingsValue {
  storage: boolean;
  storageScope: StorageScope;
  storageIds: string[];
  storageWrite: boolean;
}

/** The Storage switch for agents and teams: off by default, all storages once on. */
export function StorageAccessSection({
  id,
  value,
  onChange,
  description,
}: {
  id: string;
  value: StorageSettingsValue;
  onChange: (value: StorageSettingsValue) => void;
  description: string;
}) {
  const set = (patch: Partial<StorageSettingsValue>) => onChange({ ...value, ...patch });
  return (
    <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Storage</h2>
        <Badge tone={value.storage ? "info" : "neutral"} uppercase={false}>
          {value.storage ? (value.storageWrite ? "Read and write" : "Read only") : "Off"}
        </Badge>
      </div>
      <p className="text-xs text-slate-muted">{description}</p>
      <Switch
        id={`${id}-on`}
        label="Use storages"
        hint="Give it tools to look up records in your storages"
        checked={value.storage}
        onChange={(storage) => set({ storage })}
      />
      {value.storage ? (
        <>
          <StorageChooser
            id={id}
            scope={value.storageScope}
            ids={value.storageIds}
            onScope={(storageScope) => set({ storageScope })}
            onIds={(storageIds) => set({ storageIds })}
          />
          <Switch
            id={`${id}-write`}
            label="Can write"
            hint="Also let it save and delete records"
            checked={value.storageWrite}
            onChange={(storageWrite) => set({ storageWrite })}
          />
        </>
      ) : null}
    </section>
  );
}

/** Storage access for a Python tool, used through self.storage / ctx.storage. */
export function ToolStorageAccessField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: ToolStorageSettings;
  onChange: (value: ToolStorageSettings) => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-line p-3">
      <div>
        <Label htmlFor={`${id}-access`} hint="What self.storage can do when this tool runs">
          Storage access
        </Label>
        <Select
          id={`${id}-access`}
          value={value.access}
          onChange={(event) =>
            onChange({ ...value, access: event.target.value as ToolStorageAccess })
          }
        >
          <option value="none">None</option>
          <option value="read">Read records</option>
          <option value="write">Read and write records</option>
        </Select>
      </div>
      {value.access !== "none" ? (
        <StorageChooser
          id={id}
          scope={value.scope}
          ids={value.storage_ids}
          onScope={(scope) => onChange({ ...value, scope })}
          onIds={(storage_ids) => onChange({ ...value, storage_ids })}
        />
      ) : null}
    </div>
  );
}
