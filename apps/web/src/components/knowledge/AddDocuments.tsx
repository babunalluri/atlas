import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { FieldHint, Input, Label } from "@/components/ui/Field";
import { ExternalLinkIcon, UploadIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  DEFAULT_CRAWL_PAGES,
  MAX_CRAWL_PAGES,
  MAX_FILES,
  clampPages,
  ingestGithub,
  ingestStore,
  ingestUrl,
  plural,
  startCrawl,
  uploadDocuments,
  urlProblem,
  type Crawl,
  type Source,
} from "@/lib/api/knowledge";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatBytes } from "@/lib/utils";

type Mode = "files" | "page" | "site" | "store" | "github";

const MODES: Array<[Mode, string]> = [
  ["files", "Upload files"],
  ["page", "Web page"],
  ["site", "Whole website"],
  ["store", "Document store"],
  ["github", "GitHub file"],
];

export interface AddOutcome {
  added: Source[];
  message: string;
  tone: "success" | "warning";
}

export function AddDocuments({
  baseId,
  accept,
  maxUploadBytes,
  crawlRunning,
  onAdded,
  onCrawlStarted,
}: {
  baseId: string;
  accept: string;
  maxUploadBytes: number;
  crawlRunning: boolean;
  onAdded: (outcome: AddOutcome) => void;
  onCrawlStarted: (crawl: Crawl) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [inputKey, setInputKey] = useState(0);
  const [mode, setMode] = useState<Mode>("files");
  const [files, setFiles] = useState<File[]>([]);
  const [pageUrl, setPageUrl] = useState("");
  const [siteUrl, setSiteUrl] = useState("");
  const [pages, setPages] = useState(DEFAULT_CRAWL_PAGES);
  const [storeUri, setStoreUri] = useState("");
  const [repo, setRepo] = useState("");
  const [path, setPath] = useState("");
  const [ref, setRef] = useState("main");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<Array<{ filename: string; error: string }>>([]);

  const tooBig = files.filter((file) => maxUploadBytes > 0 && file.size > maxUploadBytes);

  async function run(work: (token: string) => Promise<void>) {
    setBusy(true);
    setError(null);
    setFailures([]);
    try {
      await work(await getAccessToken());
    } catch (reason) {
      setError(formatApiError(reason, "That didn't work"));
    } finally {
      setBusy(false);
    }
  }

  const upload = () =>
    run(async (token) => {
      if (files.length > MAX_FILES) {
        setError(`Choose at most ${MAX_FILES} files at a time`);
        return;
      }
      const result = await uploadDocuments(token, baseId, files);
      setFailures(result.failed);
      const parts = [`Added ${plural(result.added.length, "document")}`];
      if (result.duplicates.length) {
        parts.push(`${plural(result.duplicates.length, "file")} already here`);
      }
      if (result.failed.length) parts.push(`${result.failed.length} couldn't be read`);
      onAdded({
        added: result.added,
        message: parts.join(" · "),
        tone: result.failed.length ? "warning" : "success",
      });
      setFiles([]);
      setInputKey((value) => value + 1);
    });

  const addPage = () =>
    run(async (token) => {
      const issue = urlProblem(pageUrl);
      if (issue) {
        setError(issue);
        return;
      }
      const source = await ingestUrl(token, baseId, pageUrl);
      onAdded({ added: [source], message: "Added the page", tone: "success" });
      setPageUrl("");
    });

  const crawl = () =>
    run(async (token) => {
      const issue = urlProblem(siteUrl);
      if (issue) {
        setError(issue);
        return;
      }
      onCrawlStarted(await startCrawl(token, baseId, { url: siteUrl, max_pages: pages }));
      setSiteUrl("");
    });

  const addFromStore = () =>
    run(async (token) => {
      const source = await ingestStore(token, baseId, storeUri);
      onAdded({ added: [source], message: "Added the stored document", tone: "success" });
      setStoreUri("");
    });

  const addFromGithub = () =>
    run(async (token) => {
      const source = await ingestGithub(token, baseId, { repo, path, ref });
      onAdded({ added: [source], message: "Added the GitHub file", tone: "success" });
      setPath("");
    });

  return (
    <section className="rounded-xl border border-line bg-raised/40 p-3">
      <h2 className="mb-2 text-sm font-semibold">Add documents</h2>
      <div role="tablist" aria-label="How to add" className="mb-3 flex flex-wrap gap-1">
        {MODES.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={mode === value}
            onClick={() => {
              setMode(value);
              setError(null);
              setFailures([]);
            }}
            className={cn(
              "rounded-md border px-2.5 py-1.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/20",
              mode === value
                ? "border-line-strong bg-mist text-ink"
                : "border-transparent bg-raised text-slate-muted hover:bg-mist",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {mode === "files" ? (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <div>
            <Label
              htmlFor="kb-add-files"
              hint={`Up to ${MAX_FILES} files${maxUploadBytes ? `, ${formatBytes(maxUploadBytes)} each` : ""}`}
            >
              Files
            </Label>
            <Input
              id="kb-add-files"
              key={inputKey}
              type="file"
              multiple
              accept={accept}
              onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
            />
          </div>
          <Button
            variant="accent"
            icon={<UploadIcon />}
            disabled={busy || files.length === 0 || tooBig.length > 0}
            onClick={() => void upload()}
          >
            {busy ? "Uploading…" : files.length > 1 ? `Upload ${files.length}` : "Upload"}
          </Button>
          <p className="text-xs text-slate-muted sm:col-span-2">
            PDF, Word (.docx, .doc), OpenDocument, RTF, CSV, JSON, Markdown, text and HTML. Scanned
            PDFs without a text layer can't be read.
          </p>
          {tooBig.length ? (
            <p className="text-xs text-rose sm:col-span-2">
              Too large: {tooBig.map((file) => file.name).join(", ")}
            </p>
          ) : null}
        </div>
      ) : null}

      {mode === "page" ? (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <div>
            <Label htmlFor="kb-add-page">Page address</Label>
            <Input
              id="kb-add-page"
              value={pageUrl}
              inputMode="url"
              onChange={(event) => setPageUrl(event.target.value)}
              placeholder="https://example.com/help/returns"
            />
          </div>
          <Button
            variant="accent"
            icon={<ExternalLinkIcon />}
            disabled={busy || !pageUrl.trim()}
            onClick={() => void addPage()}
          >
            {busy ? "Fetching…" : "Add page"}
          </Button>
          <FieldHint>One page, or a linked PDF or document. Only public addresses.</FieldHint>
        </div>
      ) : null}

      {mode === "site" ? (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_auto] sm:items-end">
          <div>
            <Label htmlFor="kb-add-site">Start page</Label>
            <Input
              id="kb-add-site"
              value={siteUrl}
              inputMode="url"
              onChange={(event) => setSiteUrl(event.target.value)}
              placeholder="https://example.com/help"
            />
          </div>
          <div>
            <Label htmlFor="kb-add-pages" hint={`max ${MAX_CRAWL_PAGES}`}>
              Pages
            </Label>
            <Input
              id="kb-add-pages"
              type="number"
              min={1}
              max={MAX_CRAWL_PAGES}
              value={pages}
              onChange={(event) => setPages(Number(event.target.value))}
              onBlur={() => setPages(clampPages(pages))}
            />
          </div>
          <Button
            variant="accent"
            icon={<ExternalLinkIcon />}
            disabled={busy || crawlRunning || !siteUrl.trim()}
            onClick={() => void crawl()}
          >
            {busy ? "Starting…" : "Start crawl"}
          </Button>
          <p className="text-xs text-slate-muted sm:col-span-3">
            {crawlRunning
              ? "A crawl is already running for this knowledge base."
              : "Runs in the background, follows links on the same site and honours robots.txt. Crawling again updates pages that changed."}
          </p>
        </div>
      ) : null}

      {mode === "store" ? (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <div>
            <Label htmlFor="kb-add-store">Stored document address</Label>
            <Input
              id="kb-add-store"
              value={storeUri}
              onChange={(event) => setStoreUri(event.target.value)}
              placeholder="s3://bucket/workspace/handbook.pdf"
            />
          </div>
          <Button
            variant="accent"
            icon={<ExternalLinkIcon />}
            disabled={busy || !storeUri.trim()}
            onClick={() => void addFromStore()}
          >
            {busy ? "Adding…" : "Add"}
          </Button>
          <FieldHint>A file already in this workspace's document store.</FieldHint>
        </div>
      ) : null}

      {mode === "github" ? (
        <div className="space-y-2">
          <div className="grid gap-2 md:grid-cols-[1fr_1fr_8rem]">
            <div>
              <Label htmlFor="kb-gh-repo">Repository</Label>
              <Input
                id="kb-gh-repo"
                value={repo}
                onChange={(event) => setRepo(event.target.value)}
                placeholder="owner/name"
              />
            </div>
            <div>
              <Label htmlFor="kb-gh-path">File path</Label>
              <Input
                id="kb-gh-path"
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="docs/README.md"
              />
            </div>
            <div>
              <Label htmlFor="kb-gh-ref">Branch or tag</Label>
              <Input id="kb-gh-ref" value={ref} onChange={(event) => setRef(event.target.value)} />
            </div>
          </div>
          <Button
            variant="accent"
            icon={<ExternalLinkIcon />}
            disabled={busy || !repo.trim() || !path.trim()}
            onClick={() => void addFromGithub()}
          >
            {busy ? "Adding…" : "Add file"}
          </Button>
        </div>
      ) : null}

      {error ? <p className="mt-2 text-sm text-rose">{error}</p> : null}
      {failures.length ? (
        <ul className="mt-2 space-y-0.5 rounded-md border border-rose/30 bg-rose/5 px-3 py-2 text-xs">
          {failures.map((item) => (
            <li key={item.filename}>
              <span className="font-medium">{item.filename}</span>
              <span className="text-slate-muted"> — {item.error}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
