# Midscene + Playwright integration

This directory is the retained application code. It intentionally contains
only the browser integration, the extraction UI, and the Midscene Vertex
compatibility proxy.

## Install

```powershell
cd integration
npm install
npx playwright install chromium
```

Firefox can be installed for an optional Firefox run with:

```powershell
node .\node_modules\playwright\cli.js install firefox
```

## Run the FastAPI extraction UI

Runtime settings are loaded from the repository-root `.env` file. Set
`POWERBI_STORAGE_STATE` there to an authenticated Playwright storage-state
file. Install the backend dependencies and start the FastAPI-backed UI:

```powershell
# Run these commands from the integration directory.
python -m pip install -r requirements.txt
$env:POWERBI_STORAGE_STATE = (Join-Path (Split-Path (Get-Location) -Parent) "auth.json")
npm run ui
```

For a visible run that opens Microsoft Edge while links are discovered and
dashboards are captured, set `PBI_HEADLESS` before starting the UI:

```powershell
$env:PBI_HEADLESS = "false"
npm run ui
```

To use a different Chromium-compatible browser for a visible run, set
`PBI_BROWSER_EXECUTABLE_PATH` to its executable before starting the UI. For
Chrome:

```powershell
$env:PBI_HEADLESS = "false"
$env:PBI_BROWSER_EXECUTABLE_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"
npm run ui
```

By default, Playwright starts a fresh browser context and loads
`POWERBI_STORAGE_STATE` when configured. `PBI_BROWSER_EXECUTABLE_PATH` selects
the browser executable; it does not select or reuse that browser's signed-in
profile.

For interactive Catch Links sign-in, start the UI with `PBI_HEADLESS=false`.
The visible browser waits up to `PBI_DEFAULT_TIMEOUT_MS` for Microsoft sign-in
to finish and Power BI Workspaces to appear. In local storage-state mode, the
verified state is saved to `POWERBI_STORAGE_STATE`; when that variable is unset,
it is saved to the repository-root `auth.json` and reused for the second
environment and later headed runs. If Microsoft reports that the selected
account does not exist in the tenant, choose an authorized account or ask the
tenant administrator to add it as a guest; Catch Links reports this rejection
immediately instead of waiting for the full interactive timeout. Keep this
file private and enter credentials only in the browser.

For Chromium automation contexts, the worker pre-grants the Local network
access permission to `https://app.powerbi.com` only. This prevents repeated
Power BI local-network prompts in worker-managed or attached browser contexts
without changing permissions for other sites. The VS Code Integrated Browser
and Edge sessions opened outside the worker have separate permission settings.

To reuse a profile that is already open in Chrome or Edge, prefer the official
[Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm).
Install it in the intended browser profile, then open `chrome://version` or
`edge://version` and use the final folder in **Profile Path**:

```powershell
$profileDirectory = 'Default'
$env:PBI_BROWSER_ENGINE = 'chromium'
$env:PBI_BROWSER_EXTENSION_ENDPOINT = "extension://chrome/$([uri]::EscapeDataString($profileDirectory))"
$env:PBI_BROWSER_EXECUTABLE_PATH = ''
$env:PBI_BROWSER_USER_DATA_DIR = ''
$env:POWERBI_STORAGE_STATE = ''
$env:PBI_HEADLESS = 'false'
```

For Edge, replace the `chrome` channel with `msedge`. On the first connection,
approve the Playwright Extension prompt in the browser. The automation uses
that profile's existing session without copying profile files or exporting
cookies. If extension installation is blocked by organizational policy, ask
IT to approve the extension; do not bypass the browser policy.
Extension-attached runs share one browser context and process dashboards and
tabs sequentially.

Island-specific compatibility with the Playwright Extension is unverified.
For Island, use the direct persistent-profile mode below only if your
organization's policy permits it. The project currently automates through
Playwright; this is separate from Island's Enterprise Browser for Agents MCP
service. If Island blocks direct automation, ask your Island administrator to
enable its approved MCP service rather than bypassing browser policy.

As an alternative, the optional persistent-profile mode opens the specified
profile directly; it does not copy profile files or export cookies. Use it only
if your organization's policy permits browser automation with that profile.
The browser must be fully closed before the validator opens the same profile.
Persistent-profile runs also use one browser context and process dashboards
and tabs sequentially to avoid competing profile sessions.

To select a profile, open `chrome://version` (or `edge://version` / the
equivalent page in your Chromium browser) in the signed-in browser and note
**Profile Path**. Its parent is `PBI_BROWSER_USER_DATA_DIR`; its final folder
name is `PBI_BROWSER_PROFILE_DIRECTORY`. Keep the profile outside the
repository and do not share or commit it. For a Chrome profile, for example:

```powershell
$profilePath = 'C:\Users\<you>\AppData\Local\Google\Chrome\User Data\Default'
$env:PBI_BROWSER_ENGINE = 'chromium'
$env:PBI_BROWSER_USER_DATA_DIR = Split-Path $profilePath -Parent
$env:PBI_BROWSER_PROFILE_DIRECTORY = Split-Path $profilePath -Leaf
$env:PBI_BROWSER_EXECUTABLE_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:PBI_HEADLESS = 'false'
$env:POWERBI_STORAGE_STATE = ''
```

For Island, open `chrome://version` in the signed-in Island browser and copy its
**Profile Path** directory (for example, a folder ending in `Default` or
`Profile 1`). Copy the **Profile Path** field, not **Executable Path**, the
Island installation folder under `Program Files`, or the Start Menu
`Island.lnk` shortcut.
Close all Island windows before starting the validator; it will open a new
visible Island process using that profile, not attach to an already-running
window. The headed Island launch also passes
`--source-shortcut-location=start-menu`:

