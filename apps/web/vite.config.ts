import path from "node:path";

import react from "@vitejs/plugin-react";
import { build as esbuild } from "esbuild";
import { defineConfig, type Plugin } from "vite";

import { DASHBOARD_REACT_PATH } from "./src/lib/wings/dashboard-react";

/**
 * React for wing dashboards, served by Atlas itself at DASHBOARD_REACT_PATH: the
 * app's own React, as one plain script that sets the `React` and `ReactDOM` globals
 * (React 19 has no such file of its own). Dashboards then need no outside CDN.
 */
function dashboardReact(): Plugin {
  let script: Promise<string> | null = null;
  const bundle = () =>
    (script ??= esbuild({
      stdin: {
        contents: [
          'import * as React from "react";',
          'import * as ReactDOM from "react-dom";',
          'import * as ReactDOMClient from "react-dom/client";',
          "window.React = React;",
          "window.ReactDOM = Object.assign({}, ReactDOM, ReactDOMClient);",
        ].join("\n"),
        resolveDir: __dirname,
        loader: "js",
      },
      bundle: true,
      format: "iife",
      minify: true,
      write: false,
      define: { "process.env.NODE_ENV": '"production"' },
      legalComments: "inline",
    }).then((result) => result.outputFiles[0].text));
  return {
    name: "atlas-dashboard-react",
    configureServer(server) {
      server.middlewares.use(DASHBOARD_REACT_PATH, (_request, response, next) => {
        bundle().then((text) => {
          response.setHeader("content-type", "text/javascript; charset=utf-8");
          response.end(text);
        }, next);
      });
    },
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: DASHBOARD_REACT_PATH.slice(1), source: await bundle() });
    },
  };
}

export default defineConfig({
  plugins: [react(), dashboardReact()],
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
