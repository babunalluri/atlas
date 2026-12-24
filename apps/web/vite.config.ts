import path from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: { port: 3000, host: true },
  preview: { port: 3000, host: true },
  // No source maps in the bundle served to browsers: they would publish the source.
  build: { sourcemap: false },
});
