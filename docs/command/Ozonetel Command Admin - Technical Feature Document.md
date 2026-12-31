# Ozonetel Command Admin – Technical Feature Document

First version Dec 21, 2026 · Updated Dec 23, 2026 · @Babu

**Contents**

- [Overview](#overview)
  - [How to use this document](#how-to-use-this-document)
- [Navigation map](#navigation-map)
- [Global UI features](#global-ui-features)
- [AI Workspace modules](#ai-workspace-modules)
  - [Dashboard (/admin)](#dashboard-admin)
  - [Personas (/admin/personas)](#personas-adminpersonas)
  - [Tasks (/admin/tasks)](#tasks-admintasks)
  - [Agents (/admin/agents)](#agents-adminagents)
  - [Tools (/admin/tools)](#tools-admintools)
  - [LLMs (/admin/llms)](#llms-adminllms)
- [Service Settings modules](#service-settings-modules)
  - [Activities (/admin/activities)](#activities-adminactivities)
  - [Support Tickets (/admin/support-tickets)](#support-tickets-adminsupport-tickets)
  - [Schedules (/admin/schedules)](#schedules-adminschedules)
  - [Notifications (/admin/notifications)](#notifications-adminnotifications)
  - [Alerts (/admin/alerts)](#alerts-adminalerts)
  - [Integrations (/admin/integrations)](#integrations-adminintegrations)
  - [Training (/admin/training)](#training-admintraining)
- [Data & Knowledge modules](#data--knowledge-modules)
  - [Knowledge Bases (/admin/knowledge-bases)](#knowledge-bases-adminknowledge-bases)
  - [Impressions (/admin/impressions)](#impressions-adminimpressions)
  - [Storages (/admin/storages)](#storages-adminstorages)
  - [Memory (/admin/memory)](#memory-adminmemory)
- [Access Management and Administration modules](#access-management-and-administration-modules)
  - [User Creation & Access (/admin/users)](#user-creation--access-adminusers)
  - [API Keys (/admin/api-keys)](#api-keys-adminapi-keys)
  - [Secrets & Variables (/admin/secrets-variables)](#secrets--variables-adminsecrets-variables)
  - [Organizations (/admin/organizations)](#organizations-adminorganizations)
  - [Platform Secrets (/admin/platform-secrets)](#platform-secrets-adminplatform-secrets)
  - [AgentMail (/admin/agent-mail)](#agentmail-adminagent-mail)
  - [Support Mode (/admin/god-mode)](#support-mode-admingod-mode)
  - [Slack Apps (/admin/slack-apps)](#slack-apps-adminslack-apps)
- [Onboarding wizard (/admin/onboarding)](#onboarding-wizard-adminonboarding)
- [Review notes and limitations](#review-notes-and-limitations)
  - [Issues noticed in UAT](#issues-noticed-in-uat)
- [Appendix A: Page routes](#appendix-a-page-routes)
- [Appendix B: API endpoints used by the console](#appendix-b-api-endpoints-used-by-the-console)
- [Appendix C: Roles](#appendix-c-roles)
- [Appendix D: Option lists](#appendix-d-option-lists)
  - [Built-in dashboard tabs (50)](#built-in-dashboard-tabs-50)
  - [Custom dashboard tab icons](#custom-dashboard-tab-icons)
- [Appendix E: Validation and confirmation messages](#appendix-e-validation-and-confirmation-messages)
- [Appendix F: Rebuild guide](#appendix-f-rebuild-guide)
  - [Suggested build order](#suggested-build-order)
  - [Main entities and how they relate](#main-entities-and-how-they-relate)

## Overview

The Ozonetel Command Admin console (UAT: `https://uat.command.ozonetel.com/admin`) is the administration layer of an AI “persona” platform. It has 23 modules in 6 sidebar groups, plus pages that are reachable but not in the super-admin sidebar (Tasks, Support Tickets, Memory requests, Memory audit and Onboarding). Admins use it to build AI personas and agents, attach tools and LLMs, run them across chat, email, Slack, WhatsApp, Telegram, API and schedules, and govern usage, users, secrets and organizations.

The platform names itself **Personaas** internally: in tool code, platform variables and the alert copy. Tools are Python toolkits built on the `agno` framework (`BaseToolkit`). LLM access goes through LiteLLM provider names.

| Item                 | Value                                                                                                                 |
|----------------------|-----------------------------------------------------------------------------------------------------------------------|
| Environment reviewed | UAT (`uat.command.ozonetel.com`)                                                                                      |
| Signed-in account    | `ozoneuat` (super admin)                                                                                              |
| Organizations seen   | voc_testing, then preprod (switched by the user during the review)                                                    |
| Review method        | Read-only walk-through: every sidebar page, its tabs, and its create/configure forms opened and closed without saving |
| Admin URL pattern    | `/admin/<module>`, e.g. `/admin/personas`, `/admin/god-mode`                                                          |

### How to use this document

The document is written so the console can be rebuilt from it. The module chapters give each screen’s fields, controls, defaults and help text. The appendices hold the page routes, API endpoints, validation messages and option lists.

- **Seen on screen:** everything not marked otherwise was read from the live UAT pages.

- **(from code):** the label or behaviour was read from the front-end code because the screen has no data in preprod or appears only after a setting is turned on. Check these against a populated org.

- **Required:** “Yes” means the form marks the field as required.

## Navigation map

![Admin sidebar · 6 groups, 23 modules](images/01-admin-sidebar-6-groups-23-modules.png)

Admin sidebar · 6 groups, 23 modules

The sidebar runs top to bottom in this order: Overview, AI Workspace, Service Settings, Data & Knowledge, Access Management, Administration. Each module has its own `/admin/...` URL.

**Pages outside this sidebar.** These routes work but have no sidebar entry for a super admin:

| Page              | Route                    | How it is reached                                                                    |
|-------------------|--------------------------|--------------------------------------------------------------------------------------|
| Tasks             | `/admin/tasks`           | Breadcrumb of a task page, or the direct URL                                         |
| Support Tickets   | `/admin/support-tickets` | Direct URL; the code adds it to a separate “Service Settings” menu for certain roles |
| Memory requests   | `/admin/memory/requests` | Direct URL; the code adds it to the menu for memory approvers                        |
| Memory audit      | `/admin/memory/audit`    | Direct URL                                                                           |
| Onboarding wizard | `/admin/onboarding`      | Direct URL; uses its own layout without the sidebar                                  |

## Global UI features

Every page shares one shell: a collapsible sidebar, a header, and an organization switcher.

- **Header:**

  - Breadcrumb with the module name.

  - **Refresh Data**, which reloads the current view.

  - **Dark/Light mode** toggle.

  - User menu with **Profile** and **Logout**.

- **Organization switcher** at the bottom of the sidebar:

  - Shows the active org, the number of orgs (e.g. “2 orgs”), and a “Switch Organization” list.

  - Every module shows data for the active org.

  - The choice is kept in the browser’s local storage (`auth_current_org`).

- **Common list patterns:**

  - Search box, category or status filters, and sortable columns.

  - Row actions, usually edit and delete, plus configure for common tools.

  - Counters above most lists.

  - A **?** help icon on most list pages.

- **AI-assisted creation** appears throughout:

  - Generate KPIs and Upload Resume for personas.

  - AI Generator and Rephrase with AI for agents.

  - Generate with AI for Python tools.

  - AI-generated avatars.

- **Forms:** most open as modals. Larger builders (Python, MCP and Custom tools; impressions) open as full pages with Cancel and Create buttons.

- **Unsaved-changes guard:** on the task editor, opening Version History with edits pending shows “You have unsaved changes… All unsaved changes will be lost” with **Stay** and **Continue**.

- **Version history** is a shared pattern for tasks, agents, tools and custom dashboards. Versions are listed newest first (v3, v2, v1) with name, author and time. Each row has **Compare** (or **View**) and **Restore**. Restoring keeps the current state as a new version.

- **Infinite lists:** lists end with a line such as “All 4 agents loaded” or “Showing 4 of 4 tools”.

- **UI stack visible in the page:** React single-page app with React Router, Ant Design components, Lucide icons and the Monaco code editor.

![Dashboard with the organization switcher open](images/02-dashboard-with-the-organization-switcher-open.jpg)

Dashboard with the organization switcher open

![User menu (Profile, Logout). Clicking Profile had no visible effect in UAT](images/03-user-menu-profile-logout-clicking-profile-had-no-v.jpg)

User menu (Profile, Logout). Clicking Profile had no visible effect in UAT

## AI Workspace modules

The AI Workspace is where personas, agents, tools and models are built. A persona is the user-facing AI worker. It runs tasks, which use agents, which call tools through an LLM.

### Dashboard (`/admin`)

The Dashboard is the usage and billing overview for the selected organization.

- **Filters:** date range (defaults to the current month), activity type (“All Types”), account (“All accounts”), period preset (“Current month”), and Refresh.

- **KPI tiles:** Thinking Minutes Used, Total Time Saved, Total Activities, Active Users, Minutes Remaining (everything except API calls) and API Minutes Remaining (calls made through the API). Quota can show as “Unlimited”.

- **Persona Activity:** top personas for the period, switchable between Activities and Minutes.

- **Daily Thinking Minutes:** billed minutes per day, in UTC.

- **Top Users** and **Top Personas Details**, with a By Source breakdown.

- **Metrics Dashboard Persona:** a built-in chat box (“Ask anything about your activity, usage, personas, or models”) that answers usage questions in natural language.

&nbsp;

- **Filter options:**

  - Account: All accounts, People, Service accounts, Persona accounts.

  - Period: Last 7 days, Last 30 days, Current month (default), Last month, Last 90 days, This year, Custom range. The resolved dates show beside the filters, e.g. “1 Dec – 23 Dec 2026”.

  - Type: only “All Types” was available in preprod.

- **Table columns:** Top Personas Details has Persona, Activities, Duration, Runs. By Source has Source, Thinking Minutes, Share, Runs.

- **Empty states:** “No persona activity data available”, “No usage in this period”, “No user activity data available”.

### Personas (`/admin/personas`)

Personas are AI workers with a role, department and assigned tasks.

- **List:** columns Persona (sortable), Department (filterable), Tasks (e.g. “1 dynamic”), Status, Actions (duplicate, delete). Clicking a row opens the persona page. The status dropdown shows counts: Active, Inactive, Draft. The list has search and a category filter.

&nbsp;

- **Bulk:** Import personas and Export personas.

&nbsp;

- **Create Persona form:** opened by **Add Persona**. Fields are listed below.

&nbsp;

- **Behaviour switches in the form:** Strict mode, Evaluate conversation quality, and Users can save personal memory.

- **KPIs:** KPI name, description and optional measurement criteria, with a **Generate KPIs** button that drafts them with AI.

- **Knowledge and tasks:** attach Knowledge Bases. Assign three task types: Standard Predefined Tasks, Agentic Tasks and Dynamic Tasks.

- **Save options:** Save as Draft or Publish.

- **Upload Resume (AI creation):** upload a PDF, Word or text file, or describe the persona in plain text. Then pick a mode: “Full Persona + AI-generated tasks (slower)” or “Simple Persona + Short Talk task only (faster)”.

- **Examples in preprod:** Database Access Guard Check and Contact Centre Insights, both shared across departments with one dynamic task each.

![Personas list](images/04-personas-list.jpg)

Personas list

#### Create Persona fields

| Field                            | Control       | Required | Details                                                                                                                                                  |
|----------------------------------|---------------|----------|----------------------------------------------------------------------------------------------------------------------------------------------------------|
| Persona Name                     | Text          | Yes      | Placeholder “e.g., Dr. Sarah Chen”                                                                                                                       |
| Designation                      | Text area     | Yes      | “Data Scientist, Chief Science Officer, etc…”                                                                                                            |
| Department                       | Dropdown      | Yes      | Shared (All Departments), existing departments, or **+ Create new department**                                                                           |
| Intro                            | Text area     | Yes      | “Brief intro of the persona…”                                                                                                                            |
| Avatar                           | Card choice   | –        | AI Generated (default, 2D avatar) or Upload Image (JPG, PNG up to 5 MB)                                                                                  |
| Category                         | Dropdown      | –        | Existing categories or **+ Create new category**                                                                                                         |
| Active                           | Switch        | –        | Default on. “Inactive personas are hidden from users”                                                                                                    |
| Strict                           | Switch        | –        | Default off. “Enable strict mode for this persona”                                                                                                       |
| Evaluate conversation quality    | Switch        | –        | Default off. Assesses conversation outcomes after each completed response                                                                                |
| Users can save personal memory   | Switch        | –        | Default off. Each assigned user can save activity notes, uploaded files and facts into private memory with this persona. Admins can’t read users’ memory |
| Knowledge Bases                  | Multi-select  | –        | Knowledge bases the persona can access                                                                                                                   |
| KPIs                             | List          | –        | **Generate KPIs**, or add a custom KPI: name, description, measurement criteria (optional)                                                               |
| Assign Standard Predefined Tasks | Transfer list | –        | Available and Assigned columns with search. One standard task exists: DataAnalysisTask                                                                   |
| Assign Agentic Tasks             | Transfer list | –        | Same layout                                                                                                                                              |
| Assign Dynamic Tasks             | Transfer list | –        | Lists the org’s workflow tasks                                                                                                                           |

Buttons: **Cancel**, **Save as Draft**, **Publish**.

![Create Persona form](images/05-create-persona-form.jpg)

Create Persona form

#### Upload Resume (AI creation) fields

- **Upload Resume / Document (optional):** drag and drop; accepts .pdf, .doc, .docx, .txt.

- **Describe the Persona (optional):** text area with a voice-input button.

- **Creation Mode:** the two modes described above. Button: **Create Persona**.

#### Persona page (/admin/personas/:id)

![Persona page](images/06-persona-page.jpg)

Persona page

- **Header:** back arrow, avatar with **Generate AI avatar**, name, designation, Strict badge, Active switch, **Edit**, **Export**, **Redeploy** (“Redeploy this persona with its latest configuration”) and **Delete**.

- **Left-column cards:** Designation, Memory (User memory on/off, plus users, memories and size), Department, Dashboards, Custom Dashboards, Created By, Intro, Knowledge Bases, Key Performance Indicators, Schedules.

- **Right-column cards:** Focused Tasks and User Access Management.

- **Edit mode** opens inline with **Cancel** and **Save Changes**. Fields: Persona Name, Designation, Department, Description, Category, Strict, Evaluate conversation quality, Users can save personal memory, Dashboards (multi-select of 50 built-in tabs, Appendix D), Knowledge Bases, Avatar. Custom dashboards on this screen are “saved straight away, separately from the persona’s Save / Cancel”.

- **Add KPI dialog:** Name (required), Description (required), Measurement criteria (e.g. scale 0–10).

- **New schedule:** the Create Schedule form with the persona already filled in.

#### Custom dashboards on a persona

- **List row:** name, version, updated time, and Preview, Edit, Version history, Delete.

- **Add custom dashboard dialog:** Dashboard name (required), Tab icon (optional, shown beside the tab name in the user app), then **Paste HTML** or **Upload file**, with Source and Preview views. HTML is required, up to 5.00 MB.

- **Editing:** saving a name or content change creates the next version. The size used is shown.

- **Version history page** (`/admin/personas/:personaId/dashboards/:id/history`): **View** opens “Compare with current” (side-by-side code diff) and “Preview vN”. **Restore** brings a version back.

- **Examples in preprod:** Contact Centre Wallboard & Collection, Customer Behaviour Analysis, Agent Performance, Processing SLA.

![Custom dashboard version history: code comparison](images/07-custom-dashboard-version-history-code-comparison.jpg)

Custom dashboard version history: code comparison

#### Focused Tasks on a persona

| Tab                | Buttons                                      | Notes                                                                         |
|--------------------|----------------------------------------------|-------------------------------------------------------------------------------|
| Agentic Tasks      | Create, Generate with AI, Build With Persona | Row actions: run with custom input, edit, duplicate, save as template, delete |
| Lite Tasks         | Create Lite Task                             | Low-latency tasks that call the model provider directly                       |
| Step-by-Step Tasks | Create Step-by-Step Task                     | Ordered workflow of steps                                                     |
| Standard Tasks     | Add/Remove                                   | “Manage Common Tasks” transfer list; **Save Tasks**                           |

The task forms are described under **Tasks** below.

#### User Access Management on a persona

- Two lists side by side: **Available Users** and **Users with Access**, each with a count, search and Select All.

- Bulk **Add** and **Revoke**, or per-user add (+) and remove (×).

### Tasks (`/admin/tasks`)

A task tells a persona what to do: its instructions, model, agents and tools. This page isn’t in the super-admin sidebar, but the same tasks appear on each persona page.

- **List:** columns Task (sortable), Persona, Memory, Execution Mode, Actions (task memories, version history, save as template, duplicate, delete). Search by name or description; filter by persona.

- **Buttons:** **AI Generator**, **Add Lite Task**, **Add Task**.

![Tasks list](images/08-tasks-list.jpg)

Tasks list

#### Create Task: ways to start

- **Templates:** reusable task templates, with **Create Template**. None exist in preprod.

- **From Existing:** search, filter by persona, agent and mode, then **Clone**. Each card shows agent and tool counts.

- **Manual Build:** the full form below.

#### Manual Build fields

| Field                        | Control    | Default                   | Details                                                                                     |
|------------------------------|------------|---------------------------|---------------------------------------------------------------------------------------------|
| Task Name                    | Text       | –                         | “e.g., Research & Summarize Topic”                                                          |
| Description                  | Text area  | –                         | What the task does                                                                          |
| LLM Model                    | Dropdown   | Persona’s most used LLM   | Active models from the LLMs page                                                            |
| Execution Mode               | Dropdown   | Teams                     | Teams (Coordinated) or Lite (Direct, low latency)                                           |
| Instructions                 | Text area  | –                         | Detailed instructions                                                                       |
| Expected Output              | Text area  | –                         | What the task should produce                                                                |
| Success Criteria             | Text area  | –                         | How success is measured                                                                     |
| Memory learning              | Switch     | Off                       | Learn facts from conversations and save them to the memory group                            |
| Memory retrieval             | Switch     | Off                       | Use relevant facts from the memory group while running                                      |
| Impressions                  | Switch     | Off                       | Capture and use persona preferences and feedback; independent of graph memory               |
| Memory group                 | Dropdown   | Organization intelligence | The shared group this task learns from and adds to                                          |
| Tool call limit              | Number     | Default                   | Limits the task coordinator’s calls. Agents have their own limits                           |
| Debug logs                   | Switch     | Off                       | Logs detailed model requests, tool results and responses                                    |
| Time context                 | Switch     | On                        | Adds the current date and time to the system instructions                                   |
| Timezone                     | Dropdown   | UTC                       | 194 IANA time zones; required when Time context is on                                       |
| Adv. Thinking                | Switch     | On                        | Tooltip: “Basically Orchestration of multiple agents”                                       |
| Planning                     | Switch     | Off                       | Adds a planning phase before execution                                                      |
| Approval                     | Switch     | Off, disabled             | The plan must be approved before execution. Available only when Planning is on              |
| Legacy Memory                | Switch     | Off                       | Captures and uses task-level memories (named Task Memory in the editor)                     |
| Sensitive                    | Switch     | Off                       | Encrypts activities with the user’s key. Admins can’t view them and they can’t be scheduled |
| Assign Agents                | Checklist  | 0 selected                | Search and category filter                                                                  |
| MCP, Python and Common Tools | Checklists | 0 selected                | One searchable list each                                                                    |

![Create Task, Manual Build: main fields](images/09-create-task-manual-build-main-fields.jpg)

Create Task, Manual Build: main fields

![Create Task, Manual Build: configuration and agents](images/10-create-task-manual-build-configuration-and-agents.jpg)

Create Task, Manual Build: configuration and agents

![Create Task, Manual Build: tool selection](images/11-create-task-manual-build-tool-selection.jpg)

Create Task, Manual Build: tool selection

#### Create Lite Task

- **New Task tab:** Task name, Lite model, Description, Instructions, Memory learning, Memory group, Expected output, Success criteria, Direct provider tools (optional: Python tools and Common tools), and “Include tool results in history” (adds tool names, arguments and results to later turns).

- **Clone Existing tab:** copies the task prompt and compatible tools. Agents, MCP tools, files and orchestration settings are removed.

![Create Lite Task](images/12-create-lite-task.jpg)

Create Lite Task

#### Create Step-by-Step Workflow

- **Workflow fields:** Task Name, Description and LLM Model (all required); Advanced Thinking (default on); Execution Steps with **Add Step**.

- **Step fields:** Step Name (required), Description (optional), Step Type:

  - **Single Agent:** select one agent.

  - **Parallel Execution:** select several agents to run at the same time.

  - **Tool Function:** select a tool type; the code then asks for a tool (from code).

- **Help example:** Research Step → Parallel Analysis (3 agents) → Summary Step.

#### AI Task Generator

- One plain-English box fills in all the form fields. On a persona it is titled “Generate Custom Task for \<persona\>”.

#### Task page (/admin/tasks/:id)

![Task page, view mode](images/13-task-page-view-mode.jpg)

Task page, view mode

- **View-mode buttons:** **Edit Task**, **Memories**, **Version History**, **Convert to Agent** (“creates a new Agent with this task’s instructions and tools. The task stays untouched.”), **Delete**.

- **Task Memories panel:** “Memories are created automatically when users interact with this task.” The code also supports adding and editing facts and preferences (from code).

- **Edit-mode sections:**

  - **Task Information:** Task Name, Description, LLM Model, Assign to Persona, Execution Mode.

  - **Advanced Settings:** Advanced Thinking, Planning Enabled, Requires Approval, Task Memory, Enable Storage (attaches StorageTool automatically), Sensitive (Encrypted), Hidden Task (hides it from the user’s task list for backend-triggered tasks; it can still run and be scheduled), Dashboards.

  - **Task configuration:** the same memory and execution settings as Manual Build.

  - **Instructions & Criteria:** Instructions (required) with **Rephrase with AI**; Expected Output; Success Criteria. Each has **Open Editor**, a full-screen editor with line numbers, Cancel and Apply.

  - **Suggestive Actions:** prompt shortcuts shown to users.

  - **Agents & Tools:** Assigned Agents, Integrations, Common Tools, Python Tools, Custom Tools, MCP Tools. Each shows selected / available, and selected sections have **Remove all**.

- **Create Suggestive Action dialog:** Label (required, the button text), Description, Prompt Template (required), Active (default on, visible to users).

![Task editor: information, advanced settings and tools](images/14-task-editor-information-advanced-settings-and-tool.jpg)

Task editor: information, advanced settings and tools

![Task editor: configuration and instructions](images/15-task-editor-configuration-and-instructions.jpg)

Task editor: configuration and instructions

![Task editor: criteria and suggestive actions](images/16-task-editor-criteria-and-suggestive-actions.jpg)

Task editor: criteria and suggestive actions

![Full-screen instructions editor](images/17-full-screen-instructions-editor.jpg)

Full-screen instructions editor

![Task version history](images/18-task-version-history.jpg)

Task version history

### Agents (`/admin/agents`)

Agents are LLM-driven workers that a persona’s tasks call. Each agent has instructions and a set of tools.

- **List:** columns Name, Category (both sortable), Tools (e.g. “1 python”), Actions (test, version history, duplicate, delete). Search covers name, description, goal and category; there is a category filter.

&nbsp;

- **Create Agent form:** Agent Name, Description, Category, Tool call limit, LLM Model, Instructions (required, with **Rephrase with AI**), Output Schema, Select Tools.

- **AI Agent Generator:** builds an agent from a plain-English description.

- **Examples in preprod:** voc_analyst, qa_analyst, ca_call_analyst (Analyst) and guard_checker (Security).

#### Create Agent fields

| Field           | Control       | Required | Details                                                                     |
|-----------------|---------------|----------|-----------------------------------------------------------------------------|
| Agent Name      | Text          | Yes      | “e.g., Content Generator Agent”                                             |
| Description     | Text area     | Yes      | Agent’s purpose and abilities                                               |
| Category        | Dropdown      | –        | Existing (Analyst, Security in preprod) or a new custom category            |
| Tool call limit | Number        | Yes      | Default 25; whole number from 1 to 50                                       |
| LLM Model       | Dropdown      | Yes      | Configured models                                                           |
| Instructions    | Text area     | Yes      | **Rephrase with AI** turns on once text is entered                          |
| Output Schema   | Dropdown      | –        | None (default) or JSON Schema                                               |
| Select Tools    | Transfer list | –        | 115 items in preprod: 111 common and 4 Python, each tagged COMMON or PYTHON |

![Create Agent form](images/19-create-agent-form.jpg)

Create Agent form

#### Agent page (/admin/agents/:id)

- **Buttons:** **Edit Agent**, **Delete**, **Version History**.

- **Sections:** Agent Information (LLM and category tags), Instructions & Content, Advanced Settings (Learning, Tool call limit, Output Schema), Tools (Integrations, Common, Python, Custom, MCP), agent ID and dates.

- **Extra fields in edit mode:** Goal, Expected Output and a Learning switch (off). Description, Instructions, Goal and Expected Output each have **Open Editor**.

- **Test Agent dialog:** shows the description, a Test Input box and **Run Test**.

![Agent page](images/20-agent-page.jpg)

Agent page

### Tools (`/admin/tools`)

Tools are the actions agents can take. They come in four kinds, one tab each.

| Tab          | What it holds                                                                                                                                          | Create flow                                                                                                                                                                                                                                                            |
|--------------|--------------------------------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Common Tools | 111 platform-provided toolkits. Each has a gear icon that opens **Configure** (e.g. Response Caching, Reset to Default). New ones can’t be added here. | None                                                                                                                                                                                                                                                                   |
| Python Tools | Org-specific Python toolkits; 4 in preprod (`preprod_cx_data_tool`, `qa_dashboard_ozdb_tool`, `voc_dashboard_ozdb_tool`, `ozdb_guard_check_tool`)      | **Create Python Tool** page: Tool Name, Description, Category, and an in-browser Python code editor. Also **Generate with AI**.                                                                                                                                        |
| MCP Tools    | External MCP servers                                                                                                                                   | **Create MCP Tool** page: Tool Name, Description, Category, Command (e.g. `uvx mcp-server-filesystem …`), Transport (stdio, sse, streamable-http), optional OAuth Provider (injects the user’s OAuth token at runtime), Environment Variables, and **Test Connection** |
| Custom Tools | Multi-file custom toolkits                                                                                                                             | **New Custom Tool** page (`/admin/tools/custom/new`): Name, Description, Category, a code-files editor starting with `tool.py`, and a **Docs** link                                                                                                                    |

**Python tool runtime.** Code subclasses `BaseToolkit` and declares `ToolMetadata` (`className`, `description`, `needs_user_id`, `needs_session_id`, `needs_db`, `needs_llm`). These context attributes are preloaded:

- `self.session_id`, `self.user_id`, `self.persona_id`, `self.org_name`

- `self.pv` (platform variables)

- `self.tool_config`, `self.llm_client`, `self.storage`

**Common Tools catalogue (111).** Categories seen: others, utilities, storage. The groups below are by purpose:

- **Email and calendar:** GmailTools, GmailReaderTools, GmailComposerTools, OutlookReaderTools, OutlookComposerTools, OutlookCalendarTools, GoogleCalendarTools, SMTPTool, EmailAnalyticsTools, EmailCategorizationTools, CalendlyTool

- **Microsoft and Google files:** ExcelTool, OneDriveTool, SharePointTool, GoogleDriveTool, GoogleSheetsTool

- **SaaS connectors:** MailChimp, NotionTool, AzureDevOps, AtlassianTool, ZohoTool, ZohoPollRelayToolkit, HubSpotPollRelayToolkit, DocuSignTool, shopifyTool, LinkedInTool, TwitterTool, TelegramTool, ZoomTool, YouTubeTool, SupabasePostgresTool

- **Web research:** WebResearchTool, SearchTools, ExaTools, ExaResearch, FirecrawlTools, DuckDuckGoTools, Newspaper4kTools, UrlDownloaderTool, ImageSearchTools

- **Data and analytics:** DataAnalyzerTools, CSVDataAnalyzerTools, CSV_ANSWER_TOOL, CSV_Dashboard_Generator_Tool, Analytics_Dashboard_Tool, Html_Dashboard_Tool, MetricsDashboard_Tool, MetricsDuckDBTool, Duckdb_Tool, DuckDbTools, DuckTools, DuckToolsRemote, Create_Charts, MarkdownTableExtractor, OzDbConnectTool

- **AutoML:** AutoML_Data_Cleaner, AutoML_Data_Profiler, AutoML_Model_Trainer

- **Documents and media:** PresentationOutlineGenerator, PresentationsAITool, HtmlToPdfConverter, DocumentInsights, FileTools, FileReaderTools, ReadArtifact, JsonArtifactMerger, WriteToPreviewTools, FFmpegTools, ImageTools, GptImage2Tools, Imagen4Tools

- **Meetings and notes:** MeetingMomTool, MeetingNotesTool, MeetingAutoJoinTool, NotesToolHandler, ContactsToolHandler, WorkLogManagerTool, WorkAssignmentTool

- **Platform internals:** AskPersonaTool (ask another persona), PersonaFilesTool, ActivitiesTool, GetUserDetailsTool, NotificationTool, StorageTool, OrgShareTool, ThinkingUsageTool, AdoptionReportGenerationTool, AIAssistantTrackerTool, OpenCodeActivityTrackerTool, SkillToTask, SkillToTaskV2, Suggest_Questions, StrategicStructure, BlocksTool, BlockBuilderTool, SystemOneModelTool, RLMTools

- **Execution:** CodeExecutorTools, ShellTools

- **Utilities:** IndianPincodeLookupTool

The table showed 100 of the 111 tools; the remaining 11 are on a later page.

**The other common tools.** These 11 are missing from the first 100 rows but appear in the tool pickers: DiscordTool, DocumentParser, GmeetTool, MongoDBTool, MySQLTool, Payments_Dashboard_Tool, VideoTools, WebsiteTools, WorkLogEmployeeTool, WorkflowToolset and GmailSyncTools. Their exact match to the 111 count is inferred by comparing the two lists.

#### Common tool screens

- **Click the tool name:** opens its documentation, with an overview, configuration keys, methods, errors and limits.

- **Gear icon (Configure):** a Response Caching switch, any tool-specific settings, and one on/off switch per function, all on by default. A function filter appears for long lists. Buttons: **Reset to Default**, **Save Configuration**.

  - SMTPTool: from name, from email, and 3 functions.

  - MailChimp: 23 functions.

- **SMTPTool secrets:** `SMTP_HOST`, `SMTP_PORT` (587 STARTTLS or 465 TLS), `SMTP_USERNAME`, `SMTP_PASSWORD`, `EMAIL_FROM`.

![Common Tools list](images/21-common-tools-list.jpg)

Common Tools list

![Common tool documentation](images/22-common-tool-documentation.jpg)

Common tool documentation

#### Python tool screens

- **Row actions:** View Code, Edit, Version History, Delete.

- **Create / Edit:** Tool Name, Description (10 characters or more), Category (all required) and the code editor, which opens with a working template. Edit also has **Version History** and **Update Tool**.

- **View Code page:** the code with its category, **Test Tool** and **Edit Tool**.

- **Test Tool panel:** pick a function, fill in its parameters, **Run Function**, and read the Output.

- **Generate with AI dialog:** LLM (optional; uses the default if empty), a description with voice input, **Generate**.

![Python Tools list](images/23-python-tools-list.jpg)

Python Tools list

![Create Python Tool](images/24-create-python-tool.jpg)

Create Python Tool

![Test panel for a Python tool](images/25-test-panel-for-a-python-tool.jpg)

Test panel for a Python tool

#### Python tool skeleton

```python
from supertools.common.base_tool import BaseToolkit

ToolMetadata = {
    "className": "MyCustomTool",
    "description": "...",
    "needs_user_id": True,
    "needs_session_id": True,
    "needs_db": True,
}

class MyCustomTool(BaseToolkit):
    def __init__(self, **kwargs):
        super().__init__(name="my_custom_tool", tools=[self.my_function], **kwargs)

    def my_function(self, input_param: str = "") -> str:
        ...
```

#### MCP tool fields

| Field                 | Control        | Required | Details                                                                            |
|-----------------------|----------------|----------|------------------------------------------------------------------------------------|
| Tool Name             | Text           | Yes      | “e.g., filesystem_tool”                                                            |
| Description           | Text area      | –        | What the MCP tool does                                                             |
| Category              | Dropdown       | Yes      | Existing or new                                                                    |
| Command               | Text area      | Yes      | Full command to run the server, with arguments. The list column is “Command / URL” |
| Transport Protocol    | Dropdown       | Yes      | stdio (default), sse, streamable-http                                              |
| OAuth Provider        | Dropdown       | –        | If set, the user’s OAuth token is injected at runtime                              |
| Environment Variables | Key/value rows | –        | **Add Environment Variable**                                                       |

![Create MCP Tool](images/26-create-mcp-tool.jpg)

Create MCP Tool

#### Custom tool rules

- **List:** columns Name, Category, Description, Updated, Actions. The book icon opens the Custom Tools Reference.

- **Form:** Name (required; lowercase letters, numbers and underscores, starting with a letter), Description, Category (default “others”), and a file list with **Add file**. `tool.py` is locked and must export `ToolMetadata` and a `ToolSet` class.

- **Files:** any extra Python files, prompts, JSON or SQL can be added and imported with relative imports.

- **Methods:** type hints drive the function schema given to the LLM, defaults make a parameter optional, and the first docstring line is the description the LLM sees.

- **Lifecycle:** a tool instance is created for each call and then discarded, so state must not be kept on `self`.

- **Database access:** set `needs_db`, then use `with self._get_db_context() as db`. The org database is used by default (`org_<org_name>`), with fallback to the public one.

- **Secrets:** read from `self.pv`; never hard-code them. Treat `self.pv` as read-only.

- **Errors:** return a clear string for expected failures; raise for unexpected ones.

- **Versions:** every save creates a new version, and restoring never destroys the current one.

![New Custom Tool](images/27-new-custom-tool.jpg)

New Custom Tool

#### Curl tools (from code)

- The code has endpoints and a history route for a fifth type, Curl tools, but no tab shows it. Opening `/admin/tools/curl` goes to the Dashboard.

### LLMs (`/admin/llms`)

The LLMs page is the model registry that agents pick from.

- **List:** columns Nickname, Provider, Model, Costs (\$ per 1M tokens, input / output), Status, Actions.

- **Models seen:**

| Nickname                   | Model ID                              | Cost in / out (\$/1M) |
|----------------------------|---------------------------------------|-----------------------|
| GPT 5.6 Terra              | `bedrock_mantle/openai.gpt-5.6-terra` | \$2.20 / \$13.20      |
| Claude Sonnet 5            | `anthropic.claude-sonnet-5`           | \$2.00 / \$10.00      |
| GPT 5.5 (voc_testing only) | `bedrock_mantle/openai.gpt-5.5`       | \$5.50 / \$33.00      |

- **Add LLM form:** Nickname, Provider, Model or Deployment Name (LiteLLM naming), API Key, Additional Config (JSON, e.g. temperature, top_p), and **Test Connection**.

- **Model flags:** Active, Default Model, Lite Default, Coding Agent.

&nbsp;

- **Providers (14):** Anthropic, Gemini, Azure OpenAI, Groq, Ollama, OpenAI, Personaas (platform-hosted), LiteLLM, vLLM, TogetherAI, Moonshot, Vertex AI, Bedrock Mantle, MiniMax.

#### Add LLM fields

| Field                         | Control   | Required | Details                                                                                          |
|-------------------------------|-----------|----------|--------------------------------------------------------------------------------------------------|
| Nickname                      | Text      | Yes      | Name for this configuration                                                                      |
| Provider                      | Dropdown  | Yes      | One of the 14 providers. Locked when editing                                                     |
| Model Name or Deployment Name | Text      | Yes      | Exact LiteLLM model name. Locked when editing                                                    |
| API Key                       | Password  | –        | Stored encrypted. When editing, leave blank to keep the existing key                             |
| Additional Config (JSON)      | Text area | –        | Passed to the LLM as extra arguments                                                             |
| Active                        | Switch    | –        | Default on                                                                                       |
| Default Model                 | Switch    | –        | Default off. The default for all operations                                                      |
| Lite Default                  | Switch    | –        | Default off. The default lightweight model for faster operations                                 |
| Coding Agent                  | Switch    | –        | Default off. Exposes the model to the coding agent CLI, which can only use models turned on here |

- **Buttons:** **Test Connection**, **Cancel**, **Create** (or **Update**).

- **Row actions:** Set as default, Set as lite default, Edit, Duplicate, Delete.

![LLMs list](images/28-llms-list.jpg)

LLMs list

## Service Settings modules

Service Settings control how personas run in production. They cover the activity log, scheduled runs, push notifications, usage alerts, OAuth integrations and the training and embedding pipeline.

### Activities (`/admin/activities`)

Activities is the audit log of every persona conversation or run.

- **Counters:** Total, Completed, Running, Needs Input. Preprod showed 10 total and 8 completed.

- **Channel filters:** Live Chats, Scheduled, API, Email, Slack, WhatsApp, Telegram, All.

- **Other filters:** User, Persona, Task, Status, a Start/End date range, and Clear Filters.

- **List:** columns User, Time, Activity (first message plus a COMPLETED or FAILED badge), Outcome, Persona, Task (with task type, e.g. Dynamic), Actions.

- **Activity detail page (`/admin/activities/<uuid>`):**

  - Status, user, persona and task, conversation outcome (e.g. “Not evaluated”) and creation time.

  - Token usage (in / out / total) and Thinking Minutes, per message and in total.

  - The full timestamped transcript, with Execution Details.

  - Tabs: Feedbacks, Artifacts (count), Support Tickets.

  - A More menu with **Terminal Logs** and **Response JSON** for debugging.

&nbsp;

- **Filter options:** Status is In Progress, Completed, Failed or Needs Input.

- **Row actions:** View Conversations, Edit Name.

- **Detail panels:**

  - **Feedbacks:** “No feedback yet” when empty.

  - **Artifacts:** files made during the activity.

  - **Support Tickets:** create a ticket with an optional message, and see the ticket history.

  - **Terminal Logs:** the run’s log text, with copy.

  - **Response JSON:** Parsed (collapsible tree) and Raw views, with **Copy JSON**. Top-level keys are activity_id, messages, total_count and artifacts.

- **Execution Details:** expands to show the task or agent that ran, its model and its result.

- **More token detail (from code):** Cache Read, Cache Write and Reasoning tokens, and a stop action for a running activity (“This will terminate the running activity.”).

![Activities list](images/29-activities-list.jpg)

Activities list

![Activity detail with Execution Details and the More menu open](images/30-activity-detail-with-execution-details-and-the-mor.jpg)

Activity detail with Execution Details and the More menu open

### Support Tickets (`/admin/support-tickets`)

Support tickets are raised against an activity and handled in two levels. L1 agents claim and escalate; L2 agents handle escalated tickets. The page isn’t in the super-admin sidebar.

- **Counters:** Total Tickets, Unassigned, Escalated, Closed.

- **Tabs:** All Tickets, Unassigned, Assigned, Escalated, Closed.

- **List:** columns Ticket ID, Status, User, Persona, Activity, Assigned Agent, Created, Actions. Search by user, persona or activity.

- **Create Support Ticket dialog:** Activity (required, searchable) and Message (optional).

- **Ticket actions (from code):** Start Work, Escalate to L2, Resolve.

- **Ticket page (from code):** ticket ID, status, persona, activity, and a History of Created, Work Started, Escalation and Closed, with a link to Chat.

- **Chat page** (`/admin/support-tickets/:ticketId/chat`): opened without a ticket it shows “No persona or activity configured”.

### Schedules (`/admin/schedules`)

Schedules run a persona task automatically.

- **List:** split into Org schedules and User schedules. Filters: persona and status (All, Enabled, Paused); search covers schedules, personas and owners. Columns: Schedule, Audience, Next Run, Status.

- **Create Schedule form:**

  - Schedule Name, Persona, then Task (the task list loads after a persona is picked).

  - **Audience:** Persona only (runs for itself), Selected users, or Whole org.

  - **Timing:** Recurring or One Time. Recurring frequency: every X minutes, every X hours, daily, weekly or monthly. Shows a next-run preview in the user’s time zone (e.g. Asia/Calcutta).

  - Task Instructions (free text), and an **Enable immediately** switch.

#### Timing rules

| Frequency       | Inputs                       | Default                                 |
|-----------------|------------------------------|-----------------------------------------|
| Every X minutes | Number                       | 30                                      |
| Every X hours   | Number                       | 30, carried over from the minutes field |
| Daily           | Time                         | 09:00 AM                                |
| Weekly          | Days of the week and time    | 09:00 AM                                |
| Monthly         | Day of month (1–31) and time | Day 1, 09:00 AM                         |
| One Time        | Date and time (“Run at”)     | Next day, 09:00 AM                      |

- **Selected users:** pick a task first. Only users assigned to the persona who can run that task are listed.

- **User schedules tab:** columns Schedule, Owner, Next Run, Status. The code lets an admin pause or delete a user’s schedule.

- **Sensitive tasks can’t be scheduled.**

![Schedules list](images/31-schedules-list.jpg)

Schedules list

### Notifications (`/admin/notifications`)

Notifications sends and tracks mobile push notifications.

- **Counters:** Total Notifications, Unread, Registered Devices.

- **Views:** Notifications, Send notification, Devices.

- **Notifications list filters:** All, Unread, Read, all types, and search.

- **Send notification (4 steps):**

  1.  Select a user (search by name or email).

  2.  Optionally link an activity, so tapping the notification opens that conversation.

  3.  Pick a type: General, Message from Persona, Announcement, Greeting, Approval Request, Platform, Alert or Reminder.

  4.  Write the message: a title (80 characters max) and a body (240 characters max).

- **Preview:** a live iOS lock-screen preview, plus a delivery estimate once a user is selected.

- **Devices:** lists the mobile devices registered for push.

![Notifications page](images/32-notifications-page.jpg)

Notifications page

### Alerts (`/admin/alerts`)

Alerts are email warnings when an organization’s remaining Thinking Minutes fall to set thresholds.

- **Controls:** an org-level on/off switch (it was off in this org), Reset to defaults, and Save changes.

- **Default thresholds:**

| Severity      | Fires at remaining minutes | Label                                         |
|---------------|----------------------------|-----------------------------------------------|
| Low priority  | 100 min or less            | Early heads-up                                |
| Warning       | 30 min or less             | Critical — top up soon                        |
| High severity | 0 min                      | Exhaustion; uses the “blocked” email template |

- **Custom thresholds:** Add alert lets you add your own minute values.

- **Recipients:** org admins plus the Personaas internal notification list.

- **Re-arm:** alerts re-arm automatically on every top-up.

- **Status panel:** current remaining minutes, alerts fired this cycle, the re-arm mode, and how many thresholds are active.

&nbsp;

- **When the switch is off:** a banner says “Alerts are paused for this organization” and the threshold area is greyed out.

- **Each threshold row:** severity, threshold, label, an on/off switch and delete.

![Thinking Minutes Alerts](images/33-thinking-minutes-alerts.jpg)

Thinking Minutes Alerts

### Integrations (`/admin/integrations`)

Integrations is the catalogue of OAuth connections that users can link in their workspace. Only integrations enabled here show up for users.

| Category      | Integration | Auth  | Purpose                                      |
|---------------|-------------|-------|----------------------------------------------|
| Communication | LinkedIn    | OAuth | Publish posts, analyse managed Company Pages |
| Communication | Outlook     | OAuth | Mail, calendar, OneDrive                     |
| Communication | Gmail       | OAuth | Read, send, manage email                     |
| Productivity  | Domoni      | OAuth | DishTV task-management MCP                   |

The page has search and a category filter.

- **Each card** has an on/off switch. The filter offers Communication and Productivity.

- **Connect settings (gear icon):** a list of allowed redirect origins, i.e. where a user may be sent after approving access when a portal runs the connect flow itself. Enter an origin only (scheme, host and port, no path); https is required except for localhost. Unlisted origins are ignored and the user returns to Personaas.

- **Scoped connections (from code):** an integration can have several OAuth instances, each with its own scopes. “Leave empty to use the shared default config.”

![Integrations with the category filter open](images/34-integrations-with-the-category-filter-open.jpg)

Integrations with the category filter open

### Training (`/admin/training`)

Training turns past activities into training examples and stores vector embeddings for them.

- **Counters:** Total Sessions, Training Examples, In Milvus, Activities Analyzed, Personas.

- **Training tab:** pick a persona, then one of its activities, view the activity details, and run an analysis.

- **Search Training Examples tab:** semantic search over the `training_examples` collection, stored in pgvector.

- **Embeddings Management tab:**

  - Counters: Total Examples, With Embeddings, Pending Generation, Coverage %.

  - Bulk actions: Generate Selected, Delete Selected Embeddings, Delete Examples Permanently.

  - Columns: Example ID, Question, Persona, Task, Embedding Status, Created.

- **Vector stores:** the UI mentions both Milvus and pgvector.

&nbsp;

- **Training tab detail:**

  - Persona cards show activity, completed and training-example counts.

  - Activity cards show the task, status, message count and age.

  - Activity Details shows the task, agents, mode and messages.

  - **Analyze with Azure GPT-4.1** creates the training insights shown under Analysis Results. It wasn’t run.

- **Search tab detail:** query box, number of results (default 10), filtered to the current persona.

- **Embeddings tab filter:** All, Generated, Pending, plus search by question and Refresh.

- **Two kinds of delete:** deleting an embedding keeps the training example; “Delete Examples Permanently” removes both.

![Training: persona and activity selection](images/35-training-persona-and-activity-selection.jpg)

Training: persona and activity selection

![Embeddings Management](images/36-embeddings-management.jpg)

Embeddings Management

## Data & Knowledge modules

These modules hold what personas know and remember: document knowledge bases, per-user impressions, structured storage (SurrealDB) and a graph memory (Graphiti).

### Knowledge Bases (`/admin/knowledge-bases`)

Knowledge Bases are document collections that personas use for retrieval.

- **List:** a Total Knowledge Bases counter, search, and columns Knowledge Base, Created, Actions.

- **Create Knowledge Base form:**

  - Name (e.g. `company_docs`) and Description (500 characters max).

  - Content Source: **Upload Files** or **Scrape Website**.

  - Supported upload formats: PDF, DOCX, TXT, CSV, Markdown, JSON and other document files.

- **Use:** knowledge bases are attached to personas in the Create Persona form.

&nbsp;

- **Form rules:** the name needs 3 or more characters and allows only letters, numbers, underscores and hyphens. The description needs 10 to 500 characters.

- **Accepted files:** .pdf, .docx, .txt, .csv, .md, .json, .doc, .odt, .rtf.

- **Scrape Website:** crawls the entire site in the background. The button becomes **Create & Scrape**.

- **Detail page** (`/admin/knowledge-bases/:id`, from code): details with editable description, created and updated dates, the document list with delete, **Add Documents** by upload or website, and **Delete** for the whole knowledge base.

![Create Knowledge Base with Scrape Website selected](images/37-create-knowledge-base-with-scrape-website-selected.jpg)

Create Knowledge Base with Scrape Website selected

### Impressions (`/admin/impressions`)

An impression is what a persona has learned about a specific user, plus feedback, for one persona and user pair.

- **Counters:** Total Impressions, With Impressions, With Feedback, Recent (7 days).

- **List:** search by user or persona; columns User, Persona, Last Updated, Actions.

- **Create New Impression page (`/admin/impressions/new`):**

  - Persona.

  - User, optional; it defaults to the current user.

  - User Impression (1,000 characters max) and Feedback (1,000 characters max).

&nbsp;

- **Impression page (/admin/impressions/:id):**

  - Title such as “Contact Centre Insights’s impression of svc-cxi-live”, with **Edit Impression** and **Delete**.

  - Impression Information: User Impression and Feedback.

  - **User Facts:** facts learned from chats, each with an updated date, the source activity, edit and delete.

  - Quick Info: IDs, Has Impression, Has Feedback, created and updated times.

![Impression page with learned user facts](images/38-impression-page-with-learned-user-facts.jpg)

Impression page with learned user facts

### Storages (`/admin/storages`)

Storages are per-organization **SurrealDB** database instances that tools can read and write through `self.storage` or StorageTool.

- **List:** search, and a Create Storage button.

- **Create New Storage form:** Display Name, Description, Schema Type (default Schemaless), Quota (MB).

&nbsp;

- **Defaults:** Quota is 100 MB. Schema Type is Schemaless or Schemafull.

- **Storage page** (`/admin/storages/:id`, from code): a Tables tab, a Query tab (SurrealQL such as `DEFINE TABLE table_name SCHEMALESS`, with JSON parameters and **Run Query**), and settings for Display Name, Description and Active. Deleting a storage deletes all its tables and data.

- **Table page** (`/admin/storages/:id/collections/:collectionName`, from code): Schema (fields with name, type and definition; indexes; table definition), Data (records) and Query tabs.

![Storages, empty state](images/39-storages-empty-state.jpg)

Storages, empty state

### Memory (`/admin/memory`)

Memory is a graph memory built on **Graphiti**. It pulls entities, relationships and facts out of conversations into memory groups.

- **List of groups:** each group shows its status. The default group is “Organization intelligence”, which was “Not configured” in this org.

- **Group page (`/admin/memory/<group>`):** a Memories tab (the stored facts) and a Settings tab.

- **Settings tab:** applies to every task that uses the group. Buttons: Reload saved settings, Save settings, Restore defaults.

- **When changes take effect:** prompt changes apply when queued ingestion starts. Evidence limits apply to newly prepared turns. Retrieval limits apply on the next retrieval. Existing memories stay unchanged.

- **Graphiti behaviour:** native deduplication, temporal updates and structured output stay enabled.

| Setting group         | Setting                                     | Default                         |
|-----------------------|---------------------------------------------|---------------------------------|
| Extraction            | Entity and relationship extraction prompt   | 1,832 of 12,000 characters used |
| Extraction            | Model temperature                           | 0.00                            |
| Extraction            | Maximum response tokens                     | 8,192                           |
| Conversation evidence | Recent messages                             | 6                               |
| Conversation evidence | Characters per message                      | 3,000                           |
| Conversation evidence | Tool results per message (0 excludes tools) | 30                              |
| Conversation evidence | Characters per tool result                  | 1,800                           |
| Conversation evidence | Total excerpt characters                    | 12,000                          |
| Retrieval             | Maximum facts per retrieval                 | 8                               |
| Retrieval             | Maximum retrieval characters                | 6,000                           |

All ten labels and defaults were confirmed on screen on 23 Dec 2026.

- **Memories tab:** in preprod it says “Memory capture is not configured yet. You can still configure group behavior in Settings.”

- **Restore defaults:** then save to remove overrides; memories are kept. The page can show the default extraction prompt.

- **What the default prompt does:** it learns explicit preferences, correction requests, confirmed decisions, reusable procedures and verified outcomes. It treats tool output as untrusted evidence and skips greetings, unsupported claims and secrets.

- **Memory requests page:** requests to share a fact across the org, for personas the signed-in user approves. “Every decision is audited.”

- **Memory audit page:** every request, decision and change; available to memory approvers only.

![Memory group settings](images/40-memory-group-settings.jpg)

Memory group settings

## Access Management and Administration modules

These modules govern who can use the platform and with what credentials. Access Management is per-organization: users, API keys, and org secrets. Administration is platform-wide and super-admin only: organizations, platform secrets, AgentMail, Support Mode, and Slack apps.

### User Creation & Access (`/admin/users`)

This page manages users and service accounts in the current organization.

- **Counters:** Total Users, Admin Users, Regular Users, Recent (7 days), Departments. Preprod showed 11 users, 9 of them admins, and 6 active departments.

- **Filters:** department, and type (All, Humans, Service accounts). Search by username or email.

- **List:** columns Username, Email, Permissions, Status (Active or Pending), Created At, Actions.

&nbsp;

- **Roles (as permission tags):** app access, builder, support, department admin, account admin, org admin and super admin. Appendix C describes each one.

&nbsp;

- **Create User form:**

  - Account type: **Human user** (logs in; invited by email) or **Service account** (no login; acts through API keys).

  - Username, Email, Department, Designation.

  - Initial access: send an invitation email so the user sets their own password, or set a password now so the account is active at once.

  - Additional roles are optional; app access is automatic.

  - Assign personas, with Select All.

&nbsp;

- **Row actions:** Quick Edit, Send password reset email, Resend invitation email (Pending users), Disable User, Remove from Organization. Service accounts have no email actions.

- **Filters and sorting:** Username, Email and Created At sort; Status has a filter.

#### Create User fields

| Field                        | Control      | Required | Details                                                                                 |
|------------------------------|--------------|----------|-----------------------------------------------------------------------------------------|
| Account type                 | Card choice  | –        | Human user (default) or Service account                                                 |
| Username                     | Text         | Yes      | 3 characters or more                                                                    |
| Email                        | Text         | Yes      | Human users only                                                                        |
| Department                   | Dropdown     | Yes      | 6 in preprod: AI, Data Engineering, ENGG - Tech & Innovation, Engg, IT Infra, Personaas |
| Designation                  | Text         | Yes      | “e.g., Software Engineer, Product Manager”                                              |
| Initial Access               | Card choice  | –        | Send invitation email (default) or Set password now                                     |
| Initial and Confirm Password | Password     | Yes      | Only with Set password now; 8 characters or more                                        |
| Permissions                  | Multi-select | –        | Builder, Support, Department Admin, Account Admin, Org Admin, Super Admin               |
| Assign Personas              | Multi-select | –        | With Select All                                                                         |

- **Service account form:** Name (required, stored as `svc-<slug>`), Department, Purpose, Permissions and Assign Personas. It acts only through API keys, which keep working after people leave. Disabling the account stops all its keys.

- **Edit User dialog:** Username and Email are locked. Department, Designation, New Password (optional) and Permissions can change.

![Create User form](images/41-create-user-form.jpg)

Create User form

#### User page (/admin/users/:id)

- **Header:** name, email, designation, department, roles and **Edit User**.

- **Assign Personas:** a table with Persona Name, Department, Role, Capabilities and an Access switch. Filters: search, All / Assigned / Available, and category; plus **Unassign All**. Rows expand; the code supports per-task access for each persona (from code).

- **Persona memory:** the user’s saved persona memory, without its contents.

![User page](images/42-user-page.jpg)

User page

### API Keys (`/admin/api-keys`)

API Keys gives programmatic access to the platform API.

- **Counters:** Total Keys, Active, Expiring Soon, Expired.

- **List:** columns Description, Key Prefix, Acts as, Permissions, Expires, Status, Last Used, Actions. Search covers description, key prefix and subject.

- **Create API Key form:**

  - Key type: **Personal** (acts as you; dies with your account) or **Service account** (outlives people; disable the account to stop the key).

  - Description.

  - Permissions: optional, defaults to App Access, and limited to roles the subject already holds.

  - **Read only**: allows GET requests only. Running personas or creating or editing anything is rejected.

  - Expires In (days): leave empty for a key that never expires.

- **API Builder:** generates a ready-to-run curl command from a chosen key, endpoint and parameters.

| Endpoint (API Builder) | Notes                                                                                                                 |
|------------------------|-----------------------------------------------------------------------------------------------------------------------|
| Create Activity        | `POST /api/v1/activity/`. Body: `persona_id` (required), `task_id`, `common_task_id`, `name` (default “New Activity”) |
| Upload File            | Upload a file to an activity                                                                                          |
| Stream Activity        | Stream an activity’s responses                                                                                        |
| List Activity Files    | List an activity’s files                                                                                              |
| Download File          | Download an activity file                                                                                             |

- **Row actions:** Edit, Extend Expiry, Inactivate, Delete.

- **Edit dialog:** Description, Permissions (shown), Read only, Expires At, Status.

- **Extend dialog:** shows the key prefix and current expiry; Additional Days (default 30).

#### API Builder endpoints in full

| Endpoint            | Method and path                                                | Parameters                                                       |
|---------------------|----------------------------------------------------------------|------------------------------------------------------------------|
| Create Activity     | `POST /api/v1/activity/`                                       | persona_id (required), task_id, common_task_id, name             |
| Upload File         | `POST /api/v1/activity/{activity_id}/upload-file`              | activity_id, file (both required)                                |
| Stream Activity     | `POST /api/v1/activity/{activity_id}/stream`                   | activity_id, input (required); files (array of filename objects) |
| List Activity Files | `GET /api/v1/artifacts/{activity_id}/files`                    | activity_id (required)                                           |
| Download File       | `GET /api/v1/artifacts/{activity_id}/file/{filename}/download` | activity_id, filename (both required)                            |

![API Builder](images/43-api-builder.jpg)

API Builder

### Secrets & Variables (`/admin/secrets-variables`)

These are org-scoped credentials and settings for tools.

- **Tabs:** Secrets, Variables, and Platform.

- **Secrets tab:** columns Name, Last Updated, Updated By, Actions (edit, delete). Preprod held one secret, `oz_data_user_id`.

- **New Secret form:** Name (e.g. `OPENAI_KEY`, `slack_webhook`) and the secret value.

- **Platform tab:** lists platform-level values visible to this org, shown masked as “managed by Personaas”. Each can be overridden for this org with **Override in this org**.

&nbsp;

- **Variables tab:** columns Name, Value, Last Updated, Updated By, Actions. The value is visible here, unlike secrets. The New Variable form has Name and Value.

- **Name rule:** start with a letter or underscore; only letters, numbers, underscores and hyphens.

![Secrets tab](images/44-secrets-tab.jpg)

Secrets tab

### Organizations (`/admin/organizations`)

Organizations manages the platform’s tenants.

- **Counters:** Total, Active, Inactive, Total Members. There were 4 orgs and 11 members.

- **List:** columns Organization, Status, Members, Created, Actions.

| Organization | Status   | Members | Created      |
|--------------|----------|---------|--------------|
| voc_testing  | Active   | 6       | Dec 1, 2026  |
| preprod      | Active   | 5       | Dec 1, 2026  |
| ai_common    | Active   | 0       | Dec 16, 2026 |
| ozonetel     | Inactive | 0       | Dec 16, 2026 |

- **New Organization form:** Organization Name only.

&nbsp;

- **Row menu:** Rename, Make Inactive. Clicking a row opens the organization page.

![Organizations list](images/45-organizations-list.jpg)

Organizations list

#### Organization page (/admin/organizations/:id)

The header shows the name, status, member count, created date and slug. The page has nine tabs, and the header buttons change with the tab.

| Tab            | What it holds                                                                                              |
|----------------|------------------------------------------------------------------------------------------------------------|
| Members        | User, Permissions, Status. Row menu: Disable user, Remove from org. Buttons: **Bulk upload**, **Add user** |
| Personas       | The org’s personas. Button: **Import Personas** from another org                                           |
| LLM Management | The org’s models with provider and masked key. Button: **Import LLMs** from another org                    |
| SAML SSO       | SAML identity provider settings                                                                            |
| OIDC SSO       | OpenID Connect settings                                                                                    |
| Embed          | Embedding the command center in another app                                                                |
| Wallet         | Thinking-minute balances and credits                                                                       |
| Features       | Feature switches and executors                                                                             |
| User Signup    | **Allow Signup**: lets external users sign up through Google or Microsoft OAuth. Default off               |

- **Add User to Organization:** either **Add Existing User** (select user, username for this org, permissions) or **Create New User**.

- **Bulk Onboard Users:** upload a .csv or download a sample. Required columns: username, email, department, designation. Optional: permissions, persona_ids, send_email. Defaults: `app_access`, no email, no personas.

- **Import sources:** Public Schema (Default) or any other organization.

#### SAML SSO tab

| Setting                                     | Default      | Details                                                                              |
|---------------------------------------------|--------------|--------------------------------------------------------------------------------------|
| SAML SSO enabled                            | Off          | Disabled configurations are saved but rejected at the ACS endpoint                   |
| IdP Entity ID                               | –            | Required                                                                             |
| IdP SSO URL                                 | –            | Required. HTTP-Redirect or HTTP-POST; used for SP- and IdP-initiated login           |
| IdP SLO URL                                 | –            | Optional                                                                             |
| IdP X.509 Certificate (PEM)                 | –            | Required. Verifies the assertion signature                                           |
| NameID Format                               | emailAddress | Dropdown                                                                             |
| Require signed Assertions                   | On           |                                                                                      |
| Require signed Response                     | Off          |                                                                                      |
| Email, First name, Last name attribute keys | Blank        | Blank uses the fallbacks: email, mail, givenName, surname and OID or SAML claim URIs |
| Allow IdP signup                            | Off          | Creates unknown emails from allowed domains at first login                           |
| Allowed signup email domains                | –            | Used only when Allow IdP signup is on                                                |
| Default permissions for provisioned users   | app_access   |                                                                                      |

- **After saving (from code):** the page shows the SP Entity ID / Metadata URL, ACS URL and SLS URL, with copy buttons and “Open SP metadata XML”.

- **Buttons:** **Save**, **Test login** and, once saved, a delete option.

![SAML SSO tab](images/46-saml-sso-tab.jpg)

SAML SSO tab

#### OIDC SSO tab

| Setting                                        | Default              | Details                                                                                             |
|------------------------------------------------|----------------------|-----------------------------------------------------------------------------------------------------|
| OIDC login enabled                             | Off                  | When off, the login and callback endpoints return 404                                               |
| Issuer URL                                     | –                    | Required. Read from `{issuer}/.well-known/openid-configuration`; must match the token’s `iss` claim |
| Client ID                                      | –                    | Required                                                                                            |
| Client secret                                  | None                 | Optional: public client with PKCE only. Never shown again after saving                              |
| Scopes                                         | openid email profile | Space-separated; `openid` is required                                                               |
| Check discovery                                | –                    | Tests the issuer                                                                                    |
| Endpoint overrides                             | –                    | Optional: authorization, token, JWKS, userinfo, end-session                                         |
| Subject claim                                  | email                | Or workspace_id, tenant_id or org_id. Then everyone with the same value shares one account          |
| Forwarded query params                         | –                    | Extra parameters passed to the IdP. Protocol parameters can’t be forwarded                          |
| Keep IdP tokens for API calls                  | Off                  | Stores access and refresh tokens, encrypted, per user, so tools can call the IdP’s API              |
| Email, First name, Last name claims            | Blank                | Defaults: email, then preferred_username, then upn; given_name and family_name, then name           |
| Allow IdP signup, domains, default permissions | Off                  | Same as SAML                                                                                        |

#### Embed tab

- **Embed URL:** `/embed/command-center/?org=<slug>`, used as an iframe source or a new tab.

- **Allowed host origins:** pages allowed to frame the command center. Origins only, no path or wildcard; https except localhost. Empty turns embedding off. Changes can take up to a minute.

- **Users** must already exist in the org, matched by `ref_user_id`; others see “no access”.

- **Token sign-in:** the host sends its own SSO token and Personaas calls a verify API with it. A 401 or 403 means not signed in. Default off. Turning it on shows these fields (from code):

  - Verify URL (required, public HTTPS), Method (GET or POST), Timeout (1–10 seconds), Lowercase user id.

  - User id from a response field (e.g. `sub`) or a template such as `{user}@{domain}`.

  - Optional request headers, stored write-only.

- **OIDC id_token sign-in:** checked locally against the OIDC tab, so that tab must be set up first. Existing users only.

- **Removing the configuration (from code):** open command center sessions end within 15 minutes.

![Embed tab: sign-in options](images/47-embed-tab-sign-in-options.jpg)

Embed tab: sign-in options

#### Wallet tab

- **Balances:** Org Thinking Balance and Org API Thinking Balance. Both were Unlimited in preprod.

- **User-Level Quota:** tracks and blocks per user. Default off.

- **Add Credits** and **Add API Credits:** minutes (default 60) and an optional note.

- **Usage history:** one expandable section for thinking minutes and one for API thinking minutes.

![Wallet tab](images/48-wallet-tab.jpg)

Wallet tab

#### Features tab

| Setting                 | Value in preprod                    | Details                                                                                                      |
|-------------------------|-------------------------------------|--------------------------------------------------------------------------------------------------------------|
| File Upload             | On                                  | Users can upload files in chat                                                                               |
| Integrations            | On                                  | Users can connect third-party integrations                                                                   |
| Use SSE for activities  | On                                  | Streams activity events                                                                                      |
| Coach personas          | None                                | Act as meeting coach, get the Live Coach tab and auto-join calendar meetings                                 |
| Meeting coach name      | preprod Coach Persona (placeholder) | Name shown to everyone in the meeting, including guests                                                      |
| Persona Executor        | v1 - local                          | v1 - local, v2 - container sandboxed, v3 - warm-pool                                                         |
| Schedule Executor       | Not set (legacy routing)            | v1 - local or v3 - warm-pool                                                                                 |
| Sensitive Task Executor | v1 - local                          | v1 - local or v3 - warm-pool. On v3, MCP, curl, custom and connected-app tools are removed from the run      |
| Own Runner Pools        | Off, disabled                       | Separate pools for chat/channels/email, API, and schedules. Needs `RUNNER_LANES_ENABLED` and running workers |
| Desktop Capture         | Off                                 | Lets the Buddy desktop app record meetings                                                                   |
| Persona memory recall   | Not set (server default)            | Every turn (added to the prompt) or Tool (the model searches when needed)                                    |
| Cache recall            | Not set                             | On or Off. Every-turn recall only; entries expire after a day; sensitive activities are never cached         |
| Relay webhook URL       | Empty                               | Receives the org’s integration change events by POST. Empty turns relaying off                               |

![Features tab](images/49-features-tab.jpg)

Features tab

![User Signup tab](images/50-user-signup-tab.jpg)

User Signup tab

### Platform Secrets (`/admin/platform-secrets`)

Platform Secrets are secrets and variables shared by every organization. Tools read them as `{{pv.NAME}}` or `self.pv`.

- **Tabs:** Secrets and Variables.

- **List:** columns Name, Exposure, Tools, Overridden (how many orgs override it), Last Updated, Updated By, Actions.

- **Entries seen:** `database_secret_name`, `database_secret_region` and `data_tables`, each exposed to platform tools and scoped to OzDbConnectTool. Also `test-key`, exposed to all tools.

- **New Platform Secret form:**

  - Name, Secret and Description.

  - Exposure: **Platform tools only**, or **All tools, including org custom code**.

  - Tools: optionally limit the secret to specific common tools; empty allows every common tool.

![Platform Secrets list](images/51-platform-secrets-list.jpg)

Platform Secrets list

![New Platform Secret form](images/52-new-platform-secret-form.jpg)

New Platform Secret form

### AgentMail (`/admin/agent-mail`)

AgentMail configures email inboxes that an organization’s agents can send from and receive at.

- **List:** columns Inbox ID, Organization, API Key, Webhook Secret, Status, Actions. Search, Refresh.

- **Add New Inbox form:** Organization, Inbox ID (an email address), AgentMail API Key, Webhook Secret.

&nbsp;

- **Required fields:** Organization, Inbox ID and AgentMail API Key. Webhook Secret is optional and validates incoming webhooks. Button: **Create Configuration**.

![AgentMail configuration](images/53-agentmail-configuration.jpg)

AgentMail configuration

### Support Mode (`/admin/god-mode`)

Support Mode lets a super admin impersonate any user in any organization, for support work.

- **Inputs:** select an organization, then a user. Choose the target application: **User UI** (`/`) or **Admin UI** (`/admin`).

- **Output:** **Generate Login URL (for Incognito)** creates a sign-in link to open in a private window.

- This is a high-privilege feature. It should be covered by audit logging and limited to super admins.

&nbsp;

- **Organization dropdown** shows each org’s member count. The user dropdown stays disabled until an org is chosen. User UI is the default target.

![Support Mode](images/54-support-mode.jpg)

Support Mode

### Slack Apps (`/admin/slack-apps`)

Slack Apps registers Slack apps that the platform owns. It is super-admin only.

- **Setup flow:**

  1.  Create the app in Slack’s own dashboard.

  2.  Register it here with Persona name (pin), Slack App ID, Client ID, Client Secret and Signing Secret.

  3.  Optionally pin a persona to get a dedicated app; leave it blank for the shared generic app.

  4.  Use the **Install link** to give each org its own signed install URL.

- **List:** columns Persona, Slack App ID, Client ID, Status, Actions.

&nbsp;

- **Required fields:** Slack App ID, Client ID, Client Secret and Signing Secret. Both secrets are stored encrypted. The persona name must match exactly.

![Slack Apps](images/55-slack-apps.jpg)

Slack Apps

## Onboarding wizard (`/admin/onboarding`)

The wizard guides a new organization through setup, on a full-width layout without the sidebar. The left panel lists the steps; the right panel shows the current step, with previous and next arrows.

| Step                          | Description on screen                                                  |
|-------------------------------|------------------------------------------------------------------------|
| Persona                       | Design role-based AI personas tailored to different tasks              |
| Persona › Task                | Create structured tasks to guide your AI in executing specific actions |
| Persona › Agent               | Combine LLMs and tools to build intelligent AI agents                  |
| Persona › Tool                | Add tools and integrations to extend your AI’s capabilities            |
| LLMs                          | Create and customize your language model for your workspace            |
| User Creation & Access Manage | Control user roles and permissions to manage workspace access securely |
| Integration                   | Connect your favourite services to unlock seamless automation          |

The Persona step lists existing personas (Persona, Category, Tasks, Status, Actions) with **Create Persona**. Later steps were not opened.

![Onboarding wizard, Persona step](images/56-onboarding-wizard-persona-step.jpg)

Onboarding wizard, Persona step

## Review notes and limitations

The first version was built from the live UAT console on 21 Dec 2026 and this update on 23 Dec 2026, both without changing anything. No record was created, edited or deleted, and no setting was saved.

- **Org context:** the 23 Dec update was read entirely in **preprod**, as the super admin ozoneuat. Some 21 Dec examples came from **voc_testing**. Counts and records differ by org.

- **Not exercised, because it would create or change data:** saving any form, AI generation, test runs, Test Connection, Run this task, Build With Persona, Redeploy, Generate Login URL, import and export, and every delete or restore.

- **Not visible in preprod:** detail pages for knowledge bases, storages and tickets, stored memories, MCP and Custom tool detail pages, task templates, and lists with no rows. Their descriptions are marked “from code”.

- **Other gaps:** only two of the common tools’ Configure dialogs were opened (SMTPTool and MailChimp). Onboarding steps after Persona, and the user-facing app at `/`, were not reviewed.

- **Backend:** request and response bodies, database schema, job queues and server-side permission checks can’t be seen from the admin UI. A faithful rebuild also needs the backend’s OpenAPI file or source code.

&nbsp;

- **Memory URL:** the memory group’s URL slug is spelled `org_inteligence`; this looks like a typo.

- **Possible follow-ups:**

  - A tested permission matrix, by signing in as each role.

  - Request and response schemas for the endpoints in Appendix B.

### Issues noticed in UAT

- **Autofill in the Add LLM form:** Chrome filled the saved console login into Model Name and API Key. Set autocomplete to off, or “new-password”, on those fields.

- **Dashboard shows zero:** December showed 0 activities and 0 minutes, while Activities listed 10 in December, one of them with 2.27 thinking minutes.

- **Member counts differ:** preprod shows 5 members in the Organizations list and Support Mode, 10 on the organization page and 11 on the Users page. One of the 11 is a service account.

- **Stray entry in the tool picker:** `__pycache__` appears as a tool in the Platform Secrets form.

- **Agent dates:** the agent page showed “Created a few seconds ago” for an older agent.

- **Import Personas button** also appears on the User Signup tab, where it doesn’t belong.

- **Profile** menu item did nothing visible.

- **Hours field:** “Every X hours” starts at 30, carried over from minutes.

- **SLA page:** `/admin/sla` is defined as a route but opens the Dashboard.

## Appendix A: Page routes

All routes sit under `/admin`.

| Area            | Routes                                                                                                                                                                        |
|-----------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Sign-in         | `/login`, `/oauth/:provider/callback`, `/onboarding`                                                                                                                          |
| Personas        | `/personas`, `/personas/:id`, `/personas/:personaId/dashboards/:id/history`                                                                                                   |
| Tasks           | `/tasks`, `/tasks/:id`, `/tasks/:id/versions`                                                                                                                                 |
| Agents          | `/agents`, `/agents/:id`, `/agents/:id/versions`                                                                                                                              |
| Tools           | `/tools`, `/tools/python/:id/history`, `/tools/mcp/:id/history`, `/tools/curl/:id/history`, `/tools/custom/new`, `/tools/custom/:id`, `/tools/custom/:id/history`             |
| Models and runs | `/llms`, `/activities`, `/activities/:id`, `/schedules`                                                                                                                       |
| Service         | `/notifications`, `/alerts`, `/integrations`, `/training`, `/sla`                                                                                                             |
| Support         | `/support-tickets`, `/support-tickets/:id`, `/support-tickets/chat`, `/support-tickets/:ticketId/chat`                                                                        |
| Data            | `/knowledge-bases`, `/knowledge-bases/:id`, `/impressions`, `/impressions/new`, `/impressions/:id`, `/storages`, `/storages/:id`, `/storages/:id/collections/:collectionName` |
| Memory          | `/memory`, `/memory/requests`, `/memory/audit`, `/memory/:groupId`                                                                                                            |
| Access          | `/users`, `/users/:id`, `/api-keys`, `/secrets-variables`                                                                                                                     |
| Administration  | `/organizations`, `/organizations/:id`, `/platform-secrets`, `/agent-mail`, `/god-mode`, `/slack-apps`                                                                        |

## Appendix B: API endpoints used by the console

These were read from the front-end code (from code) and were not called or tested. Paths follow the base `/api`, so `/v1/llm/` is `/api/v1/llm/`. `{id}` stands for any path parameter. Request and response bodies are not included.

| Area                             | Method             | Path                                                |
|----------------------------------|--------------------|-----------------------------------------------------|
| Activities                       | POST               | `/v1/activity/`                                     |
| Activities                       | GET                | `/v1/activity/{id}`                                 |
| Activities                       | GET                | `/v1/activity/{id}/conversations`                   |
| Activities                       | POST               | `/v1/activity/{id}/kill`                            |
| Activities                       | GET                | `/v1/activity/{id}/logs`                            |
| Activities                       | GET                | `/v1/activity/{id}/logs/manifest`                   |
| Activities                       | GET                | `/v1/activity/{id}/messages`                        |
| Activities                       | PUT                | `/v1/activity/{id}/name`                            |
| Activities                       | GET                | `/v1/artifacts/{id}/file/{id}/signed-url`           |
| Persona and lite-task cache      | POST               | `/v3/activity/persona/{id}/cache/refresh`           |
| Persona and lite-task cache      | GET                | `/v3/activity/persona/{id}/cache/status`            |
| Persona and lite-task cache      | POST               | `/v3/activity/task/{id}/lite-cache/refresh`         |
| Persona and lite-task cache      | GET                | `/v3/activity/task/{id}/lite-cache/status`          |
| Agents                           | GET, POST          | `/v1/agents/`                                       |
| Agents                           | GET                | `/v1/agents/combined`                               |
| Agents                           | GET, PUT, DELETE   | `/v1/agents/{id}`                                   |
| Agents                           | POST               | `/v1/agents/{id}/test`                              |
| Agents                           | GET                | `/v1/agents/{id}/versions`                          |
| Agents                           | GET                | `/v1/agents/{id}/versions/{id}`                     |
| Agents                           | POST               | `/v1/agents/{id}/versions/{id}/restore`             |
| AI generation                    | POST               | `/v1/ai/create-persona-complete`                    |
| AI generation                    | POST               | `/v1/ai/create-persona-with-knowledge-base`         |
| AI generation                    | POST               | `/v1/ai/generate-agent`                             |
| AI generation                    | POST               | `/v1/ai/generate-persona`                           |
| AI generation                    | POST               | `/v1/ai/generate-python-tool`                       |
| AI generation                    | POST               | `/v1/ai/generate-task`                              |
| AI generation                    | POST               | `/v1/ai/rephrase-instructions`                      |
| Alerts                           | PUT                | `/v1/org-alerts/me/alerts-enabled`                  |
| Alerts                           | GET, PUT           | `/v1/org-alerts/me/thresholds`                      |
| API keys                         | GET, POST          | `/v1/api-keys/`                                     |
| API keys                         | GET, PUT, DELETE   | `/v1/api-keys/{id}`                                 |
| API keys                         | POST               | `/v1/api-keys/{id}/extend`                          |
| API keys                         | POST               | `/v1/api-keys/{id}/revoke`                          |
| Auth                             | POST               | `/v1/auth/jwt/login`                                |
| Auth                             | POST               | `/v1/auth/jwt/logout`                               |
| Auth                             | GET                | `/v1/auth/me`                                       |
| Auth                             | GET                | `/v1/auth/oauth/google`                             |
| Auth                             | POST               | `/v1/auth/oauth/google/callback`                    |
| Auth                             | GET                | `/v1/auth/oauth/microsoft`                          |
| Auth                             | POST               | `/v1/auth/oauth/microsoft/callback`                 |
| OAuth instances                  | GET, POST          | `/v1/auth/{id}/instances`                           |
| OAuth instances                  | DELETE             | `/v1/auth/{id}/instances/{id}`                      |
| OAuth instances                  | GET                | `/v1/auth/{id}/scope-options`                       |
| OAuth instances                  | GET                | `/v1/auth/{id}/scope-presets`                       |
| Custom dashboards                | GET, POST          | `/v1/dashboards/`                                   |
| Custom dashboards                | GET, PUT, DELETE   | `/v1/dashboards/{id}`                               |
| Custom dashboards                | GET                | `/v1/dashboards/{id}/versions`                      |
| Custom dashboards                | GET                | `/v1/dashboards/{id}/versions/{id}`                 |
| Custom dashboards                | POST               | `/v1/dashboards/{id}/versions/{id}/restore`         |
| Dashboard metrics                | GET                | `/v1/metrics/org`                                   |
| Environment variables (org)      | GET, POST          | `/v1/environment-variables/`                        |
| Environment variables (org)      | GET                | `/v1/environment-variables/platform`                |
| Environment variables (org)      | GET, PUT, DELETE   | `/v1/environment-variables/{id}`                    |
| Environment variables (platform) | GET, POST          | `/v1/global-environment-variables/`                 |
| Environment variables (platform) | GET                | `/v1/global-environment-variables/override-counts`  |
| Environment variables (platform) | GET                | `/v1/global-environment-variables/tools`            |
| Environment variables (platform) | PUT, DELETE        | `/v1/global-environment-variables/{id}`             |
| Impressions                      | POST               | `/v1/impressions/`                                  |
| Impressions                      | GET                | `/v1/impressions/persona/{id}/user/{id}`            |
| Impressions                      | GET, PUT, DELETE   | `/v1/impressions/{id}`                              |
| Impressions                      | POST               | `/v1/impressions/{id}/facts`                        |
| Impressions                      | PUT, DELETE        | `/v1/impressions/{id}/facts/{id}`                   |
| Integrations                     | GET                | `/v1/integrations/all`                              |
| Integrations                     | GET                | `/v1/integrations/available`                        |
| Integrations                     | GET, PUT           | `/v1/integrations/org-config`                       |
| Integrations                     | POST               | `/v1/integrations/{id}/enable`                      |
| Integrations                     | POST               | `/v1/integrations/{id}/disable`                     |
| Knowledge bases                  | GET                | `/v1/knowledge_bases/`                              |
| Knowledge bases                  | POST, PUT, DELETE  | `/v1/knowledge_bases/{id}`                          |
| Knowledge bases                  | POST               | `/v1/knowledge_bases/{id}/add_files`                |
| Knowledge bases                  | POST               | `/v1/knowledge_bases/{id}/add_from_website`         |
| Knowledge bases                  | POST               | `/v1/knowledge_bases/{id}/create_from_website`      |
| Knowledge bases                  | GET                | `/v1/knowledge_bases/{id}/list_documents`           |
| Knowledge bases                  | DELETE             | `/v1/knowledge_bases/{id}/delete_document/{id}`     |
| KPIs                             | POST               | `/v1/kpis/generate`                                 |
| KPIs                             | GET                | `/v1/kpis/personas/{id}/metrics`                    |
| KPIs                             | GET, POST          | `/v1/personas/{id}/kpis`                            |
| KPIs                             | PUT, DELETE        | `/v1/personas/{id}/kpis/{id}`                       |
| LLMs                             | GET, POST          | `/v1/llm/`                                          |
| LLMs                             | GET, PUT, DELETE   | `/v1/llm/{id}`                                      |
| LLMs                             | POST               | `/v1/llm/{id}/set-default`                          |
| LLMs                             | POST               | `/v1/llm/{id}/set-lite-default`                     |
| LLMs                             | GET                | `/v1/llm/model-costs/{id}/{id}`                     |
| LLMs                             | GET                | `/v1/llm/providers`                                 |
| LLMs                             | POST               | `/v1/llm/test-connection`                           |
| LLMs                             | GET                | `/v1/availablellm`                                  |
| LLMs                             | GET                | `/v1/availablellm-costs`                            |
| Memory                           | GET                | `/v1/memory/org`                                    |
| Memory                           | GET                | `/v1/memory/persona/{id}`                           |
| Memory                           | GET                | `/v1/memory/task/{id}`                              |
| Memory                           | GET                | `/v1/memory/search`                                 |
| Memory                           | GET                | `/v1/memory/stats`                                  |
| Memory                           | DELETE             | `/v1/memory/{id}/{id}`                              |
| Persona memory                   | GET                | `/v1/persona-memory/admin/usage`                    |
| Persona memory                   | GET                | `/v1/persona-memory/audit`                          |
| Persona memory                   | GET                | `/v1/persona-memory/capabilities`                   |
| Persona memory                   | POST               | `/v1/persona-memory/requests/{id}/reject`           |
| Persona memory                   | GET, PUT, DELETE   | `/v1/persona-memory/sources/{id}`                   |
| Persona memory                   | POST               | `/v1/persona-memory/sources/{id}/retry`             |
| Persona memory                   | POST               | `/v1/persona-memory/{id}/explore`                   |
| Persona memory                   | GET                | `/v1/persona-memory/{id}/shared/{id}/history`       |
| Persona memory                   | GET                | `/v1/persona-memory/{id}/sources`                   |
| Metabase export                  | GET                | `/v1/metabase/check-table-data`                     |
| Metabase export                  | POST               | `/v1/metabase/delete-collections`                   |
| Metabase export                  | POST               | `/v1/metabase/download-previous-day-collections`    |
| Metabase export                  | POST               | `/v1/metabase/download-previous-day-events`         |
| Metabase export                  | GET                | `/v1/metabase/export-progress/{id}`                 |
| Metabase export                  | POST               | `/v1/metabase/export-table`                         |
| Metabase export                  | GET                | `/v1/metabase/files`                                |
| Metabase export                  | GET, DELETE        | `/v1/metabase/files/{id}`                           |
| Metabase export                  | GET                | `/v1/metabase/tables`                               |
| Notifications                    | GET, DELETE        | `/v1/notifications/`                                |
| Notifications                    | PUT, DELETE        | `/v1/notifications/{id}`                            |
| Notifications                    | PUT                | `/v1/notifications/mark-all-read`                   |
| Notifications                    | GET                | `/v1/notifications/poll`                            |
| Notifications                    | POST               | `/v1/notifications/send`                            |
| Notifications                    | GET                | `/v1/notifications/unread-count`                    |
| Notifications                    | GET                | `/v1/notifications/admin/all`                       |
| Notifications                    | GET                | `/v1/notifications/admin/types`                     |
| Notifications                    | DELETE             | `/v1/notifications/admin/{id}`                      |
| Notifications                    | GET                | `/v1/device-tokens/`                                |
| Notifications                    | POST               | `/v1/device-tokens/send`                            |
| Notifications                    | DELETE             | `/v1/device-tokens/{id}`                            |
| Organizations                    | GET, POST          | `/v1/organizations/`                                |
| Organizations                    | GET, PUT, DELETE   | `/v1/organizations/{id}`                            |
| Organizations                    | GET                | `/v1/organizations/{id}/llms`                       |
| Organizations                    | GET, POST          | `/v1/organizations/{id}/members`                    |
| Organizations                    | DELETE             | `/v1/organizations/{id}/members/{id}`               |
| Organizations                    | POST               | `/v1/organizations/{id}/members/{id}/enable`        |
| Organizations                    | POST               | `/v1/organizations/{id}/members/{id}/disable`       |
| Organizations                    | GET                | `/v1/organizations/{id}/personas`                   |
| Organizations                    | GET                | `/v1/organizations/{id}/runner-pools`               |
| Organizations                    | POST               | `/v1/organizations/copy-llms`                       |
| Organizations                    | POST               | `/v1/organizations/copy-personas`                   |
| Organizations                    | POST               | `/v1/organizations/transfer`                        |
| Organizations                    | POST               | `/v1/organizations/impersonate`                     |
| Organizations                    | GET                | `/v1/organizations/me/active`                       |
| Organizations                    | GET                | `/v1/organizations/me/organizations`                |
| Organizations                    | POST               | `/v1/organizations/me/switch`                       |
| Organization SSO and embed       | GET, PUT, DELETE   | `/v1/admin/orgs/{id}/saml-config`                   |
| Organization SSO and embed       | GET, PUT, DELETE   | `/v1/admin/orgs/{id}/oidc-config`                   |
| Organization SSO and embed       | POST               | `/v1/admin/orgs/{id}/oidc-config/discover`          |
| Organization SSO and embed       | GET, PUT, DELETE   | `/v1/admin/orgs/{id}/embed-config`                  |
| Organization SSO and embed       | POST               | `/v1/admin/orgs/{id}/embed-config/test-token`       |
| Personas                         | GET, POST          | `/v1/personas/`                                     |
| Personas                         | GET                | `/v1/personas/combined`                             |
| Personas                         | POST               | `/v1/personas/upload-image`                         |
| Personas                         | GET, PUT, DELETE   | `/v1/personas/{id}`                                 |
| Personas                         | POST               | `/v1/personas/{id}/assign-users`                    |
| Personas                         | GET                | `/v1/personas/{id}/assigned-users`                  |
| Personas                         | DELETE             | `/v1/personas/{id}/unassign-user/{id}`              |
| Personas                         | PATCH              | `/v1/personas/{id}/assignment/{id}/tasks`           |
| Personas                         | PATCH              | `/v1/personas/{id}/draft`                           |
| Personas                         | PATCH              | `/v1/personas/{id}/publish`                         |
| Personas                         | PATCH              | `/v1/personas/{id}/share`                           |
| Personas                         | PATCH              | `/v1/personas/{id}/toggle-active`                   |
| Personas                         | PATCH              | `/v1/personas/{id}/toggle-standalone`               |
| Personas                         | POST               | `/v1/personas/{id}/generate-avatar`                 |
| Personas                         | DELETE             | `/v1/personas/{id}/image`                           |
| Personas                         | GET                | `/v1/personas/{id}/plg-publication`                 |
| Personas                         | POST               | `/v1/personas/{id}/publish-to-plg`                  |
| Personas                         | GET, PUT, DELETE   | `/v1/personas/{id}/subdomain`                       |
| Personas                         | GET                | `/v1/personas/{id}/subdomain/available`             |
| Personas                         | POST               | `/v1/import_export/personas/import`                 |
| Schedules                        | GET, POST          | `/v1/admin/schedules/`                              |
| Schedules                        | PUT, DELETE        | `/v1/admin/schedules/{id}`                          |
| Schedules                        | GET                | `/v1/admin/schedules/audience-preview`              |
| Schedules                        | GET                | `/v1/admin/schedules/eligible-users`                |
| Schedules                        | GET                | `/v1/admin/schedules/user-schedules`                |
| Schedules                        | PATCH, DELETE      | `/v1/admin/schedules/user-schedules/{id}`           |
| Service accounts                 | GET, POST          | `/v1/service-accounts/`                             |
| Service accounts                 | PATCH, DELETE      | `/v1/service-accounts/{id}`                         |
| Service accounts                 | POST               | `/v1/service-accounts/{id}/enable`                  |
| Service accounts                 | POST               | `/v1/service-accounts/{id}/disable`                 |
| Storages                         | GET, POST          | `/v1/storages/`                                     |
| Storages                         | GET                | `/v1/storages/dropdown`                             |
| Storages                         | GET, PUT, DELETE   | `/v1/storages/{id}`                                 |
| Storages                         | POST               | `/v1/storages/{id}/query`                           |
| Storages                         | GET, POST          | `/v1/storages/{id}/tables`                          |
| Storages                         | GET, DELETE        | `/v1/storages/{id}/tables/{id}`                     |
| Storages                         | POST               | `/v1/storages/{id}/tables/{id}/fields`              |
| Storages                         | DELETE             | `/v1/storages/{id}/tables/{id}/fields/{id}`         |
| Storages                         | POST               | `/v1/storages/{id}/tables/{id}/query`               |
| Storages                         | GET, POST          | `/v1/storages/{id}/tables/{id}/records`             |
| Storages                         | GET, PATCH, DELETE | `/v1/storages/{id}/tables/{id}/records/{id}`        |
| Suggestive actions               | POST               | `/v1/suggestive-actions/`                           |
| Suggestive actions               | GET, PUT, DELETE   | `/v1/suggestive-actions/{id}`                       |
| Suggestive actions               | POST               | `/v1/suggestive-actions/{id}/toggle`                |
| Support tickets                  | GET, POST          | `/v1/support/tickets`                               |
| Support tickets                  | GET                | `/v1/support/tickets/{id}`                          |
| Support tickets                  | POST               | `/v1/support/tickets/{id}/work`                     |
| Support tickets                  | POST               | `/v1/support/tickets/{id}/escalate`                 |
| Support tickets                  | POST               | `/v1/support/tickets/{id}/resolve`                  |
| Support tickets                  | GET                | `/v1/support/activity/{id}/tickets`                 |
| Task memories                    | GET                | `/v1/task-memories/my`                              |
| Task memories                    | GET                | `/v1/task-memories/persona/{id}/task/{id}`          |
| Task memories                    | GET, PUT, DELETE   | `/v1/task-memories/{id}`                            |
| Task memories                    | POST               | `/v1/task-memories/{id}/facts`                      |
| Task memories                    | PUT, DELETE        | `/v1/task-memories/{id}/facts/{id}`                 |
| Task memories                    | POST               | `/v1/task-memories/{id}/preferences`                |
| Task memories                    | PUT, DELETE        | `/v1/task-memories/{id}/preferences/{id}`           |
| Task templates                   | GET, POST          | `/v1/task-templates/`                               |
| Task templates                   | POST               | `/v1/task-templates/from-task/{id}`                 |
| Task templates                   | GET, PUT, DELETE   | `/v1/task-templates/{id}`                           |
| Task templates                   | POST               | `/v1/task-templates/{id}/use`                       |
| Tasks                            | GET, POST          | `/v1/tasks/`                                        |
| Tasks                            | GET                | `/v1/tasks/common`                                  |
| Tasks                            | GET, PUT, DELETE   | `/v1/tasks/{id}`                                    |
| Tasks                            | POST               | `/v1/tasks/{id}/convert-to-agent`                   |
| Tasks                            | GET                | `/v1/tasks/{id}/versions`                           |
| Tasks                            | GET                | `/v1/tasks/{id}/versions/{id}`                      |
| Tasks                            | POST               | `/v1/tasks/{id}/versions/{id}/restore`              |
| Common tools                     | GET, PUT           | `/v1/tools/common/{id}/config`                      |
| Common tools                     | GET                | `/v1/tools/common/{id}/config-schema`               |
| Common tools                     | GET                | `/v1/tools/common/{id}/functions`                   |
| Common tools                     | GET                | `/v1/tools/common/{id}/markdown`                    |
| Python tools                     | GET, POST          | `/v1/tools/python`                                  |
| Python tools                     | GET, PUT, DELETE   | `/v1/tools/python/{id}`                             |
| Python tools                     | GET                | `/v1/tools/python/{id}/functions`                   |
| Python tools                     | GET                | `/v1/tools/python/{id}/versions`                    |
| Python tools                     | GET                | `/v1/tools/python/{id}/versions/{id}`               |
| Python tools                     | POST               | `/v1/tools/python/{id}/versions/{id}/restore`       |
| Python tools                     | POST               | `/v1/python-tools/call`                             |
| Python tools                     | GET                | `/v1/python-tools/info/{id}`                        |
| MCP tools                        | GET, POST          | `/v1/tools/mcp`                                     |
| MCP tools                        | GET                | `/v1/tools/mcp/oauth-providers`                     |
| MCP tools                        | PUT, DELETE        | `/v1/tools/mcp/{id}`                                |
| MCP tools                        | GET                | `/v1/tools/mcp/{id}/versions`                       |
| MCP tools                        | POST               | `/v1/tools/mcp/{id}/versions/{id}/restore`          |
| Custom tools                     | GET, POST          | `/v1/tools/custom`                                  |
| Custom tools                     | GET, PUT, DELETE   | `/v1/tools/custom/{id}`                             |
| Custom tools                     | GET                | `/v1/tools/custom/{id}/files`                       |
| Custom tools                     | GET, PUT, DELETE   | `/v1/tools/custom/{id}/files/content`               |
| Custom tools                     | POST               | `/v1/tools/custom/{id}/files/rename`                |
| Custom tools                     | GET                | `/v1/tools/custom/{id}/versions`                    |
| Custom tools                     | GET                | `/v1/tools/custom/{id}/versions/{id}/files`         |
| Custom tools                     | GET                | `/v1/tools/custom/{id}/versions/{id}/files/content` |
| Custom tools                     | POST               | `/v1/tools/custom/{id}/versions/{id}/restore`       |
| Custom tools                     | POST               | `/v1/custom-tools/call`                             |
| Custom tools                     | GET                | `/v1/custom-tools/info/{id}`                        |
| Curl tools                       | GET, POST          | `/v1/tools/curl`                                    |
| Curl tools                       | PUT, DELETE        | `/v1/tools/curl/{id}`                               |
| Curl tools                       | GET                | `/v1/tools/curl/{id}/versions`                      |
| Curl tools                       | POST               | `/v1/tools/curl/{id}/versions/{id}/restore`         |
| Training                         | GET                | `/v1/training/personas`                             |
| Training                         | GET                | `/v1/training/personas/{id}/activities`             |
| Training                         | GET                | `/v1/training/activities/{id}/full`                 |
| Training                         | POST               | `/v1/training/analyze`                              |
| Training                         | GET, POST          | `/v1/training/examples`                             |
| Training                         | DELETE             | `/v1/training/examples/{id}`                        |
| Training                         | DELETE             | `/v1/training/examples/{id}/embedding`              |
| Training                         | POST               | `/v1/training/examples/push-to-milvus`              |
| Training                         | GET                | `/v1/training/milvus/stats`                         |
| Training                         | POST               | `/v1/training/search`                               |
| Training                         | POST               | `/v1/training/sessions`                             |
| Training                         | GET                | `/v1/training/stats`                                |
| Users                            | GET                | `/v1/users/`                                        |
| Users                            | GET                | `/v1/users/all`                                     |
| Users                            | GET                | `/v1/users/unassigned`                              |
| Users                            | GET, PUT, DELETE   | `/v1/users/{id}`                                    |
| Users                            | POST               | `/v1/users/{id}/enable`                             |
| Users                            | POST               | `/v1/users/{id}/disable`                            |
| Users                            | GET                | `/v1/users/{id}/personas`                           |
| Users                            | POST               | `/v1/users/{id}/resend-invitation`                  |
| Users                            | POST               | `/v1/users/{id}/send-password-reset`                |
| Users                            | POST               | `/v1/users/org-user`                                |
| Users                            | POST               | `/v1/users/org-user/activated`                      |
| Users                            | POST               | `/v1/users/bulk-org-users`                          |
| Users                            | POST               | `/v1/users/super-admin-user`                        |
| Wallet and consumption           | GET                | `/v1/consumption/org/{id}`                          |
| Wallet and consumption           | POST               | `/v1/consumption/org/{id}/credits`                  |
| Wallet and consumption           | GET                | `/v1/consumption/org/{id}/transactions`             |
| Wallet and consumption           | POST               | `/v1/consumption/org/{id}/api-credits`              |
| Wallet and consumption           | GET                | `/v1/consumption/org/{id}/api-transactions`         |
| Wallet and consumption           | GET                | `/v1/consumption/users/{id}`                        |
| Wallet and consumption           | POST               | `/v1/consumption/users/{id}/credits`                |
| Wallet and consumption           | GET                | `/v1/consumption/users/{id}/transactions`           |
| Other                            | POST               | `/v1/wishlist`                                      |

**Method not determined.** These paths also appear in the code: `/v1/activity/{id}/stream`, `/v1/agentmail/configs`, `/v1/departments`, `/v1/import_export/personas/export`, `/v1/memory/groups`, `/v1/memory/groups/{id}/settings`, `/v1/messages/activity/{id}`, `/v1/persona-memory/requests`, `/v1/slack/apps`, `/v1/slack/install/link`, `/v1/tools/common`, `/v1/tools/mcp/test`, `/v1/auth/oidc/{id}/login` and `/v1/auth/saml/{id}/login`.

## Appendix C: Roles

| Role             | Description shown in the console                                           |
|------------------|----------------------------------------------------------------------------|
| App Access       | Basic end-user access (own data only). Given to every user automatically   |
| Builder          | Builds the AI Workspace (personas, agents, tools, tasks, LLMs) and secrets |
| Support          | Works support tickets; sees a ticket’s activity only                       |
| Department Admin | Full admin scoped to their departments                                     |
| Account Admin    | Account owner: users, secrets, billing, analytics                          |
| Org Admin        | Full in-org superset (being phased out)                                    |
| Super Admin      | Platform super administrator; sees the Administration group                |

The sidebar is built from the user’s roles. An API key can only hold roles its subject already has, and Super Admin isn’t offered for keys. Enforcement for each role was not tested.

## Appendix D: Option lists

### Built-in dashboard tabs (50)

Calendar, Persona Matrix, My Board, Work Board, Sales Pipeline, Sales Tracker, Coach Dashboard, Coach Meetings, Coach Skills, Admin Loan, Recovery Agent, Summary, Conversion Funnel, Conversion Analytics, Payments, Acquisition, Activation, Engagement, Monetization, Retention, Core Business, Acquisition Funnel, Activation Funnel, Monetization Funnel, Retention Funnel, Segment Analysis, Geographic, Feature Adoption, MER, CII Audit Project, CII Site Measurements, Mailbox, Files, Blocks, Support, Lead Admin, Lead Agent, Insurance Ops Admin, Insurance Ops Agent, Admin Collection (Credila), Recovery Agent (Credila), Call 360 Analytics (CXI Pulse), Business Dashboard (CXI Pulse), Credila VoC (CXI Pulse), POC Desk (Dept Accounts), My POCs (Dept Accounts), Front Desk (Luxe Salon), Front Desk (Maple Dental), Intake (Carter Reyes), Reservations (Harbor House).

### Custom dashboard tab icons

The first options are Dashboard, Grid, Bar chart, Line chart, Pie chart, Network, Trending, Gauge, Activity and Target. The list continues; the rest weren’t captured.

## Appendix E: Validation and confirmation messages

Collected from the front-end code (from code). Simple “Please enter \<field\>” messages are left out.

| Area                                                 | Rule or message                                                                                                      |
|------------------------------------------------------|----------------------------------------------------------------------------------------------------------------------|
| Names (secrets, variables)                           | Must start with a letter or underscore, and contain only letters, numbers, underscores, or hyphens                   |
| Custom tool name                                     | Must start with a letter, lowercase/numbers/underscores only                                                         |
| Knowledge base                                       | Name must be at least 3 characters; letters, numbers, underscores and hyphens only. Description 10 to 500 characters |
| Users                                                | Username at least 3 characters; a valid email address; password at least 8 characters                                |
| Agent tool call limit                                | Enter a whole number from 1 to 50                                                                                    |
| Python tool                                          | Description must be at least 10 characters                                                                           |
| API key extension                                    | Must be at least 1 day                                                                                               |
| JSON fields                                          | Invalid JSON format                                                                                                  |
| Remove user from org                                 | They lose access here but remain in other organizations. Their private persona memory will also be deleted           |
| Delete user                                          | Their private persona memory will also be deleted                                                                    |
| Restore version                                      | This will create a new version with the current state before restoring                                               |
| Delete storage                                       | This will delete all tables and data within it                                                                       |
| Clear OIDC client secret                             | The IdP must then allow a public client with PKCE                                                                    |
| Delete agent, task, persona, knowledge base, API key | This action cannot be undone                                                                                         |

## Appendix F: Rebuild guide

This is a suggested order and data model, inferred from the screens. It is not taken from the backend.

### Suggested build order

1.  Shell, sign-in, roles, organization switcher and per-org data separation.

2.  Users, service accounts, API keys, secrets and platform secrets.

3.  LLM registry with encrypted keys and Test Connection.

4.  Tools: common, Python, MCP, custom, with versioning.

5.  Agents, then tasks (agentic, lite, step-by-step, standard), then personas.

6.  Activity runtime with streaming, logs, artifacts, token and thinking-minute metering.

7.  Schedules, notifications, alerts and wallet.

8.  Knowledge bases, impressions, storages, memory and training.

9.  Integrations, AgentMail, Slack, SSO, embed and Support Mode.

### Main entities and how they relate

| Entity       | Relationships                                                                                                             |
|--------------|---------------------------------------------------------------------------------------------------------------------------|
| Organization | Owns users (through membership), personas, agents, tools, LLMs, secrets, wallet, feature settings, SSO and embed settings |
| User         | Belongs to one or more organizations; has a department, designation and roles; is assigned personas                       |
| Persona      | Belongs to a department or is shared; has tasks, knowledge bases, KPIs, dashboards, schedules and assigned users          |
| Task         | Belongs to a persona; uses one LLM; has agents, tools, suggestive actions, a memory group and versions                    |
| Agent        | Uses one LLM and many tools; has versions                                                                                 |
| Tool         | Common, Python, MCP or custom; has configuration, functions and versions                                                  |
| Activity     | Belongs to a user, persona and task; has messages, artifacts, feedback, tickets, logs and usage                           |
| Schedule     | Links a persona and task to an audience and timing                                                                        |
| Impression   | One per persona and user; has facts                                                                                       |
| Memory group | Shared by tasks; has facts and extraction settings                                                                        |
| API key      | Acts as a user or service account                                                                                         |
