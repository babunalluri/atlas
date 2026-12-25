/** Every module's use cases: the harness and page access first, then the roadmap's order. */
import access from "./access";
import harness from "./harness";
import auth from "./auth";
import onboarding from "./onboarding";
import wings from "./wings";
import teams from "./teams";
import flows from "./flows";
import agents from "./agents";
import tools from "./tools";
import llms from "./llms";
import activities from "./activities";
import support from "./support";
import schedules from "./schedules";
import notifications from "./notifications";
import alerts from "./alerts";
import integrations from "./integrations";
import training from "./training";
import knowledge from "./knowledge";
import impressions from "./impressions";
import storages from "./storages";
import memory from "./memory";
import users from "./users";
import apikeys from "./apikeys";
import secrets from "./secrets";
import organizations from "./organizations";
import platformsecrets from "./platformsecrets";
import agentmail from "./agentmail";
import supportmode from "./supportmode";
import channels from "./channels";
import workspace from "./workspace";
import publicAccess from "./public";
import billing from "./billing";
import labs from "./labs";
import isolation from "./isolation";
import type { CatalogueModule } from "./types";

export const CATALOGUE: CatalogueModule[] = [
  harness,
  access,
  auth,
  onboarding,
  wings,
  teams,
  flows,
  agents,
  tools,
  llms,
  activities,
  support,
  schedules,
  notifications,
  alerts,
  integrations,
  training,
  knowledge,
  impressions,
  storages,
  memory,
  users,
  apikeys,
  secrets,
  organizations,
  platformsecrets,
  agentmail,
  supportmode,
  channels,
  workspace,
  publicAccess,
  billing,
  labs,
  isolation,
];
