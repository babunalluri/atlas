import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Label, Select, Textarea } from "@/components/ui/Field";
import { CloseIcon, PencilIcon, PlusIcon, RefreshIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import {
  createUserMemory,
  deleteUserMemory,
  listUserMemories,
  optimizeUserMemories,
  updateUserMemory,
} from "@/lib/api/admin";
import { listPeople, type Person } from "@/lib/api/impressions";
import type { UserMemory } from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";

/**
 * Agno's per-person memories (agents with persistent memory keep them). Pick a
 * person, then read, add, edit, summarize or delete what agents remember.
 */
export function MemoriesPanel({
  initialUserId = "",
  embedded = false,
}: {
  initialUserId?: string;
  /** Shown as a tab inside the Memory page: no page heading of its own. */
  embedded?: boolean;
}) {
  const tCommon = useTranslations("common");
  const { getAccessToken } = useAgentOsToken();
  const [userId, setUserId] = useState(initialUserId);
  const [memories, setMemories] = useState<UserMemory[]>([]);
  const [draft, setDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [people, setPeople] = useState<Person[] | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const found = await listPeople(await getAccessToken());
        if (live) setPeople(found);
      } catch {
        if (live) setPeople([]);
      }
    })();
    return () => {
      live = false;
    };
  }, [getAccessToken]);

  async function refresh(targetUserId = userId) {
    if (!targetUserId.trim()) {
      setError("Choose a person to load their memories.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setMemories(await listUserMemories(await getAccessToken(), targetUserId.trim()));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Failed to load memories");
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!userId.trim() || !draft.trim()) {
      setError("Choose a person and write the memory.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const token = await getAccessToken();
      if (editingId) {
        await updateUserMemory(token, editingId, {
          userId: userId.trim(),
          memory: draft.trim(),
        });
      } else {
        await createUserMemory(token, {
          userId: userId.trim(),
          memory: draft.trim(),
        });
      }
      setDraft("");
      setEditingId(null);
      await refresh(userId.trim());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Save failed");
      setBusy(false);
    }
  }

  async function optimize() {
    if (!userId.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await optimizeUserMemories(
        await getAccessToken(),
        userId.trim(),
        true,
      );
      setMemories(result.memories);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Optimize failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(memory: UserMemory) {
    setBusy(true);
    setError(null);
    try {
      await deleteUserMemory(await getAccessToken(), memory.id, userId.trim());
      setMemories((current) => current.filter((item) => item.id !== memory.id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Delete failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {embedded ? (
        <p className="max-w-2xl text-sm text-slate-muted">
          What agents with persistent memory keep about each person, separate from memory groups.
          Choose a person to read, add, edit, summarize or delete their memories.
        </p>
      ) : (
        <header>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Personal memories</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            What agents with persistent memory keep about each person in this workspace.
          </p>
        </header>
      )}

      <section className="grid gap-3 rounded-xl border border-line bg-raised/50 p-4 md:grid-cols-[1.2fr_auto_auto]">
        <div>
          <Label htmlFor="memory-user">Person</Label>
          <Select
            id="memory-user"
            value={userId}
            onChange={(event) => {
              setUserId(event.target.value);
              setMemories([]);
              if (event.target.value) void refresh(event.target.value);
            }}
          >
            <option value="">{people === null ? "Loading people…" : "Choose a person"}</option>
            {(people ?? []).map((person) => (
              <option key={person.user_id} value={person.user_id}>
                {person.label}
                {person.email && person.email !== person.label ? ` (${person.email})` : ""}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex items-end">
          <Button disabled={busy} icon={<RefreshIcon />} onClick={() => refresh()}>
            {busy ? "Loading…" : "Load"}
          </Button>
        </div>
        <div className="flex items-end">
          <Button variant="secondary" disabled={busy || !userId.trim()} icon={<RefreshIcon />} onClick={optimize}>
            Optimize
          </Button>
        </div>
      </section>

      <section className="grid gap-3 rounded-xl border border-line bg-raised/50 p-4">
        <Label htmlFor="memory-draft">
          {editingId ? "Update memory" : "New memory"}
        </Label>
        <Textarea
          id="memory-draft"
          rows={3}
          value={draft}
          placeholder="User prefers concise answers…"
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="flex justify-end gap-2">
          {editingId ? (
            <Button
              variant="secondary"
              icon={<CloseIcon />}
              onClick={() => {
                setEditingId(null);
                setDraft("");
              }}
            >
              {tCommon("cancel")}
            </Button>
          ) : null}
          <Button
            variant="accent"
            disabled={busy}
            icon={editingId ? <SaveIcon /> : <PlusIcon />}
            onClick={save}
          >
            {editingId ? "Update" : "Create"}
          </Button>
        </div>
      </section>

      {error ? <p className="text-sm text-rose">{error}</p> : null}

      <section className="table-shell rounded-xl">
        {memories.map((memory) => (
          <div
            key={memory.id}
            className="flex flex-col gap-2 border-b border-line/60 px-4 py-3 last:border-0 md:flex-row md:items-start md:justify-between"
          >
            <div className="min-w-0">
              <p className="text-sm">{memory.memory}</p>
              <p className="mono-cell mt-1 text-slate-muted">{memory.id}</p>
            </div>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                icon={<PencilIcon />}
                onClick={() => {
                  setEditingId(memory.id);
                  setDraft(memory.memory);
                }}
              >
                Edit
              </Button>
              <Button variant="secondary" icon={<TrashIcon />} onClick={() => remove(memory)}>
                Delete
              </Button>
            </div>
          </div>
        ))}
        {memories.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-slate-muted">
            No memories loaded yet.
          </p>
        ) : null}
      </section>
    </div>
  );
}