```powershell
$profilePath = (Read-Host 'Paste only the Profile Path field from chrome://version, not an executable or shortcut').Trim().Trim('"')
if ($profilePath -match '\.(exe|lnk)$') {
    throw 'This is an executable or shortcut. Copy the Profile Path directory from chrome://version instead.'
}
if ($profilePath -like "$env:ProgramFiles\*") {
    throw 'This is under Program Files, the browser installation location. Copy the Profile Path field, not Executable Path.'
}
if ($profilePath -match '[\\/]Start Menu[\\/]Programs(?:[\\/]|$)') {
    throw 'This is the Windows Start Menu, not a browser profile. Copy the Profile Path field from chrome://version.'
}
$env:PBI_BROWSER_ENGINE = 'chromium'
$env:PBI_BROWSER_USER_DATA_DIR = Split-Path $profilePath -Parent
$env:PBI_BROWSER_PROFILE_DIRECTORY = Split-Path $profilePath -Leaf
$env:PBI_BROWSER_EXECUTABLE_PATH = 'C:\Program Files\Island\Island\Application\Island.exe'
$env:PBI_BROWSER_EXTENSION_ENDPOINT = ''
$env:POWERBI_STORAGE_STATE = ''
$env:PBI_HEADLESS = 'false'
$env:PBI_NODE_PORT = '8096'
python -m uvicorn api:app --app-dir '.\integration' --host 127.0.0.1 --port 8092
```

Set `PBI_BROWSER_EXECUTABLE_PATH` to the executable matching that profile
(leave it unset for Microsoft Edge). Close every window/process using the
profile before starting a capture. `PBI_BROWSER_USER_DATA_DIR` is supported
only with `PBI_BROWSER_ENGINE=chromium`; a profile already open in another
browser process will fail to launch. When this variable is unset, existing
fresh-context behavior is unchanged.

Set `PBI_BROWSER_ENGINE` to `firefox` to use Playwright's bundled Firefox
instead of Chromium. It is a separate automation browser, not the normal
Firefox installation or its signed-in private-window profile. Clear
`PBI_BROWSER_EXECUTABLE_PATH` for Firefox mode. `PBI_BROWSER_ENGINE` defaults
to `chromium`, and
`PBI_HEADLESS` defaults to `true`, so leave it unset (or set it to `true`) for
headless runs. Restart the UI after changing these settings. Headed runs
process both dashboards and up to four tabs per dashboard concurrently, so
multiple browser pages may appear. Headed Chromium windows are maximized;
headless runs use the fixed 1920 x 1080 capture viewport.

Open <http://127.0.0.1:8090>. `npm run ui` starts FastAPI, which serves the UI,
forwards capture requests to the Node Playwright worker, and generates the
comparison workbook before returning the run result. Run this command instead
of starting `server.mjs` directly; the Node worker alone does not generate the
comparison workbook. To discover links automatically, enter the Snowflake
workspace name (or its Tredence-prefixed GCP workspace name), semantic model,
and source report name in a worksheet row, select it, and choose **Catch
links**. When given a Tredence-prefixed name, Snowflake lookup removes that
prefix and a recognized environment suffix such as `[DEV]`. Link discovery
matches the exact workspace and report;
the semantic-model value is metadata for the output DOCX and does not block
link lookup. The resolver clicks the visible report link and checks the loaded
title plus the workspace/report IDs in the final URL. GCP discovery also checks
the `Tredence ` workspace-name variant, accepts a recognized trailing
environment label such as `[DEV]` only when no exact name matches and the
workspace is unique, and appends ` GCP` to the report name without duplicating
that suffix. Ambiguous workspace matches are reported rather than guessed.
Workspace search waits for its field to become enabled. If report search
remains disabled, discovery checks exact visible report links directly; when
the requested report is not visible, it reports `UNABLE TO VERIFY` rather than
assuming the report is absent.
When the verified links are used to start a comparison, the DOCX
dashboard/report, semantic model, and workspace fields
are populated from the worksheet and discovered workspaces. If the details
needed for discovery are unavailable, paste both HTTPS Power BI report URLs
into the worksheet's Snowflake and GCP columns (D/E). Pasted URLs are used as
provided and are not auto-verified; they do not create DOCX workspace/report
metadata. **Start** requires a valid report URL in both columns for the
selected row. Saved-scenario loading remains available. Then choose the
features to extract, add any custom requirement, and select **Start**. This
single run action
performs live discovery, generates a scenario for each report page, executes
those scenarios on both dashboards, and compares their captured DOM state.
The main navigation provides an **Overview** of saved runs, **Run** setup
(Dashboard links and Validation options), a **Scenario** guide with descriptions
of each option, current **Results**, and **History** with generated scenario
YAML and available report artifacts. History reads the 50 most recent run
summaries from `output/runs` without exposing dashboard URLs.
Power BI main-document navigation failures (HTTP 4xx/5xx) are reported
immediately instead of waiting for the full render timeout.
If link discovery cannot see Power BI's Workspaces navigation, confirm that
`POWERBI_STORAGE_STATE` points to an existing, current authenticated state file
from the worker directory, then restart `npm run ui` to reload it.
FastAPI validates the request and manages the internal Node worker. The UI always uses Playwright
for DOM extraction. The extractor discovers report tabs in displayed order, creates an isolated
Playwright context for each tab, processes up to four tabs per dashboard in
parallel by default, and combines the tab results back in their original order.
Extension-attached and persistent-profile runs share a browser context and
process dashboards and tabs sequentially.
Tab activation uses a verified click with a forced-click fallback; tabs that
still fail activation are reported as incomplete instead of being hidden by a
successful dashboard status.
The Base and Compare dashboards run concurrently by default. Shared-profile
runs process them sequentially. The UI uses a fixed maximum of four tabs per
dashboard by default; interaction workflows use the same parallelism.
The internal worker accepts JSON request bodies up to 16 MiB; larger requests
receive an explicit HTTP 413 response instead of a dropped connection.
Generated scenarios are validated before execution and dispatched only through
the allowlisted Playwright actions in the approved plan. The runtime does not
delegate report interactions to an unconstrained Midscene browser agent; if a
supported control cannot be operated or verified, the step stops and the run
is marked incomplete. YAML/request steps are executed through a bounded
dispatcher (default 32 steps). When **Run the
interaction workflow** is enabled, DOM discovery finishes first, then each
dashboard page records its starting state, runs only the selected phases, and
records the final state without duplicate workflow screenshots; the initial
discovery screenshot remains. Before hierarchy phases, the application resets
the report view once and proceeds only when the reset is confirmed as
`reset` or `already_default`; otherwise hierarchy checks are marked Unable to
Verify and skipped. The drill-down phase resets the target visual to its top
level with Drill up, then clicks **Go to the next level in the hierarchy** one
level at a time, refreshing the current-level row selection before each
subsequent drill instead of reusing a stale selection from the reset. It captures
a screenshot plus column- and row-level headers at each confirmed level. After
each level is captured, drilling continues without a fixed level-count limit
until Power BI exposes its disabled **At the lowest level of data** control. A
missing control without that explicit terminal evidence, or a click without a
confirmed state change, remains **Unable to Verify** rather than being treated
as hierarchy exhaustion. If the confirmed top-level view already exposes that
disabled control, the drill-down phase completes with zero additional levels.
after
the drill-down pass completes, the workflow clicks
Drill up once per drilled level until the target visual is confirmed at its top
level. If drill-down is not selected, it still uses Drill up to verify or reach
the top before expansion. It does not report-reset or clear slicers between
these phases. it then
clicks **Expand all down one level in the hierarchy** repeatedly until the
target-scoped control confirms the terminal level. Intermediate expansion
steps are used to reach that level but are not captured as separate states.
After the terminal level is verified, the workflow captures and exports one
screenshot with column- and row-level headers as
`workflow-hierarchy_expansion-N`. Expansion has no fixed level-count limit.
If the target visual exposes its disabled lowest-level control instead of an
expand control, expansion is also complete. If expansion is disabled before
the first expansion, that phase is marked unsupported and independent filter
scenarios may continue. An attempted expansion without a verified state change
remains Unable to Verify and blocks later mutations.

