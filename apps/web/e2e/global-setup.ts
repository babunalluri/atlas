/**
 * Before the suite: forget the last run's page visits and save the API's route
 * list for the coverage guard. The API itself was started fresh by the config's
 * webServer (scripts/backend.sh), so its database and coverage file are new.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { API_URL } from "./support/env";

export default async function globalSetup(): Promise<void> {
  const runDir = path.resolve(__dirname, ".run");
  rmSync(path.join(runDir, "pages"), { recursive: true, force: true });
  mkdirSync(path.join(runDir, "pages"), { recursive: true });
  const response = await fetch(`${API_URL}/e2e/routes`);
  if (!response.ok) {
    throw new Error(`The API at ${API_URL} is not in E2E mode (GET /e2e/routes answered ${response.status})`);
  }
  writeFileSync(path.join(runDir, "api-routes.json"), JSON.stringify(await response.json(), null, 2));
  await fetch(`${API_URL}/e2e/reset`, { method: "POST" });
}
