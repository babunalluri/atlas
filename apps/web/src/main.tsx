import { createRoot } from "react-dom/client";

import { App } from "@/App";
import { isNotFound, isRedirect } from "@/lib/router/signals";

import "./globals.css";

createRoot(document.getElementById("root")!, {
  // notFound()/redirect() are control flow, not failures: keep them out of the console.
  onCaughtError(error, info) {
    if (isRedirect(error) || isNotFound(error)) return;
    console.error(error, info.componentStack);
  },
}).render(<App />);