The **Hierarchy Row Header Comparison** worksheet compares only the final
confirmed expanded row-header lists and records exact content differences as
data evidence, separate from visual Pass/Fail checks. The **Row Headers**
worksheet retains captured DOM header records. Screenshots and DOM are the
evidence for rendered hierarchy layout; Power BI's **More options > Export
data** is optional supplemental data-validation evidence and does not replace
the final-level visual capture. If the export dialog does not expose a visible
**Data with current layout** option, the workflow records accessible dialog
text and saves a screenshot alongside the hierarchy evidence; it does not
select another export format. Power BI may continue processing after the Export
dialog closes, so the workflow waits up to ten minutes for the download. If it
still does not arrive, the workflow records visible export-dialog or
in-progress status text and a screenshot before marking that export failed.

The **Hierarchy Export Row Headers** worksheet separately compares ordered
hierarchy paths across the rows in each final current-layout export, excluding
trailing numeric-only measure/value columns. It records the inferred hierarchy
fields, path counts, row-order differences, and a small set of examples; the
full downloaded workbooks remain available in `hierarchy_data_exports.zip`.
The field boundary is inferred from the export's leading label-bearing
columns. If the export does not provide enough evidence to distinguish row
labels from values, the comparison is **Unable to Verify**. Power BI exports
may include rows beyond the visible final hierarchy level, so this check
describes the downloaded files and does not claim that every exported row was
visible on screen. **Hierarchy Export Comparison** continues to compare all
exported cells, including measure values. These are export data checks and are
not counted as screenshot-based visual mismatches. When a matching final
hierarchy-expansion check exists, the **Visual & Functional Validation** and
DOCX logs place a separate, clearly labeled hierarchy-export data-evidence row
immediately after it. This keeps the column-header result independent from the
export result. If no matching check exists, the separate summary row is placed
near the final expansion capture. Full paths and examples remain in the
dedicated worksheet. In Excel, both dashboard type cells and **Visual / Check**
are `Table`, while **Visual Name** is `Hierarchy row-header export comparison
(level N)`. The DOCX row shows `Table` and identifies the export level in its
action.

Hierarchy discovery is evidence-driven on each report page. A visual is
actionable only when it has a unique live identity (such as a data visual ID,
element ID, or visible title), associated row and column headers, and
corroborating grid/hierarchy evidence. When those explicit identities are
absent, a unique ordered column-header signature may identify a visual only
when grid structure, row and column headers, and hierarchy semantics also
corroborate it. The same fallback associates initial DOM headers and is
re-derived from the live DOM before actions.
Expandable rows and controls are used to recognize Matrix visuals even when
Power BI omits `treegrid` semantics; a generic grid alone remains a Table.
The inventory preserves that structural distinction for hierarchy actions,
but visual-type comparison treats Matrix and Table as equivalent and reports
the canonical type as `Table`.
Ordinal associations such as `dom-visual-19` are retained for capture
traceability, but are never accepted as action identities. Drill and expand
controls are resolved only inside the identified visual. Before a contextual
drill or Drill up action, the workflow selects a visible data cell when
available, waits for rendering, and re-resolves the visual and exact control
before clicking—even if the toolbar was already visible on hover. It uses
normal hit-tested clicks only; if an SVG or another element intercepts the
control, the workflow records the intercept as Unable to Verify rather than
forcing the click. A successful action must change the content or hierarchy
semantics of that same visual.
Ambiguous targets, unavailable/disabled actions, and unverified transitions
stop further hierarchy mutations and preserve the watchdog's read-only failure
behavior.

Filter scenarios use
slicer-level **Clear selections** on the target slicer before applying a
filter value. After the initial report reset and before the initial
screenshot and DOM capture, Midscene clears each slicer with an active
selection when enabled; otherwise Playwright uses available slicer-level
**Clear selections** controls. The report must finish rendering after each
clear before capture. The generator represents this mandatory pre-capture
operation as a `clear_slicer_selections` step before initial discovery and DOM
extraction; it cannot be disabled in the UI. Final states are
captured without extra clearing;
Power BI may hide its report-wide reset control while a page is unchanged, so
an absent control is treated as `already_default` only before that page has
been interacted with; after interaction, absence remains unavailable.
If a drill-down action is clicked but its state change cannot be verified,
the workflow may perform one separately authorized report-wide reset as a
recovery before hierarchy expansion. Recovery also requires slicer clearing
and settled rendering; otherwise the watchdog stops mutations and permits only
the final read-only capture.
all non-target slicers must retain their initial selections. Filter changes are limited to
checkbox, dropdown, and radio slicers; chart-axis and other controls are not
changed. Requirement filters can skip
hierarchy expansion, drill-down, or filter scenarios, while initial and final
state evidence remain mandatory. Slicer options are discovered from the live
controls, including virtualized dropdown options across scroll positions. Before
clicking a discovered dropdown option, the executor scrolls the active popup to
that option if it is not currently mounted. Each scroll position is allowed to
settle, including delayed option loading, before the inventory is considered
complete. When a grouped slicer's visible caption differs from its accessible
name for the underlying fields, capture matches compatible same-length,
comma-separated field labels after removing a shared prefix; it does not require
exact caption equality or report-specific field names. Options labeled
"(Blank)", All, Select all, and "No results found" are never selected.
Filter options are discovered by scrolling the slicer list; Search and the
slicer's **More options** menu are not used. To apply a planned value, the
workflow scrolls the dropdown to that value and clicks it.
The default random scenario requires complete initial option inventories on
both dashboards. Let `n` be the number of distinct eligible slicers with at
least one common nonblank value. The coordinator randomly applies
`floor(n / 2) + 1` distinct slicers cumulatively (for example, 5 eligible
slicers produce 3 steps; 20 produce 11). Each step uses a common value from
the current live options, which are rescanned after every verified selection
to account for cascading slicers. If no distinct common value remains and the
current inventories are complete, later steps are skipped; if the inventory
or a selection cannot be verified, later mutations stop and the result is
**Unable to Verify**. If applying a filter changes another slicer, its settled
screenshot is retained as **Unable to Verify** and later steps are stopped.
When exactly one eligible shared slicer exists, the workflow applies and
captures that single Filter 1 state; Filter 2 is skipped.
If a random value produces a detected resource error, an explicit no-data
empty-state message, or a table with headers but no visible data cells on Base,
both dashboards rescan that slicer’s live options and try another untried
common nonblank value while preserving earlier cumulative selections. Base
qualifies each candidate. Informational text such as `No data issues to report`
is not treated as an empty-state message. When
Base has usable data but Compare reports an error or no data, the workflow
keeps that value, captures both states, and reports the Compare-side result as
a **Fail**; it does not retry solely because Compare is unusable. If Base
remains unusable and no alternative remains, the final state is recorded as
**Unable to Verify**. This recovery applies only to the default random plan.
An explicit plan is never silently changed when its selected value produces
an unusable visual result.

