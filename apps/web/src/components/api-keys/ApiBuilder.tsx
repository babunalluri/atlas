import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/Button";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { CopyIcon } from "@/components/ui/icons";
import { BUILDER_ENDPOINTS, buildCurl, type BuilderParam } from "@/lib/api/api-builder";
import type { ApiKey } from "@/lib/api/api-keys";
import { getWing, type WingMember, type WingSummary } from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { apiUrl } from "@/lib/env";

/**
 * Builds a ready-to-run curl command for the Wing API. The key is read from
 * $ATLAS_API_KEY: Atlas no longer has it after it was shown once.
 */
export function ApiBuilder({ keys, wings }: { keys: ApiKey[]; wings: WingSummary[] }) {
  const { getAccessToken } = useAgentOsToken();
  const [keyId, setKeyId] = useState(keys[0]?.id ?? "");
  const [endpointId, setEndpointId] = useState(BUILDER_ENDPOINTS[0].id);
  const [values, setValues] = useState<Record<string, string>>({});
  const [members, setMembers] = useState<WingMember[]>([]);
  const [copied, setCopied] = useState(false);
  const endpoint = BUILDER_ENDPOINTS.find((item) => item.id === endpointId) ?? BUILDER_ENDPOINTS[0];
  const key = keys.find((item) => item.id === keyId) ?? null;
  const wingSlug = values.wing ?? "";

  useEffect(() => {
    if (!keys.some((item) => item.id === keyId)) setKeyId(keys[0]?.id ?? "");
  }, [keyId, keys]);

  useEffect(() => {
    const wing = wings.find((item) => item.slug === wingSlug);
    if (!wing) {
      setMembers([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const detail = await getWing(await getAccessToken(), wing.id);
        if (!cancelled) setMembers(detail.members.filter((member) => member.published));
      } catch {
        if (!cancelled) setMembers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getAccessToken, wingSlug, wings]);

  const result = useMemo(
    () =>
      buildCurl(
        apiUrl(),
        endpoint,
        values,
        key ? `the key ${key.keyPrefix} (${key.description})` : undefined,
      ),
    [endpoint, key, values],
  );

  function set(name: string, value: string) {
    setValues((current) => ({ ...current, [name]: value }));
    setCopied(false);
  }

  function field(param: BuilderParam) {
    const id = `builder-${param.name}`;
    const value = values[param.name] ?? "";
    const label = (
      <Label htmlFor={id} hint={param.required ? "Required" : "Optional"}>
        {param.label}
      </Label>
    );
    if (param.kind === "wing") {
      return (
        <div key={param.name}>
          {label}
          <Select id={id} value={value} onChange={(event) => set(param.name, event.target.value)}>
            <option value="">Choose a wing</option>
            {wings.map((wing) => (
              <option key={wing.id} value={wing.slug}>
                {wing.name}
              </option>
            ))}
          </Select>
        </div>
      );
    }
    if (param.kind === "team" || param.kind === "workflow" || param.kind === "tool") {
      const options = members.filter((member) => member.targetType === param.kind);
      return (
        <div key={param.name}>
          {label}
          <Select id={id} value={value} onChange={(event) => set(param.name, event.target.value)}>
            <option value="">{options.length ? `Choose a ${param.label.toLowerCase()}` : "Choose a wing first"}</option>
            {options.map((member) => (
              <option key={member.configId} value={member.slug}>
                {member.name}
              </option>
            ))}
          </Select>
        </div>
      );
    }
    if (param.kind === "boolean") {
      return (
        <label key={param.name} htmlFor={id} className="flex items-center gap-2 self-end text-sm">
          <input
            id={id}
            type="checkbox"
            className="size-3.5 accent-teal"
            checked={value === "true"}
            onChange={(event) => set(param.name, event.target.checked ? "true" : "")}
          />
          {param.label}
          {param.hint ? <span className="text-xs text-slate-muted">{param.hint}</span> : null}
        </label>
      );
    }
    return (
      <div key={param.name} className={param.kind === "json" || param.name === "message" ? "sm:col-span-2" : ""}>
        {label}
        {param.kind === "json" || param.name === "message" ? (
          <Textarea id={id} value={value} onChange={(event) => set(param.name, event.target.value)} />
        ) : (
          <Input id={id} value={value} onChange={(event) => set(param.name, event.target.value)} />
        )}
        {param.hint ? <FieldHint>{param.hint}</FieldHint> : null}
      </div>
    );
  }

  return (
    <section className="rounded-xl border border-line bg-raised/40 p-3" aria-labelledby="api-builder-title">
      <h2 id="api-builder-title" className="text-sm font-semibold">
        API Builder
      </h2>
      <p className="mb-3 text-xs text-slate-muted">
        Pick a key and an endpoint to get a curl command. Put the key in ATLAS_API_KEY first; it
        never appears in the command.
      </p>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <div>
          <Label htmlFor="builder-key">Key</Label>
          <Select id="builder-key" value={keyId} onChange={(event) => setKeyId(event.target.value)}>
            {keys.length === 0 ? <option value="">No active keys</option> : null}
            {keys.map((item) => (
              <option key={item.id} value={item.id}>
                {item.description} · {item.keyPrefix}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="builder-endpoint">Endpoint</Label>
          <Select
            id="builder-endpoint"
            value={endpointId}
            onChange={(event) => {
              setEndpointId(event.target.value);
              setCopied(false);
            }}
          >
            {BUILDER_ENDPOINTS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label} · {item.method} {item.path}
              </option>
            ))}
          </Select>
          <FieldHint>{endpoint.description}</FieldHint>
        </div>
        {endpoint.params.map((param) => field(param))}
      </div>
      <div className="mt-3 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="th-label">Command</span>
          <Button
            variant="secondary"
            size="sm"
            icon={<CopyIcon />}
            disabled={result.missing.length > 0 || Boolean(result.error)}
            onClick={() => void navigator.clipboard?.writeText(result.command).then(() => setCopied(true))}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
        <pre
          aria-label="curl command"
          className="overflow-x-auto whitespace-pre rounded-md border border-line bg-ink/90 px-3 py-2 font-mono text-xs text-white"
        >
          {result.command}
        </pre>
        {result.error ? (
          <p role="alert" className="text-xs text-rose">
            {result.error}
          </p>
        ) : result.missing.length ? (
          <p className="text-xs text-slate-muted">Still needed: {result.missing.join(", ")}</p>
        ) : null}
      </div>
    </section>
  );
}
