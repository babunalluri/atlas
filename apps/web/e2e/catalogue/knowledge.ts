import { defineModule } from "./types";

export default defineModule({
  key: "knowledge",
  title: "Knowledge bases",
  done: false,
  cases: [
    { id: "KNOWLEDGE-001", title: "Create, edit and delete a knowledge base" },
    { id: "KNOWLEDGE-002", title: "Upload files (PDF, DOCX, CSV, JSON, MD, TXT, HTML); they are indexed" },
    { id: "KNOWLEDGE-003", title: "Add a single page and crawl the test website (robots.txt, stop, re-crawl updates changed pages)" },
    { id: "KNOWLEDGE-004", title: "Search a knowledge base (keyword without embeddings; embed now later)" },
    { id: "KNOWLEDGE-005", title: "An agent answers from an attached knowledge base" },
    { id: "KNOWLEDGE-006", title: "Reindex and delete a source" },
    { id: "KNOWLEDGE-007", title: "URLs to private addresses or bad schemes are refused" },
    { id: "KNOWLEDGE-008", title: "Store and GitHub ingestion" },
  ],
});