The reference screenshot is optional. Leave **Ordered cumulative filter plan**
empty for the default random scenario. To customize it, paste a screenshot,
select **Read filters from screenshot**, review the extracted values, and
select **Use these filters**; you may also enter or edit the plan directly.
Each custom line uses `Slicer name = value` in the order to apply them.
For each specific value, a visible clear-selection control is preferred. If
none is available, the worker toggles **Select all** off only when a complete
option inventory confirms that every value and **Select all** are selected;
partial or unknown selection states stop as **Unable to Verify**.
Alternatively, paste a screenshot with Ctrl+V, drag and drop it, or choose a
PNG, JPEG, or WebP image up to 4 MB. Select **Read filters from screenshot** to
send the image to Vertex AI for extraction; the application does not save the
image. Review the exact names and values, then select **Use these filters** to
populate the editable plan. Only visible specific selections are included;
All and blank values are omitted. Each requested slicer/value is checked
against the current live options on both dashboards, applied cumulatively,
verified alongside all earlier selections, and captured after rendering
settles. Only the requested slicer's options are scanned for each step, so an
incomplete unrelated slicer does not block the plan. Live options are rescanned
before each next step. If a value is missing, its requested slicer's inventory
is incomplete, an earlier selection changes, or a step cannot be verified,
that step is recorded as **Unable to Verify** and later steps are stopped.
Slicer scrolling tolerates sub-pixel rounding at the list boundary; if scrolling
stalls farther from the end, the inventory remains incomplete instead of
repeating the same position.
Filter-only plans use Playwright and do not require Midscene; other interactive
phases still require Midscene. Their selected feature evidence is captured from
the live DOM, so the generated filter plan does not add unrelated feature
actions such as drilling a visual. Custom ordered plans support up to 12 distinct
slicers; the formula-driven random plan uses the eligible shared-filter count.
The paired planning wait allows up to five minutes so dashboards that finish
long hierarchy or rendering phases at different times can still coordinate
their eligible Filter 1 selection; it does not change the verification gates.
If no common Filter 1 selection is available, including when only "(Blank)" is
common, filters remain unchanged and the scenario is **Unable to Verify**.
After each applied value, the workflow verifies that every non-target slicer
still matches its starting selection; a change prevents a successful result.
Automatically updated filter-pane cards remain in the captured evidence but
are not mistaken for changed slicer selections.
When the requested selection is visible but another slicer also changes, the
settled Filter 1 state is captured once as **Unable to Verify** for diagnosis;
Filter 2 and further state changes are stopped.
If Filter 1 does not become observable but the report settles, capture its
available DOM and screenshot once as **Unable to Verify**; Filter 2 remains
blocked until Filter 1 is verified.
After Filter 1 is recorded, a Filter 2 selection or verification failure also
triggers one read-only cumulative DOM and screenshot capture as **Unable to
Verify**. The workflow records any capture failure explicitly and performs no
additional filter mutations.
The **Filter Validation Log** lists every detected filter for the initial,
Filter 1, and cumulative Filter 2 states, including filters that were not
changed. This makes it possible to verify that non-target filters stayed
unchanged and that Filter 1 remained selected in the cumulative Filter 2 state.
Failed or skipped filter attempts remain visible with their status and available
attempted values. Values are never hard-coded. Every attempted action records its status, and the workbook's
**Scenario Evidence** sheet lists scenario IDs, actions, selections, and
screenshot paths for captured interaction steps. The starting workflow row
and final interaction row have no screenshot; captured interaction states
retain their own screenshots, including unverified filter evidence. Unsupported
or unverifiable stages keep the run from being
marked complete. If a target slicer cannot be changed or visuals remain
unstable, the workflow records the limitation and does not claim success.
After a nested workflow action fails, later state-changing actions are skipped.
The workflow permits the one settled filter-state capture described above, then
one read-only final capture for diagnostic evidence; neither changes an
unverified result. The final capture can preserve row-header evidence. Before
one hierarchy-control click, Playwright waits
for the control to remain visible, enabled, and positionally stable. An unstable
control is not clicked; a click is never forced or retried after an uncertain
result. If a hierarchy click produces no verified visual change, the workflow
records **Unable to Verify**, stops later state-changing phases, and allows one
final read-only capture. A stable final capture can complete execution, but the
hierarchy check remains unverified and the comparison is not reported as a
pass.
Workflow pages use the fixed four-tab parallelism per dashboard by default;
the Base and Compare dashboards are also processed concurrently by default.
Shared-profile runs process both dashboards and tabs sequentially.
The shared `scenario_contract.json` is the source of truth for Python scenario
generation and the JavaScript executor: it limits plan size, defines legal
actions and action-specific targets, and lists the evidence required before an
action can complete. The generator gets one bounded repair attempt for a plan
that fails deterministic validation; a second invalid response is rejected.
Render-readiness checks receive at most one retry. A default random filter
scenario may retry with a different, live common value only after Base
produces a recognized resource/no-data result; it never repeats the same
value automatically. A Compare-only error/no-data result is retained and
reported as a difference. Explicit filter plans are not substituted.
Initial DOM validation rejects malformed records and ambiguous table/matrix
header associations. Stable `visualIdentity` values can resolve header
associations; explicitly unstable `visualIdentity` values are excluded.
Drill-down, drill-through, and drill-expand inventories
may contain their captured labels as strings. Visual-specific plans carry an
exact `target_id` chosen from the live inventory and shared across both
dashboards; the executor resolves it uniquely immediately before each action.
Target IDs and evidence
are persisted in **Scenario Steps** and **Scenario YAML Steps**.

