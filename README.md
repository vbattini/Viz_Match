# Power BI Midscene + Playwright + FastAPI

The repository contains a FastAPI backend and a standalone Midscene/Playwright
integration for extracting Power BI DOM features. See
[integration/README.md](integration/README.md) for installation,
authentication, and usage.

Start the backend from the repository root:

```powershell
Set-Location "C:\Users\VijayBattini\Pictures\test3"
python -m pip install -r ".\integration\requirements.txt"
Set-Location ".\integration"
npm install
npx playwright install chromium
Set-Location ".."
$env:POWERBI_STORAGE_STATE = (Join-Path (Get-Location) "auth.json")
python -m uvicorn api:app --app-dir ".\integration" --host 127.0.0.1 --port 8090
```

Open <http://127.0.0.1:8090>.

The reusable two-dashboard scenario is defined in
[integration/scenario_generation.yml](integration/scenario_generation.yml).
The UI can load or run that YAML file, while custom UI submissions remain
supported.

Generated exports, reports, logs, and browser artifacts are retained for
reference. Authentication state files are private and must not be committed.

## Purpose and boundaries

This is a local QA application for comparing a Base Power BI report with a
Compare report. It discovers pages and visible report features, generates
page-specific test plans, executes approved browser interactions, and produces
traceable comparison evidence.

The visual workflow checks what is rendered and exposed in the browser: visual
presence and structure, headers, filters, interaction states, and screenshots.
It is not a full semantic-model or dataset export. The **Values** requirement
captures visible table or matrix text only. A separate, optional hierarchy
export uses Power BI's **Data with current layout** command for the final
expanded state; exported rows can extend beyond what is visible on screen.

## Architecture

```mermaid
flowchart LR
  user[QA analyst] --> ui[Browser UI<br/>HTML, CSS, JavaScript]
  ui --> api[FastAPI<br/>port 8090]
  api -->|internal HTTP| worker[Node.js Playwright worker<br/>port 8091]
  api --> ai[Google ADK scenario generator<br/>Vertex AI]
  ai -->|validated page plans| worker
  worker --> pw[Playwright contexts]
  pw --> base[Base Power BI report]
  pw --> compare[Compare Power BI report]
  base --> evidence[DOM, screenshots,<br/>workflow evidence]
  compare --> evidence
  evidence --> reports[Python comparison and report builders]
  reports --> files[JSON, XLSX, DOCX,<br/>optional hierarchy export ZIP]
```

### Component responsibilities

| Layer | Responsibility | Main implementation |
| --- | --- | --- |
| User interface | Collect Base/Compare URLs, requirements, workflow phases, optional filter plans, and report-link metadata; display progress and download artifacts. | `integration/public/index.html`, `app.js`, `styles.css` |
| API and orchestration | Validate requests, serve the UI, start/monitor the local Node worker, forward extraction requests, call scenario generation, and return report artifacts. | `integration/api.py` |
| Scenario generation | Use live report inventory and user requirements to create structured, page-specific YAML/JSON plans; validate them and allow bounded repair. | `integration/scenario_llm.py` |
| Browser worker | Run Playwright against authenticated Power BI reports, discover pages, capture DOM/screenshots, execute allowlisted actions, and save run evidence. | `integration/server.mjs` |
| Workflow logic | Implement rendering waits, slicer operations, drill/expand behavior, filter plans, and final hierarchy export. | `integration/scenario_workflow.mjs` and supporting modules |
| Safety contract | Define valid requirements, phases, actions, targets, and required evidence; reject out-of-plan or unsafe continuations. | `integration/scenario_contract.json`, `scenario_watchdog.mjs` |
| Comparison and reports | Compare captured evidence and generate the validation workbook, DOCX, comparison JSON, and optional export archive. | `integration/report.py`, `integration/docx_report.py` |
| AI-assisted analysis skills | Provide reusable screenshot extraction, visual classification, and comparison guidance. These are not runtime browser agents. | `.github/skills/` |

The FastAPI application listens on `127.0.0.1:8090` by default and starts
`server.mjs` as a local worker on `127.0.0.1:8091`. The worker runs browser
actions; the Google ADK/Vertex AI agent proposes test plans but does not directly
control the browser. Playwright executes only validated, allowlisted actions.
Midscene is optional for clearing selected slicers; Playwright handles DOM
extraction and the other supported report interactions.

## End-to-end flow

