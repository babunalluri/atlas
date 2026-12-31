import { Link, useRouter } from "@/i18n/navigation";
import { useState } from "react";

import { BackLink } from "@/components/ui/BackLink";
import { Button } from "@/components/ui/Button";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/Field";
import { formatApiError } from "@/lib/agentos/client";
import {
  DEFAULT_ACCEPT,
  DEFAULT_CRAWL_PAGES,
  MAX_CRAWL_PAGES,
  MAX_DESCRIPTION,
  MAX_FILES,
  baseProblem,
  clampPages,
  createKnowledgeBase,
  startCrawl,
  uploadDocuments,
  urlProblem,
} from "@/lib/api/knowledge";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn } from "@/lib/utils";

type Content = "files" | "website" | "later";

const CHOICES: Array<{ value: Content; title: string; hint: string }> = [
  { value: "files", title: "Upload files", hint: "PDF, Word, text, Markdown, CSV, JSON, HTML" },
  { value: "website", title: "Scrape a website", hint: "Follows links on the same site" },
  { value: "later", title: "Add content later", hint: "Create it empty for now" },
];

export function KnowledgeCreate() {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState<Content>("files");
  const [files, setFiles] = useState<File[]>([]);
  const [url, setUrl] = useState("");
  const [pages, setPages] = useState(DEFAULT_CRAWL_PAGES);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);

  function problem(): string | null {
    const base = baseProblem({ name, description });
    if (base) return base;
    if (content === "files") {
      if (files.length === 0) return "Choose at least one file, or pick “Add content later”";
      if (files.length > MAX_FILES) return `Choose at most ${MAX_FILES} files at a time`;
    }
    if (content === "website") return urlProblem(url);
    return null;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const issue = problem();
    if (issue) {
      setError(issue);
      return;
    }
    setBusy(true);
    setError(null);
    const token = await getAccessToken();
    let id = createdId;
    try {
      if (!id) {
        id = (await createKnowledgeBase(token, { name, description })).id;
        setCreatedId(id);
      }
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't create the knowledge base"));
      setBusy(false);
      return;
    }
    try {
      if (content === "files") {
        const result = await uploadDocuments(token, id, files);
        if (result.failed.length) {
          setError(
            `Created with ${result.added.length + result.duplicates.length} of ${files.length} files. Couldn't read: ${result.failed
              .map((item) => `${item.filename} (${item.error})`)
              .join("; ")}`,
          );
          setContent("later");
          setBusy(false);
          return;
        }
      } else if (content === "website") {
        await startCrawl(token, id, { url, max_pages: pages });
      }
      router.push(`/admin/knowledge/${id}`);
    } catch (reason) {
      setError(
        `The knowledge base was created, but ${
          content === "files" ? "the upload" : "the crawl"
        } didn't start: ${formatApiError(reason, "request failed")}`,
      );
      setBusy(false);
    }
  }

  const action =
    content === "files" ? "Create & upload" : content === "website" ? "Create & scrape" : "Create";

  return (
    <form className="mx-auto max-w-3xl space-y-4" onSubmit={(event) => void submit(event)}>
      <header>
        <p className="text-xs text-slate-muted">
          <Link href="/admin/knowledge" className="hover:text-ink">
            Knowledge Bases
          </Link>
          <span className="mx-1.5">/</span>New
        </p>
        <div className="flex items-center gap-1.5">
          <BackLink href="/admin/knowledge" label="Back to knowledge bases" />
          <h1 className="font-display text-2xl font-semibold tracking-tight">
            New knowledge base
          </h1>
        </div>
      </header>

      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <div>
          <Label htmlFor="kb-name" hint="Letters, numbers, - and _">
            Name
          </Label>
          <Input
            id="kb-name"
            value={name}
            disabled={!!createdId}
            onChange={(event) => setName(event.target.value)}
            placeholder="customer_support_docs"
            autoComplete="off"
          />
        </div>
        <div>
          <Label htmlFor="kb-description" hint={`${description.trim().length}/${MAX_DESCRIPTION}`}>
            Description
          </Label>
          <Textarea
            id="kb-description"
            rows={3}
            value={description}
            disabled={!!createdId}
            maxLength={MAX_DESCRIPTION}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Return policy, shipping times and warranty terms for the support team"
          />
          <FieldHint>Say what's inside, so people pick the right base for an agent.</FieldHint>
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <h2 className="text-sm font-semibold">Content</h2>
        <div role="radiogroup" aria-label="Content source" className="grid gap-2 sm:grid-cols-3">
          {CHOICES.map((choice) => (
            <button
              key={choice.value}
              type="button"
              role="radio"
              aria-checked={content === choice.value}
              onClick={() => setContent(choice.value)}
              className={cn(
                "rounded-lg border px-3 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/20",
                content === choice.value
                  ? "border-teal bg-teal/10"
                  : "border-line bg-raised hover:bg-mist",
              )}
            >
              <span className="block text-sm font-medium">{choice.title}</span>
              <span className="block text-xs text-slate-muted">{choice.hint}</span>
            </button>
          ))}
        </div>

        {content === "files" ? (
          <div>
            <Label htmlFor="kb-files" hint={`Up to ${MAX_FILES} files`}>
              Files
            </Label>
            <Input
              id="kb-files"
              type="file"
              multiple
              accept={DEFAULT_ACCEPT}
              onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
            />
            {files.length ? (
              <FieldHint>
                {files.length === 1 ? files[0].name : `${files.length} files chosen`}
              </FieldHint>
            ) : null}
          </div>
        ) : null}

        {content === "website" ? (
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
            <div>
              <Label htmlFor="kb-url">Start page</Label>
              <Input
                id="kb-url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://example.com/help"
                inputMode="url"
              />
            </div>
            <div>
              <Label htmlFor="kb-pages" hint={`max ${MAX_CRAWL_PAGES}`}>
                Pages
              </Label>
              <Input
                id="kb-pages"
                type="number"
                min={1}
                max={MAX_CRAWL_PAGES}
                value={pages}
                onChange={(event) => setPages(Number(event.target.value))}
                onBlur={() => setPages(clampPages(pages))}
              />
            </div>
            <p className="text-xs text-slate-muted sm:col-span-2">
              Atlas reads the site in the background, honouring robots.txt and staying on the same
              site. Only public addresses can be crawled.
            </p>
          </div>
        ) : null}
      </section>

      {error ? (
        <div className="rounded-md border border-rose/30 bg-rose/10 px-3 py-2 text-sm text-rose">
          <p>{error}</p>
          {createdId ? (
            <Link href={`/admin/knowledge/${createdId}`} className="mt-1 inline-block underline">
              Open the knowledge base
            </Link>
          ) : null}
        </div>
      ) : null}

      <div className="flex justify-end gap-2">
        <Link href="/admin/knowledge" className="px-3 py-2 text-sm text-slate-muted hover:text-ink">
          Cancel
        </Link>
        <Button type="submit" variant="accent" disabled={busy}>
          {busy ? "Working…" : createdId ? (content === "later" ? "Open" : "Try again") : action}
        </Button>
      </div>
    </form>
  );
}