The watchdog also gates nested workflow actions (hierarchy Drill up/drills,
slicer discovery and changes, verification, and evidence capture) under the
approved `execute_qa_workflow` step. Each action records its authorization,
result, and required postcondition evidence. A failed gate prevents subsequent
state-changing actions and prevents a passing report. After an unverified
drill-down, hierarchy recovery uses only Drill up until the target is verified
at the top; it never resets the report or clears slicers between drill-down and
hierarchy expansion. If Drill up cannot be verified, only the final read-only
capture is allowed. Generated `expect` values are assertions: visual/header
and interaction-control inventories must be captured and match, and layout
requires exact visual identity and geometry matches.
Missing or ambiguous geometry is **Unable to Verify**; a confirmed mismatch is
**Fail**. No pixel tolerance is inferred. The workbook includes a
**Scenario Expectations** sheet so structural coverage uncertainty remains
visible separately. A confirmed structural failure still makes the overall
result **Fail**, while an unverified structural assertion does not override
**Pass** when all produced validation check rows pass.
`compare_values` remains a metadata flag; cell-by-cell values are not asserted
by this structural watchdog.

Enforcement is always active. Set `SCENARIO_WATCHDOG_MODE=audit` to tag
persisted watchdog decisions for audit analysis; this adds telemetry but never
relaxes action, target, or evidence gates.
For faster DOM-only extraction, leave **Enable interaction workflow**
unchecked. Select one or more phases to enable it automatically, or enable it
without phases to record only the starting and final interaction states.
Before taking an initial screenshot or interacting, the validator waits for
visible report visuals, no detected loading indicators, and a stable visual
state. The stable interval is at least 5 seconds by default; override it with
`PBI_REPORT_SETTLE_MS`. Initial page readiness is bounded by
`PBI_DEFAULT_TIMEOUT_MS` (120 seconds by default); workflow action waits are
bounded to 60 seconds. A timeout prevents the affected screenshot or action
instead of capturing a loading screen.
When each dashboard report first opens for the screenshot-producing comparison,
the validator clicks Power BI's
`Reset filters, slicers, and other data view changes` control once, if enabled,
and waits for the visuals to settle. DOM discovery defers this reset, and the
validator does not repeat it for each page's initial screenshot. Before a
page's hierarchy workflow, it attempts the report-wide reset again; the
visual-level Drill up resets still run before drill-down and expand. After the
drill-down phase and before hierarchy expansion, the report-wide Reset runs
again, selected slicers are cleared, and rendering must settle before expansion
or its final screenshot/header capture. Hierarchy
actions and row-header captures proceed only when that reset returns `reset` or
`already_default`; otherwise those hierarchy checks are marked Unable to Verify
and skipped. The report-wide reset is not repeated at each hierarchy level,
because doing so would undo the state being captured.
The report Reset control and its confirmation are handled through Playwright.

The initial DOM-discovery request does not create a persisted run folder. Its
results are passed directly to scenario generation; only the final comparison
run is saved under `output/runs`.

The deterministic watchdog validates each dashboard's initial and final DOM,
checks that generated actions and targets match the approved plan in order,
records every action outcome, and blocks remaining steps after a failure. The
final response includes generation, plan, DOM, and execution validation
statuses. A blocked or incomplete watchdog result forces the comparison to
**Unable to Verify**, never **Pass**.
Before each authorized action, the watchdog supplies structured guidance with
the permitted action and target, required evidence, action guardrails, and a
safe stop/fallback. The executor checks this guidance before acting; it cannot
use the guidance to add actions or bypass evidence gates.
Unsupported or unverified workflow checks remain visible as such in their
individual evidence rows. A terminal hierarchy action that lacks visual-change
evidence stops further mutations but may complete execution after a stable
final capture; it is recorded as unverified, never as a successful hierarchy
check. Failed actions, other incomplete safety stops, or an unstable final
capture still leave execution incomplete.

When the Full DOM feature inventory is selected, the worker checks the report
canvas before its initial capture and adjusts Power BI zoom until the report-
level vertical scrollbar disappears, then tests zoom-in steps to retain the
largest setting that still fits. It does not use **Fit to page** or maximize
the browser window; visual-internal scrollbars are left alone. If the scroll
cannot be cleared, the page is marked partial and the result is recorded in
`initialDomZoom`.