1. **Configure the comparison.** Enter or paste two Power BI report URLs in the
   worksheet, with Base first and Compare second. **Catch links** can resolve
   report URLs from workspace and report names when authenticated Power BI
   access is available. Saved YAML scenarios can also be loaded.
2. **Choose evidence and interactions.** Select the DOM features and optional
   workflow phases: drill-down, hierarchy expansion, and filter scenarios.
   Capturing filter metadata and running filter scenarios are separate choices.
3. **Discover both reports.** The UI submits a discovery request through
   FastAPI. Playwright opens both dashboards, finds report pages and visible
   controls, and returns validated live DOM inventory for scenario planning.
   The discovery phase does not create run screenshots or capture table cell
   values.
4. **Generate and validate plans.** Google ADK's `LlmAgent` uses Vertex AI to
   create a structured plan for each page from the discovered evidence and
   selected requirements. Deterministic contract checks validate the plan
   before execution; repair attempts are bounded.
5. **Execute approved plans.** FastAPI forwards the validated plan to the
   Node.js worker. By default, Base and Compare dashboards run concurrently
   and the UI processes up to four report tabs per dashboard in parallel.
   Shared-profile runs use one browser context and process dashboards and tabs
   sequentially. The Watchdog enforces the approved action order, phase,
   target, and evidence requirements.
6. **Capture and compare.** Playwright records requested DOM features,
   screenshots, selected filter states, and interaction evidence. The Python
   reporting layer compares supported structures and workflow results.
7. **Deliver run artifacts.** The run is saved under
   `output/runs/<run-id>/`. The UI exposes the comparison JSON, Excel workbook,
   Word report, screenshots, and a hierarchy-export ZIP when one was produced.

## Filter and hierarchy workflows

### Filters

- **Automatic plan:** Leave the ordered filter plan empty. When
  `filterScenarios` is enabled, the coordinator selects a common eligible
  nonblank slicer/value for both dashboards. After verified Filter 1, it
  refreshes the available options before planning a distinct cumulative Filter
  2, so cascading filters are handled using current options.
- **Explicit plan:** Enter one `Slicer name = value` selection per line in the
  requested order. Plans may be prepared manually or derived from a reference
  screenshot. The UI sends a screenshot to Vertex AI only after
  **Read filters from screenshot** is selected; the app does not save that
  image. Review the extracted values and choose **Use these filters** before
  applying them. An explicit plan is ordered and cumulative on both
  dashboards.
- The application does not treat an unverified selection as successful. A
  missing or ambiguous value, incomplete option inventory, or unverified
  render is recorded as skipped or **Unable to Verify**, rather than silently
  claiming the requested test passed.

### Hierarchy and data export

Drill-down and hierarchy expansion are optional, independently selected phases.
The workflow verifies each hierarchy transition. Expansion captures the final
confirmed terminal level rather than emitting a separate comparison row for
every intermediate expansion. If hierarchy expansion is selected, the worker
may then use **More options → Export data → Data with current layout** for that
visual. A failed or unavailable export is reported explicitly; the workflow
does not substitute another export format. This is a visual-level Power BI
export, not a complete export of the semantic model.

### Watchdog

The Watchdog is an execution safety gate and evidence log, not the test
planner. It validates initial DOM and scenario plans, allows only actions in
the selected phases against approved targets, checks required evidence, and
stops dependent mutations after a failed or unverified action. It records
completed, skipped, blocked, failed, and **Unable to Verify** outcomes. It
does not enable an unselected phase, choose filter values, or establish that a
selected value contains all expected business data.

## Technology stack

| Area | Technologies |
| --- | --- |
| UI | HTML5, CSS, browser-native JavaScript |
| API | Python, FastAPI, Uvicorn, Pydantic, `python-dotenv` |
| Browser automation | Node.js ES modules and Playwright; bundled Chromium by default, with optional Firefox, Microsoft Edge, Chromium-compatible persistent profiles (including Island when policy permits), or Playwright Extension attachment to a signed-in Chromium profile |
| Optional browser assistance | `@midscene/web` for slicer clearing when enabled |
| AI planning and screenshot reading | Google ADK (`LlmAgent`, `Runner`), Google GenAI SDK, Vertex AI; model is configurable with `VERTEX_AI_MODEL` |
| Plan and request formats | JSON, YAML, Pydantic request models, `integration/scenario_contract.json` |
| Excel and Word reports | `openpyxl`, `python-docx` |
| Local run storage | Filesystem under `output/runs/`; no application database |
| Tests | Python test suite and Node.js `node:test` / Playwright browser tests |

