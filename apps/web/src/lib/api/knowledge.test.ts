import { describe, expect, it } from "vitest";

import {
  baseProblem,
  baseStatus,
  clampPages,
  crawlProgress,
  crawlTone,
  isCrawlActive,
  matchedBy,
  plural,
  safeHttpUrl,
  sourceName,
  sourceStatus,
  urlProblem,
  type Source,
} from "@/lib/api/knowledge";

describe("baseProblem", () => {
  const ok = { name: "company_docs", description: "Policies and product docs" };

  it("accepts what the server accepts", () => {
    expect(baseProblem(ok)).toBeNull();
    expect(baseProblem({ ...ok, name: "Help-Centre_2" })).toBeNull();
  });

  it("explains what the server would refuse", () => {
    expect(baseProblem({ ...ok, name: "" })).toMatch(/name/);
    expect(baseProblem({ ...ok, name: "has spaces" })).toMatch(/no spaces/);
    expect(baseProblem({ ...ok, name: "ab" })).toMatch(/3–100/);
    expect(baseProblem({ ...ok, description: "short" })).toMatch(/at least 10/);
    expect(baseProblem({ ...ok, description: "x".repeat(501) })).toMatch(/longer than 500/);
  });
});

describe("urlProblem", () => {
  it("wants http or https", () => {
    expect(urlProblem("https://acme.test/docs")).toBeNull();
    expect(urlProblem("")).toMatch(/Enter/);
    expect(urlProblem("acme.test")).toMatch(/valid/);
    expect(urlProblem("ftp://acme.test/")).toMatch(/http/);
  });
});

describe("crawls", () => {
  it("clamps the page limit", () => {
    expect(clampPages(0)).toBe(1);
    expect(clampPages(9000)).toBe(500);
    expect(clampPages(Number.NaN)).toBe(50);
    expect(clampPages(12.6)).toBe(13);
  });

  it("knows when a crawl is still going and how far", () => {
    expect(isCrawlActive({ status: "running" })).toBe(true);
    expect(isCrawlActive({ status: "stopping" })).toBe(true);
    expect(isCrawlActive({ status: "interrupted" })).toBe(false);
    expect(isCrawlActive(null)).toBe(false);
    expect(crawlProgress({ status: "running", pages_fetched: 10, max_pages: 40 })).toBe(25);
    expect(crawlProgress({ status: "running", pages_fetched: 40, max_pages: 40 })).toBe(99);
    expect(crawlProgress({ status: "completed", pages_fetched: 3, max_pages: 40 })).toBe(100);
    expect(crawlTone("failed")).toBe("danger");
    expect(crawlTone("interrupted")).toBe("warning");
  });
});

describe("baseStatus", () => {
  const empty = { documents: 0, ready: 0, failed: 0, processing: 0, crawling: false };

  it("sums up a base in one word", () => {
    expect(baseStatus(empty).label).toBe("Empty");
    expect(baseStatus({ ...empty, crawling: true }).label).toBe("Crawling");
    expect(baseStatus({ ...empty, documents: 3, ready: 3 }).label).toBe("Ready");
    expect(baseStatus({ ...empty, documents: 3, ready: 2, failed: 1 }).label).toBe("Some failed");
    expect(baseStatus({ ...empty, documents: 1, failed: 1 }).tone).toBe("danger");
  });
});

describe("sources and hits", () => {
  const source = (over: Partial<Source>): Source => ({
    id: "s1",
    knowledge_base_id: "kb",
    kind: "upload",
    uri: "file.pdf",
    status: "ready",
    metadata: {},
    created_at: "",
    updated_at: "",
    ...over,
  });

  it("names a source by what a person recognises", () => {
    expect(sourceName(source({ metadata: { filename: "refunds.pdf", title: "Refunds" } }))).toBe(
      "refunds.pdf",
    );
    expect(
      sourceName(source({ kind: "web", metadata: { title: "About", source_url: "https://a.test/about" } })),
    ).toBe("About");
    expect(sourceName(source({ kind: "web", metadata: { source_url: "https://a.test/" } }))).toBe(
      "https://a.test/",
    );
    expect(sourceStatus(source({ status: "indexing" }))).toBe("processing");
  });

  it("reads how a hit matched", () => {
    const hit = { id: "1", content: "", score: 1, source_id: "s", metadata: {} };
    expect(matchedBy({ ...hit, metadata: { matched_by: "meaning" } })).toBe("meaning");
    expect(matchedBy(hit)).toBe("keywords");
    expect(plural(1, "document")).toBe("1 document");
    expect(plural(2, "document")).toBe("2 documents");
    expect(safeHttpUrl("https://a.test/x")).toBe("https://a.test/x");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl(42)).toBeNull();
  });
});