The full-comparison action shows its discovery, scenario-generation, and
comparison stages while running. The UI provides downloads for
`comparison.json`, `visual_differences_report.xlsx`, and
`dashboard_comparison_report.docx`. The DOCX uses the bundled blank report
template, maps the validation rows from the Excel workbook, and embeds run
screenshots while preserving the company logos in the template footer. The
DOCX section order is Filter Validation Log (2), Visual & Functional Validation
Log (3), Page-by-Page Screenshots (3.1), then Summary & Sign-off (4). The
Page-by-Page Screenshots section includes every captured state for each
dashboard tab, pairing Source and Target images by state with Source first.
Initial-state and drill-down descriptions identify the dashboard and state
level explicitly.
The workbook includes a Visual Differences Summary, Dashboard / Page Validation,
Filter Validation Log, and Visual & Functional Validation Log, followed by detailed
per-tab counts, capture metadata, scenario steps and snapshots, and captured
visuals, filters, headers, values, controls, and visible DOM elements. Header
checks use captured column-header roles and live horizontal scrolling. Header
records are associated with visuals by stable IDs or titles, never by the
visual container's combined text. The
Visual & Functional Validation Log lists supported non-slicer, non-search
visuals with their detected type and title/label; rows with an undefined,
unidentified, or unavailable type are omitted from the initial visual
inventory. Captured filter-state rendering results are included regardless of
whether an individual visual type or identity is available; explicit error
rows are retained even when no title or stable ID can be identified. Slicers
are reported only in the Filter Validation Log, and table-header checks remain
separate rows. Filter-state checks produce one row per reliably paired data
visual, not one aggregate dashboard row. They compare rendered, blank, no-data,
loading, and explicit error states from captured evidence; they do not compare
table records, chart values, or KPI numbers. Ambiguous or unmatched visuals are
reported as **Unable to Verify** instead of being paired by position alone.
When the workflow completes without a reported workflow failure and evidence
is clear, reliably paired visuals with the same type and rendering state pass.
A paired type mismatch, explicit visual error, or one-sided blank/no-data state
fails; matching no-data states may pass. Loading or ambiguous/unmatched evidence
remains **Unable to Verify**.
These DOM-captured checks do not claim screenshot-based styling comparison.
In the DOCX, each Filter Validation row represents one page and captured filter
scenario, with the full filter state shown as `name=value;` lines. If Base and
Compare differ, their states are labeled separately. Per-filter workbook rows
for the same scenario are consolidated into that single DOCX row; repeated
scenario-level errors are collapsed while distinct findings are retained.
Matching filter selections remain `Pass` in the Filter Validation Log even
when the selected state causes an unusable or errored visual; that issue is
reported separately in Visual & Functional Validation. Baseline visual
checks and captured drill-down/hierarchy header checks remain separate rows.
Passing filter observations describe the selected-value match and mention
successful application only when the workflow confirms it. They claim visual
success only when that captured state also passes. Passing visual wording
uses a fixed expected-result sentence specific to the check and capture level.
Failed or unverified visual rows retain their specific evidence-based reason;
when the capture contains no reason, the report states that limitation rather
than guessing. For failed or unverified filtered-rendering rows, the DOCX
Expected Result contains the rendering outcome or error reason without
repeating the filter scenario or selected values; those values remain in
Action / Filter Applied.
The DOCX Visual & Functional log keeps each distinct Pass, Fail, or Unable to
Verify check in screenshot-capture order. Its action column identifies the
drill-down or hierarchy level; filtered-rendering rows list the captured
`name=value;` selections without a Filter-number scenario label. The Excel
Filter Validation Log continues to list each detected filter separately.
Exact duplicate screenshot-based Visual & Functional rows are omitted.
Hierarchy-export evidence appears in its own row immediately after the
corresponding final hierarchy-expansion row when aligned, rather than as a
duplicate trailing row. Its Pass/Fail remains independent from the
header-check result and is not counted among screenshot-based visual
mismatches. Detailed row-header paths and examples remain in the dedicated
`Hierarchy Export Row Headers` worksheet. In the DOCX, a passing export row
uses the concise expected-result sentence that paths should match in content
and row order; detailed counts and examples stay in the worksheet. Failed or
unverified export rows retain their evidence-based reason.
For table column-header checks, the Base and Compare columns show the detected
table type, Visual Name is `Table column headers`, and Visual / Check is
`Table`. Confirmed header failures describe concise label or column-order
differences with only a few examples; the complete captured inventory remains
in the `Column Headers` worksheet. Incomplete horizontal-scroll evidence is
reported as `Unable to Verify`, not as a confirmed mismatch.
For visual type/presence checks, Visual / Check displays the canonicalized
Base Dashboard type (`Table` for either Matrix or Table); the Observation
column retains the Base-versus-Compare type and presence finding. An
Unidentified or Paragraph / Text Box label is refined to Matrix when
tree-grid/hierarchical-row evidence is present, or Table when table semantics
or a grid with column-header evidence is captured. For
filtered-render checks, Visual / Check shows the detected type, canonicalizing
both Matrix and Table to `Table`, and Visual Name shows the captured title or
stable identity. Keep one row per visual and filter state; do not use
aggregate labels such as `Filtered dashboard visuals`.
Captured filter-state evidence remains in the Observation column, while the
DOCX action lists the selected filter values without a scenario label.
Spatially aligned parent labels (for example, `Sales`, `Week`, `Period`,
`Quarter`, and `Year`) are included as grouped headers with their associated
leaf headers when the DOM geometry supports that relationship. Grouped-header
differences are compared separately; one-sided grouped-header evidence is
reported as **Unable to Verify** rather than inferred as a mismatch.
generated `extract_column_headers` scenario step clicks **Scroll right** until
the view stops changing, merges overlapping headers in order, and records
scroll completeness in **Header Scroll Evidence**. **Scenario Generation**
records the ADK/Vertex provider, model, source, and per-page generated actions.
The **Column Headers** and **Row Headers** worksheets include the initial
discovery capture when those headers are requested; find its screenshot path
in **State Snapshots** using the matching `Capture State`. The **Row Headers**
worksheet also includes hierarchy-level captures and
`workflow-final-interaction-state` records. **Hierarchy Row Header Comparison**
pairs the exact row-header lists by page, visual, and captured state; these
data differences are not reported as visual Pass/Fail findings.
Entering a row-header request under **Other** also selects the `rowHeaders`
requirement. In Midscene mode, row-header capture is part of the single
`execute_qa_workflow` step rather than a duplicate top-level action; generated
YAML preserves the selected requirements and asserts `same_row_headers: true`.
The **Scenario Expectations** worksheet verifies that explicit assertion
across captured hierarchy levels and the final state. Displayed column
headers, filter names, and filter selections are compared case-sensitively in
their validation logs. Hierarchy row-header lists are compared
case-sensitively in **Hierarchy Row Header Comparison**, where differences are
reported as data differences rather than visual failures.
Repeated column-header labels are deduplicated in that validation log while
the detailed header evidence retains the original occurrences.
Visual-structure expectations use the initial discovery state, not a later
filter-interaction state. A column-header count difference is a confirmed
failure only when both initial header captures are complete; otherwise it is
reported as **Unable to Verify**. Complete horizontal-scroll evidence from a
later state is reused only when its unique header names match the initial
capture.
Filter checks include the initial visible slicer selections and filter values
applied by workflow scenarios. Changed-state rows identify the scenario; when
the dashboards independently apply different values, the comparison is marked
**Unable to Verify** rather than treating different test inputs as a confirmed
filter mismatch. DOM text is preserved as text. If screenshots were not
captured, the workbook records that styling and screenshot-based rendering
remain unverified. Feature-count agreement alone does not establish visual
appearance or business-value correctness. The Power BI **Show/hide filter
pane** button is a UI toggle, not a filter, and is excluded from filter capture
and validation rows. Rows with unavailable selections on both dashboards and
generic no-filter placeholders are omitted; one-sided filter evidence remains
visible for review.

