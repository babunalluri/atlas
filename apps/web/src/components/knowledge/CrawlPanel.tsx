import { useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { StopIcon } from "@/components/ui/icons";
import { crawlProgress, crawlTone, isCrawlActive, type Crawl } from "@/lib/api/knowledge";
import { formatRelative } from "@/lib/utils";

const STATUS_LABEL: Record<Crawl["status"], string> = {
  queued: "Starting",
  running: "Crawling",
  stopping: "Stopping",
  completed: "Finished",
  stopped: "Stopped",
  failed: "Failed",
  interrupted: "Interrupted",
};

export function CrawlPanel({
  crawl,
  onStop,
  onDismiss,
}: {
  crawl: Crawl;
  onStop: () => Promise<void>;
  onDismiss: () => void;
}) {
  const [stopping, setStopping] = useState(false);
  const [showFailures, setShowFailures] = useState(false);
  const active = isCrawlActive(crawl);
  const progress = crawlProgress(crawl);
  const host = (() => {
    try {
      return new URL(crawl.start_url).host;
    } catch {
      return crawl.start_url;
    }
  })();

  return (
    <section
      className="rounded-xl border border-line bg-raised/40 p-3"
      aria-live="polite"
      aria-label="Website crawl"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-sm font-semibold">Website crawl</h2>
          <Badge dot live={active} tone={crawlTone(crawl.status)}>
            {STATUS_LABEL[crawl.status]}
          </Badge>
          <span className="truncate text-xs text-slate-muted">{host}</span>
        </div>
        {active ? (
          <Button
            size="sm"
            variant="secondary"
            icon={<StopIcon />}
            disabled={stopping || crawl.status === "stopping"}
            onClick={() => {
              setStopping(true);
              void onStop().finally(() => setStopping(false));
            }}
          >
            {crawl.status === "stopping" ? "Stopping…" : "Stop"}
          </Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            Hide
          </Button>
        )}
      </div>

      {active ? (
        <div
          className="mt-2 h-1.5 overflow-hidden rounded-full bg-mist"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
          aria-label="Pages read against the limit"
        >
          <div className="h-full rounded-full bg-teal transition-all" style={{ width: `${progress}%` }} />
        </div>
      ) : null}

      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-5">
        <Stat label="Read" value={`${crawl.pages_fetched} / ${crawl.max_pages}`} />
        <Stat label="New or updated" value={crawl.pages_indexed} />
        <Stat label="Unchanged" value={crawl.pages_unchanged} />
        <Stat label="Failed" value={crawl.pages_failed} />
        <Stat label="Blocked by robots.txt" value={crawl.pages_skipped} />
      </dl>

      {active && crawl.last_url ? (
        <p className="mt-2 truncate text-xs text-slate-muted">
          Now reading <span className="mono-cell">{crawl.last_url}</span>
        </p>
      ) : null}
      {!active && crawl.finished_at ? (
        <p className="mt-2 text-xs text-slate-muted">Ended {formatRelative(crawl.finished_at)}</p>
      ) : null}
      {crawl.status === "interrupted" ? (
        <p className="mt-1 text-xs text-amber">
          The crawl stopped reporting (the server may have restarted). Pages read so far are kept;
          start the crawl again to continue.
        </p>
      ) : null}
      {crawl.error ? <p className="mt-1 text-xs text-rose">{crawl.error}</p> : null}

      {crawl.failures.length ? (
        <div className="mt-2">
          <button
            type="button"
            className="text-xs text-slate-muted underline hover:text-ink"
            onClick={() => setShowFailures((value) => !value)}
            aria-expanded={showFailures}
          >
            {showFailures ? "Hide" : "Show"} pages that failed ({crawl.failures.length})
          </button>
          {showFailures ? (
            <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto text-xs">
              {crawl.failures.map((item) => (
                <li key={item.url} className="truncate">
                  <span className="mono-cell">{item.url}</span>
                  <span className="text-slate-muted"> — {item.error}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div>
      <dt className="text-slate-muted">{label}</dt>
      <dd className="mono-cell text-sm">{value}</dd>
    </div>
  );
}