Python dependency ranges are listed in
[`integration/requirements.txt`](integration/requirements.txt), and JavaScript
dependencies and scripts are in
[`integration/package.json`](integration/package.json).

## Skill set

### Repository Copilot skills

These are reusable analysis guides for users and AI assistants. They are
separate from, and do not automatically run as part of, the FastAPI/Playwright
workflow.

| Skill | Purpose |
| --- | --- |
| [Dashboard URL Comparator](.github/skills/dashboard-url-comparator/SKILL.md) | Extract dashboard titles, labels, visual content, and anomalies from screenshots or URLs; support reading-order and Base/Compare comparisons. |
| [Dashboard Visual Type Detection](.github/skills/dashboard-visual-type-detection/SKILL.md) | Build a screenshot-first visual inventory and classify visual types and rendering states. |
| [Dashboard Visual Comparison & Validation Expert](.github/skills/dashboard-visual-comparison-validation-expert/SKILL.md) | Assess Base/Compare presentation, layout, filters, hierarchy evidence, and Excel QA results using evidence-based rules. |

### Engineering and QA competencies

- Power BI report behavior: pages, slicers, filter selections, matrix
  hierarchy, drill controls, and the supported current-layout export.
- UI automation: accessible DOM/ARIA inspection, resilient Playwright
  selectors, render-stability checks, and screenshot evidence.
- Backend development: Python/FastAPI request validation and orchestration;
  Node.js/JavaScript asynchronous browser workers and concurrency.
- AI integration: Google ADK/Vertex AI configuration, constrained prompts,
  structured output, and deterministic plan validation.
- Quality engineering: repeatable Base/Compare scenarios, explicit evidence,
  safe handling of unverified actions, and separation of visual checks from
  data-accuracy checks.
- Reporting: Excel workbook generation with `openpyxl` and document
  generation with `python-docx`.

## Run artifacts and evidence

Each completed run is retained under `output/runs/<run-id>/`. Depending on the
selected requirements and workflow, it contains:

- `request.json`, `scenario_generation.yml`, and `extraction_result.json`;
- `comparison.json` and `visual_differences_report.xlsx`;
- `dashboard_comparison_report.docx`;
- screenshots and captured workflow evidence;
- `hierarchy_data_exports.zip` when a current-layout hierarchy export exists.

Visible table/matrix cell text and screenshots are evidence of the rendered
view, not proof of hidden rows or full dataset completeness. Export
comparisons are reported separately from screenshot-based visual checks.

## Configuration and security

- Power BI access can use an authorized Playwright storage-state file
  configured with `POWERBI_STORAGE_STATE` or an existing Chrome/Edge profile
  attached through the Playwright Extension. Keep storage-state files private
  and out of version control.
- Vertex AI uses Application Default Credentials or
  `GOOGLE_APPLICATION_CREDENTIALS`, plus `GOOGLE_CLOUD_PROJECT`,
  `GOOGLE_CLOUD_LOCATION`, and optionally `VERTEX_AI_MODEL`.
- Runtime configuration is loaded from the repository-root `.env` file.
  Never place credential contents, access tokens, or cookies in this README,
  generated scenarios, or reports.
- The UI and internal worker bind to loopback by default. Keep authentication
  state and generated run evidence within approved local storage.

## Source map

| Path | Role |
| --- | --- |
| `integration/api.py` | FastAPI app, request validation, worker lifecycle, generation/extraction routes, artifact downloads |
| `integration/server.mjs` | Internal HTTP worker, Playwright browser lifecycle, page discovery, DOM capture, scenario dispatch |
| `integration/scenario_llm.py` | Vertex AI scenario generation and screenshot-to-filter-plan parsing |
| `integration/scenario_watchdog.mjs` | Scenario/DOM validation and runtime workflow safety gates |
| `integration/scenario_contract.json` | Supported actions, requirements, phases, targets, limits, and evidence contract |
| `integration/scenario_workflow.mjs` | Verified filter, hierarchy, drill, and export interactions |
| `integration/filter_capture.mjs`, `slicer_scroll.mjs`, `filter_scenario_coordinator.mjs` | Filter state/options collection and paired filter planning |
| `integration/dashboard_concurrency.mjs`, `page_tabs.mjs`, `tab_navigation.mjs` | Dashboard concurrency and report-tab routing |
| `integration/report.py`, `docx_report.py` | Comparison analysis and Excel/Word artifact generation |
| `integration/tests/` | Python and Node/Playwright tests |