### Requirement filters

Each checkbox states what the run discovers or captures:

| Requirement | What it does |
| --- | --- |
| Full DOM feature inventory | Finds report pages and DOM-visible visuals, filters, slicers, and hierarchy controls. |
| Drill-down controls | Finds visible drill-down controls; actions run only when the optional drill-down phase is selected. |
| Drill-through | Finds drill-through controls but does not navigate to a target page by itself. |
| Hierarchy expand controls | Finds visible expansion controls; expansion runs only when the optional hierarchy phase is selected. |
| All table column headers | Captures headers across horizontal scroll positions using visible report controls or a native scrollable header container, restores the original position, and merges overlaps; does not capture cell values. |
| Row-level headers | Captures row labels exposed in table or matrix markup; off-screen rows are not inferred. |
| Values | Captures currently visible table or matrix cell text as evidence; hidden rows and underlying data are not inferred, and cell-by-cell comparison is not yet available. |
| Visual types and titles | Identifies visuals and titles/labels; classifies table/matrix, bar/column/line/area charts, treemap, pie/donut, KPI/card, slicer, or paragraph/text when DOM evidence supports the type, and marks unsupported types Unidentified. It does not validate data values. |
| Filters and slicers | Identifies report filter/slicer controls and selected values when exposed. Interactive changes are limited to checkbox, dropdown, and radio slicers; chart axis and zoom/range controls are not changed. |
| Other | Adds a custom instruction for scenario generation. A request to capture or compare row headers selects `rowHeaders` and requires an explicit row-header comparison assertion. Requests to vertically scroll the report page add a `scroll_report_page` action that captures DOM features and a screenshot at every viewport position. |

Interaction phases are independently selectable. Drill-down, hierarchy
expansion, and available cumulative filter scenarios are added only when
selected. Selecting filter scenarios also enables the Filters and slicers
capture requirement. A page with one eligible filter produces one Filter 1
screenshot and an explicit skipped status for Filter 2.
Starting and final states are still recorded whenever the interaction workflow
is enabled, even when no optional phase is selected, but their duplicate
workflow screenshots are skipped; the initial discovery screenshot remains.
If a phase is checked, the workflow enables automatically. Startup clears
available slicer selections before initial capture; final captures do not add
another clearing step. Filter phases change only the selected target slicer(s).
Before each workflow screenshot, the pointer moves off the report and the
capture waits for hover toolbars and transient tooltips to disappear. A
screenshot-only stylesheet also hides Power BI visual-header action controls;
it does not alter the report DOM used for extraction or subsequent interactions.
After a completed drill-down pass, hierarchy expansion uses Drill up on the
target visual until it returns to the top level, then expands one level at a
time without resetting report filters or clearing slicers between phases.
After the verified terminal expansion is captured, the validator uses that
visual's **More options → Export data → Data with current layout** option once
per dashboard page. It saves each returned file with the run evidence and
provides a ZIP artifact for the raw exports. **Hierarchy Export Comparison**
compares all downloaded workbook cells, while **Hierarchy Export Row Headers**
compares inferred hierarchy row paths separately from numeric-only
measure/value columns. These are separate data evidence; export differences
do not determine screenshot-based visual Pass/Fail, although they contribute to
the overall export-check result. If either dashboard has no verified terminal
hierarchy level, the export comparison row is skipped because there is no
matched level to compare. If the option is disabled, unavailable, or the
download fails after a level is confirmed, the export comparison is marked
**Unable to Verify** without falling back to summarized or underlying data.
Power BI documents that hierarchy exports can include data beyond the currently
visible drill level, so the report describes the file actually exported rather
than claiming it contains only visible final-level rows.

The **All table column headers (scroll to end)** requirement captures the
complete visible header sequence by scrolling horizontally where the report
supports it. When no visible scroll control is available, it uses a native
horizontal header container if one is exposed; overflow that cannot be scrolled
to its end remains marked incomplete. Direct API requests can still request
slicer-option capture, but it is no longer a built-in checkbox in the UI. The
**Slicer Options** worksheet records the merged option list and
per-scroll-position evidence when that capture is requested; incomplete lists
are marked as such.
**Capture screenshots for every dashboard page** is enabled by
default and includes page screenshots as report evidence; turn it off for a
faster run. While a comparison runs, the UI shows the current phase, elapsed
time, and an indeterminate progress indicator; it does not display a completion
percentage because the API does not stream per-tab progress.

## YAML scenarios

[scenario_generation.yml](scenario_generation.yml) is the reusable scenario
definition. It contains exactly two dashboard URLs and ordered scenarios with
`id`, `source`, `page`, `visual`, `steps`, `ai_hint`, `expect`, and
`compare_values`. FastAPI derives the DOM requirements from the step actions.
Drill actions run through the allowlisted Playwright dispatcher; Midscene is
not used as an unconstrained browser-action fallback. The UI no longer exposes
a scenario-file loader; the full-comparison action performs fresh discovery
and generates executable per-page scenarios.

### Generate a scenario with Vertex AI and ADK

The full-comparison action first runs a fast initial DOM capture without
screenshots or table values, then passes the selected requirement checkboxes
and sanitized inventory to a Google ADK `LlmAgent` backed by Vertex AI. The
model creates one scenario per discovered report page, and the selected
requirements are checked against generated actions and comparison assertions
before execution. The YAML records the normalized requirement list so a saved
scenario can be replayed without losing custom row-header requirements. Only
sanitized page names, control labels,
visual/filter/header labels, and structural counts are sent to the model;
the trailing `Selected` accessibility state is removed from discovered tab
names so it is not reported as part of the page name.
Table cell values and row-header text are excluded. Selecting **Values** adds
an `extract_values` action to the generated YAML; selecting **All report
features** requests complete visible DOM capture, including cell text when the
scenario is later executed. Fast discovery does not collect cell values, and
cell values are never sent to Vertex AI. Standalone screenshot, export, and
More-options/menu actions are not generated. An explicit vertical report-scroll
instruction adds `scroll_report_page`, which captures a screenshot and DOM
features at each viewport position.

