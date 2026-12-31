import { defineModule } from "./types";

export default defineModule({
  key: "knowledge",
  title: "Knowledge bases",
  done: true,
  cases: [
    { id: "KNOWLEDGE-001", title: "Create, find, rename and delete knowledge bases; names, descriptions, roles and other workspaces' bases are checked" },
    { id: "KNOWLEDGE-002", title: "Upload files of every kind Atlas reads (PDF, DOCX, DOC, ODT, RTF, CSV, JSON, MD, TXT, HTML); unreadable, duplicate, too large, too many and too long are refused by name" },
    { id: "KNOWLEDGE-003", title: "Add a page or linked document and crawl a site (robots.txt, page limit, re-crawl updates changed pages); create from a website, stop, one crawl per base and two per workspace, interrupted crawls" },
    { id: "KNOWLEDGE-004", title: "Test retrieval on the page and through the API; keyword search without an embedding key, then Embed now" },
    { id: "KNOWLEDGE-005", title: "Agents and teams answer with passages from attached bases; attach, detach, the ten-base limit, used by, deleting an attached base" },
    { id: "KNOWLEDGE-006", title: "Reindex and remove documents; a missing stored file is reported; filter and page through many documents" },
    { id: "KNOWLEDGE-007", title: "Addresses that aren't public web pages are refused, before and after redirects, for single pages and crawls" },
    { id: "KNOWLEDGE-008", title: "Add a file from the workspace's document store or from GitHub (refs, private repositories, errors)" },
  ],
});
