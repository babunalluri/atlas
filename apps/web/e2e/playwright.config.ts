/**
 * Atlas end-to-end suite. Run from apps/web:
 *
 *   npm run test:e2e            the whole suite, then the coverage guard
 *   npx playwright test -c e2e/playwright.config.ts e2e/specs/<file>   one file, no guard
 *
 * It starts its own API (fresh atlas_e2e database, every outside service a
 * stand-in, network closed) and a production build of the web app, and drives
 * the installed Google Chrome. See e2e/README.md.
 */
import { defineConfig } from "@playwright/test";

import { API_PORT, API_URL, SANDBOX_PORT, SANDBOX_URL, WEB_PORT, WEB_URL } from "./support/env";

const reuse = process.env.E2E_REUSE_SERVERS === "1";

export default defineConfig({
  testDir: "./specs",
  outputDir: "./.run/results",
  globalSetup: "./global-setup.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: Number(process.env.E2E_WORKERS ?? 4),
  retries: 0,
  forbidOnly: true,
  reporter: [["list"], ["./support/guard.ts"]],
  use: {
    baseURL: WEB_URL,
    channel: "chrome",
    // Chrome can't reach anything but this machine: every other name fails to
    // resolve, whatever asks for it (a page, a redirect, Chrome itself).
    launchOptions: {
      // A managed Mac may force-install a Chrome extension; Chrome started with
      // --disable-extensions is then killed at once, so leave that flag out.
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1", "--no-proxy-server"],
    },
    headless: process.env.E2E_HEADED !== "1",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    // Checks the harness first; it also resets the stand-ins, so nothing else runs beside it.
    { name: "harness", testMatch: /harness\/.*\.spec\.ts/ },
    { name: "suite", testIgnore: /harness\/.*\.spec\.ts/, dependencies: ["harness"] },
  ],
  webServer: [
    {
      // Python tools: the real sandbox manager and runner, with no Docker (see the script).
      command: "bash e2e/scripts/sandbox.sh",
      cwd: "..",
      url: `${SANDBOX_URL}/health`,
      timeout: 60_000,
      reuseExistingServer: reuse,
      stdout: "ignore",
      stderr: "pipe",
      env: { E2E_SANDBOX_PORT: String(SANDBOX_PORT), E2E_API_PORT: String(API_PORT) },
    },
    {
      command: "bash e2e/scripts/backend.sh",
      cwd: "..",
      url: `${API_URL}/health`,
      timeout: 240_000,
      reuseExistingServer: reuse,
      stdout: "ignore",
      stderr: "pipe",
      env: { E2E_API_PORT: String(API_PORT), E2E_WEB_PORT: String(WEB_PORT), E2E_SANDBOX_PORT: String(SANDBOX_PORT) },
    },
    {
      command: `npx vite build --outDir e2e/.run/dist --emptyOutDir && npx vite preview --outDir e2e/.run/dist --port ${WEB_PORT} --strictPort`,
      cwd: "..",
      url: WEB_URL,
      timeout: 240_000,
      reuseExistingServer: reuse,
      stdout: "ignore",
      stderr: "pipe",
      env: { VITE_API_URL: API_URL, VITE_APP_URL: WEB_URL },
    },
  ],
});