Configure Vertex AI using Application Default Credentials (ADC) with access to
the selected Google Cloud project. Optional settings in the repository-root
`.env` are:

```text
GOOGLE_CLOUD_PROJECT=your-project-id
GOOGLE_CLOUD_LOCATION=global
VERTEX_AI_MODEL=gemini-3.8-flash
VERTEX_SCENARIO_TIMEOUT_SECONDS=90
```

If `GOOGLE_CLOUD_PROJECT` is omitted, the backend uses the project discovered
by ADC. Keep API keys and service-account credentials outside source control.
Generated YAML is returned by `POST /api/scenario/generate` and saved under
`output/generated_scenarios/`.

The backend also exposes:

```text
GET  /api/scenario
POST /api/extract/scenario
POST /api/scenario/generate
GET  /api/runs/{run_id}/artifacts/{filename}
```

Set `SCENARIO_GENERATION_FILE` in `.env` to use another YAML file. Keep
`MIDSCENE_MODEL_API_KEY` empty unless a temporary token is supplied securely at
runtime; never commit tokens to `.env` or source control.

Every successful extraction is saved under:

```text
output\runs\<run-id>\
```

Each run contains `request.json`, a copy of `scenario_generation.yml`, and
`extraction_result.json`. The API response and UI show the saved run ID.
Per-tab results include an `artifacts.screenshots` entry. When screenshots are
enabled, each discovered tab receives a bounded initial screenshot; additional
scenario and workflow screenshots are saved under unique
`screenshots\dashboard-<n>\tab-<n>\` paths alongside the DOM snapshots in
`scenarioExecution.stateSnapshots` in `extraction_result.json`. Set
`captureScreenshots: false` in an extraction request to disable them. A tab
without a matching generated scenario is still captured read-only. Missing
scenario coverage remains **Unable to Verify** in the structural comparison
results; the top-level validation result is based on the filter, visual, and
export check rows. A failed check takes precedence; an unverified check row or
no produced checks keeps the result **Unable to Verify**. The result is
**Pass** when all produced check rows pass. The summary shows initial
screenshot coverage by dashboard, and Screenshot Evidence lists tabs whose
requested screenshot could not be captured.

The backend waits up to 1,800 seconds by default; configure
`PBI_EXTRACTION_TIMEOUT_SECONDS` before starting FastAPI for reports with many
tabs or Midscene steps. The Playwright worker is allowed 120 seconds to start
by default; configure `PBI_NODE_START_TIMEOUT_SECONDS` if this environment
needs a longer worker initialization window.

Health check:

```text
http://127.0.0.1:8090/health
```

## Authenticate Power BI

Create a Playwright storage state file outside source control:

```powershell
npx playwright codegen --save-storage=..\auth.json https://app.powerbi.com/
```

For Firefox, use `--browser firefox`:

```powershell
node .\node_modules\playwright\cli.js codegen --browser firefox --save-storage=..\auth.json https://app.powerbi.com/
```

Sign in in the Playwright-opened browser, close it to save the state, and keep
`auth.json` private. The state may expire or be rejected by organization policy;
it does not copy or reuse a desktop Firefox or Island profile.

## Store Power BI session state in Google Cloud Secret Manager

The UI can use Secret Manager as the source for Playwright storage state and
save a changed state as soon as Power BI authentication is verified during
Catch Links, even if report discovery cannot find a requested report, or after
a DOM-validated extraction. This stores browser cookies and local storage, not
the account password; the state is still a sensitive credential. The feature
does not export cookies from shared browser profiles.

Create a secret and seed its first version with a Playwright storage-state
file. First complete a fresh sign-in and make sure `auth.json` contains the
resulting Playwright storage state. The seeding script stores small states as
JSON and Brotli-compresses larger states when they can fit within Secret
Manager's 64 KiB payload limit. Run these commands from the repository root,
replacing the project ID with the intended GCP project:

```powershell
$projectId = '<project-id>'
gcloud secrets create pbi-auth-state --replication-policy=automatic --project=$projectId
$env:PBI_AUTH_SECRET_NAME = "projects/$projectId/secrets/pbi-auth-state"
$env:POWERBI_STORAGE_STATE = (Join-Path (Get-Location) 'auth.json')
node .\integration\seed_powerbi_auth_secret.mjs
```

Grant the identity used by Google Application Default Credentials
`roles/secretmanager.secretAccessor` and `roles/secretmanager.secretVersionAdder`
on that secret. Configure its full resource name in the repository-root `.env`:

```text
PBI_AUTH_SECRET_NAME=projects/<project-id>/secrets/pbi-auth-state
```

When `PBI_AUTH_SECRET_NAME` is configured, the latest secret version is used
instead of `POWERBI_STORAGE_STATE`; clear the latter to avoid ambiguity. The
secret must contain a valid Playwright storage-state version before starting
the UI; `seed_powerbi_auth_secret.mjs` creates the first version from the local
file. Set `PBI_AUTH_SECRET_NAME` in the UI process environment and clear
`POWERBI_STORAGE_STATE`, then restart the UI. A successful response includes
`authStatePersisted: true` when the captured state is stored or already
current. The latest secret version is updated only when the state changes.

## Run a Midscene task

Start the proxy from the repository root when using a Vertex OpenAI-compatible
endpoint:

```powershell
$env:VERTEX_OPENAI_BASE_URL = "https://us-east4-aiplatform.googleapis.com/v1/projects/<project>/locations/us-east4/endpoints/openapi"
node tools\midscene_vertex_proxy.mjs
```

Configure Midscene in a second PowerShell window:

```powershell
$env:MIDSCENE_MODEL_BASE_URL = "http://127.0.0.1:8787/v1"
$env:MIDSCENE_MODEL_API_KEY = (gcloud auth application-default print-access-token)
$env:MIDSCENE_MODEL_NAME = "google/gemini-2.5-flash"
$env:MIDSCENE_MODEL_FAMILY = "gemini"
```

Run the integration:

```powershell
node integration\playwright_midscene.mjs "<POWER_BI_URL>" `
  --storage-state auth.json `
  --headed `
  --task "Find the matrix, expand its hierarchy to the lowest level, and list the row headers."
```

The task is also configurable through `MIDSCENE_TASK`. The integration prints
the Midscene result as JSON and does not create comparison workbooks, reports,
scenario evidence, or API jobs.
