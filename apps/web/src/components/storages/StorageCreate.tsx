import { Link, useRouter } from "@/i18n/navigation";
import { useState } from "react";

import { BackLink } from "@/components/ui/BackLink";
import { Button } from "@/components/ui/Button";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { formatApiError } from "@/lib/agentos/client";
import {
  DEFAULT_QUOTA_MB,
  MAX_QUOTA_MB,
  createStorage,
  nameFrom,
  nameProblem,
  quotaProblem,
  type SchemaMode,
} from "@/lib/api/storages";
import { useAgentOsToken } from "@/lib/auth/token";

export function StorageCreate() {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [displayName, setDisplayName] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [description, setDescription] = useState("");
  const [mode, setMode] = useState<SchemaMode>("schemaless");
  const [quota, setQuota] = useState(String(DEFAULT_QUOTA_MB));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const quotaMb = Number(quota);
    const issue = !displayName.trim()
      ? "Give the storage a display name"
      : (nameProblem(name) ?? quotaProblem(quotaMb));
    if (issue) {
      setError(issue);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const made = await createStorage(await getAccessToken(), {
        name,
        display_name: displayName.trim(),
        description: description.trim(),
        schema_mode: mode,
        quota_mb: quotaMb,
      });
      router.push(`/admin/storages/${made.id}`);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't create the storage"));
      setBusy(false);
    }
  }

  return (
    <form className="mx-auto max-w-3xl space-y-4" onSubmit={(event) => void submit(event)}>
      <header>
        <p className="text-xs text-slate-muted">
          <Link href="/admin/storages" className="hover:text-ink">
            Storages
          </Link>
          <span className="mx-1.5">/</span>New
        </p>
        <div className="flex items-center gap-1.5">
          <BackLink href="/admin/storages" label="Back to storages" />
          <h1 className="font-display text-2xl font-semibold tracking-tight">Create new storage</h1>
        </div>
      </header>

      <section className="grid gap-3 rounded-xl border border-line bg-raised/40 p-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="st-display">Display name</Label>
          <Input
            id="st-display"
            value={displayName}
            maxLength={120}
            placeholder="Customer CRM"
            onChange={(event) => {
              setDisplayName(event.target.value);
              if (!nameEdited) setName(nameFrom(event.target.value));
            }}
          />
        </div>
        <div>
          <Label htmlFor="st-name" hint="Agents and tools use this">
            Name
          </Label>
          <Input
            id="st-name"
            value={name}
            maxLength={63}
            className="font-mono"
            placeholder="crm"
            onChange={(event) => {
              setNameEdited(true);
              setName(event.target.value.toLowerCase());
            }}
          />
          <FieldHint>It can't be changed later.</FieldHint>
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="st-description" hint="Optional">
            Description
          </Label>
          <Textarea
            id="st-description"
            rows={3}
            maxLength={2000}
            value={description}
            placeholder="Leads and accounts the sales agents keep up to date."
            onChange={(event) => setDescription(event.target.value)}
          />
          <FieldHint>Agents read this to know what's inside.</FieldHint>
        </div>
        <div>
          <Label htmlFor="st-mode">Schema type</Label>
          <Select id="st-mode" value={mode} onChange={(event) => setMode(event.target.value as SchemaMode)}>
            <option value="schemaless">Schemaless</option>
            <option value="schemafull">Schemafull</option>
          </Select>
          <FieldHint>
            {mode === "schemaless"
              ? "Tables appear on first write and take any fields."
              : "Tables and their fields must be defined before records are written."}
          </FieldHint>
        </div>
        <div>
          <Label htmlFor="st-quota" hint={`1–${MAX_QUOTA_MB.toLocaleString()}`}>
            Quota (MB)
          </Label>
          <Input
            id="st-quota"
            type="number"
            min={1}
            max={MAX_QUOTA_MB}
            value={quota}
            onChange={(event) => setQuota(event.target.value)}
          />
        </div>
      </section>

      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={() => router.push("/admin/storages")}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={busy}>
          {busy ? "Creating…" : "Create storage"}
        </Button>
      </div>
    </form>
  );
}
