import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { Label, Textarea } from "@/components/ui/Field";
import { PlayIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import { parseParams, plural, runQuery, type QueryResult } from "@/lib/api/storages";
import { useAgentOsToken } from "@/lib/auth/token";

const EXAMPLES = [
  "SELECT * FROM leads WHERE score > $min ORDER BY score DESC LIMIT 20",
  "SELECT count() FROM leads WHERE status = 'open'",
  "CREATE leads SET name = 'Asha', score = 82, created = time::now()",
  "UPDATE leads:lead_1 SET status = 'won'",
  "DEFINE TABLE leads SCHEMAFULL; DEFINE FIELD name ON leads TYPE string",
  "INFO FOR DB",
];

/** Run queries in the Storages language and show each statement's result. */
export function QueryPanel({
  storageId,
  initialQuery = "",
  onChanged,
}: {
  storageId: string;
  initialQuery?: string;
  onChanged?: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [query, setQuery] = useState(initialQuery);
  const [params, setParams] = useState("");
  const [results, setResults] = useState<QueryResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    const parsed = parseParams(params);
    if ("problem" in parsed) {
      setError(parsed.problem);
      return;
    }
    if (!query.trim()) {
      setError("Write a query to run");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await runQuery(await getAccessToken(), storageId, query, parsed.value);
      setResults(response.results);
      if (response.results.some((item) => item.kind !== "select" && item.kind !== "info")) onChanged?.();
    } catch (reason) {
      setResults(null);
      setError(formatApiError(reason, "The query didn't run"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div>
          <Label htmlFor="st-query" hint="Ctrl or ⌘ + Enter runs it">
            Query
          </Label>
          <Textarea
            id="st-query"
            rows={7}
            spellCheck={false}
            className="font-mono text-xs"
            value={query}
            placeholder="SELECT * FROM leads WHERE score > 50 LIMIT 20"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void run();
              }
            }}
          />
        </div>
        <div>
          <Label htmlFor="st-params" hint="JSON, for $name in the query">
            Parameters
          </Label>
          <Textarea
            id="st-params"
            rows={7}
            spellCheck={false}
            className="font-mono text-xs"
            value={params}
            placeholder='{"min": 50}'
            onChange={(event) => setParams(event.target.value)}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="accent" icon={<PlayIcon />} disabled={busy} onClick={() => void run()}>
          {busy ? "Running…" : "Run query"}
        </Button>
        <details className="text-xs text-slate-muted">
          <summary className="cursor-pointer select-none">Examples</summary>
          <ul className="mt-1 space-y-0.5">
            {EXAMPLES.map((example) => (
              <li key={example}>
                <button
                  type="button"
                  className="font-mono hover:text-ink"
                  onClick={() => setQuery(example)}
                >
                  {example}
                </button>
              </li>
            ))}
          </ul>
        </details>
      </div>
      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose" role="alert">
          {error}
        </p>
      ) : null}
      {results ? (
        <ol className="space-y-2" aria-label="Query results">
          {results.map((item) => (
            <li key={item.statement} className="rounded-lg border border-line bg-raised/40">
              <p className="flex flex-wrap gap-x-2 border-b border-line px-3 py-1.5 text-xs text-slate-muted">
                <span className="font-medium uppercase text-ink">{item.kind}</span>
                <span>{plural(item.count, "row")}</span>
                <span>{item.time_ms} ms</span>
                {item.truncated ? <span className="text-amber">First rows only: add LIMIT and START</span> : null}
              </p>
              <pre className="max-h-96 overflow-auto px-3 py-2 font-mono text-xs">
                {JSON.stringify(item.result, null, 2)}
              </pre>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
