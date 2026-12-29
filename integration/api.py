"""FastAPI backend for the Power BI Midscene/Playwright extraction UI."""

from __future__ import annotations

import asyncio
import base64
import binascii
import html
import json
import logging
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from dotenv import load_dotenv
from pydantic import BaseModel, ConfigDict, Field, HttpUrl, field_validator, model_validator
import yaml

from docx_report import DOCX_REPORT_FILENAME
from report import HIERARCHY_EXPORTS_ARCHIVE_FILENAME, write_report_artifacts
from scenario_llm import (
    FilterPlanImageError,
    ScenarioGenerationError,
    extract_filter_plan_from_image,
    generate_scenario_yaml,
    include_custom_requirements,
)

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT.parent / ".env")
logger = logging.getLogger("powerbi-extractor")
NODE_PORT = int(os.environ.get("PBI_NODE_PORT", "8091"))
NODE_URL = f"http://127.0.0.1:{NODE_PORT}"
NODE_START_TIMEOUT_SECONDS = int(os.environ.get("PBI_NODE_START_TIMEOUT_SECONDS", "120"))
NODE_PROCESS: subprocess.Popen[str] | None = None
scenario_setting = Path(
    os.environ.get("SCENARIO_GENERATION_FILE", "integration/scenario_generation.yml")
)
SCENARIO_PATH = (
    scenario_setting
    if scenario_setting.is_absolute()
    else ROOT.parent / scenario_setting
)
EXTRACTION_TIMEOUT_SECONDS = int(
    os.environ.get("PBI_EXTRACTION_TIMEOUT_SECONDS", "1800")
)
MAX_FILTER_SCREENSHOT_BYTES = 4 * 1024 * 1024
MAX_FILTER_SCREENSHOT_BASE64_CHARS = 4 * (
    (MAX_FILTER_SCREENSHOT_BYTES + 2) // 3
)

Requirement = Literal[
    "allReportFeatures",
    "drillDown",
    "drillThrough",
    "drillExpand",
    "columnHeaders",
    "rowHeaders",
    "values",
    "visuals",
    "filters",
    "filterOptions",
    "scroll",
    "dom",
]
WorkflowPhase = Literal["hierarchyExpansion", "drillDown", "filterScenarios"]


class FilterPlanStep(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    value: str = Field(min_length=1, max_length=500)

    @field_validator("name", "value", mode="before")
    @classmethod
    def trim_filter_plan_text(cls, value: Any) -> Any:
        return value.strip() if isinstance(value, str) else value

    @field_validator("value")
    @classmethod
    def reject_aggregate_filter_values(cls, value: str) -> str:
        normalized = re.sub(r"\s+", " ", value).strip().casefold()
        if normalized in {"all", "select all", "clear all"} or re.fullmatch(
            r"\(\s*blank\s*\)",
            normalized,
        ):
            raise ValueError("Filter plan values must be specific nonblank selections.")
        return value


def _unique_filter_plan_names(
    value: list[FilterPlanStep] | None,
) -> list[FilterPlanStep] | None:
    if value is None:
        return None
    names = [
        re.sub(r"\s+", " ", step.name).strip().casefold()
        for step in value
    ]
    if len(names) != len(set(names)):
        raise ValueError("Filter plan slicer names must be unique.")
    return value


class FilterPlanScreenshotRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mimeType: Literal["image/jpeg", "image/png", "image/webp"]
    imageBase64: str = Field(
        min_length=1,
        max_length=MAX_FILTER_SCREENSHOT_BASE64_CHARS,
    )


class ReportLinkCatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    workspace_name: str = Field(min_length=1, max_length=250)
    semantic_model_name: str = Field(default="", max_length=250)
    report_name: str = Field(min_length=1, max_length=250)

    @field_validator("workspace_name", "semantic_model_name", "report_name", mode="before")
    @classmethod
    def trim_report_link_input(cls, value: Any) -> Any:
        if not isinstance(value, str):
            raise ValueError("Report-link inputs must be text.")
        return value.strip()


class ReportDocumentMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid")

    dashboard_report_name: str = Field(min_length=1, max_length=500)
    semantic_model_name: str = Field(default="", max_length=250)
    snowflake_workspace_name: str = Field(min_length=1, max_length=250)
    gcp_workspace_name: str = Field(min_length=1, max_length=250)

    @field_validator(
        "dashboard_report_name",
        "semantic_model_name",
        "snowflake_workspace_name",
        "gcp_workspace_name",
        mode="before",
    )
    @classmethod
    def trim_report_metadata(cls, value: Any) -> Any:
        if not isinstance(value, str):
            raise ValueError("Report metadata values must be text.")
        return value.strip()


def _decode_filter_plan_screenshot(request: FilterPlanScreenshotRequest) -> bytes:
    try:
        image_bytes = base64.b64decode(request.imageBase64, validate=True)
    except (binascii.Error, ValueError) as error:
        raise HTTPException(
            status_code=422,
            detail="Screenshot image data must be valid base64.",
        ) from error

    if len(image_bytes) > MAX_FILTER_SCREENSHOT_BYTES:
        raise HTTPException(
            status_code=413,
            detail="Screenshot must be 4 MB or smaller.",
        )

    signatures = {
        "image/jpeg": image_bytes.startswith(b"\xff\xd8\xff"),
        "image/png": image_bytes.startswith(b"\x89PNG\r\n\x1a\n"),
        "image/webp": (
            len(image_bytes) >= 12
            and image_bytes[:4] == b"RIFF"
            and image_bytes[8:12] == b"WEBP"
        ),
    }
    if not signatures[request.mimeType]:
        raise HTTPException(
            status_code=415,
            detail="Screenshot content does not match its PNG, JPEG, or WebP type.",
        )
    return image_bytes


class ExtractionRequest(BaseModel):
    urlA: HttpUrl
    urlB: HttpUrl
    requirements: list[Requirement] = Field(min_length=1)
    other: str = Field(default="", max_length=4000)
    useMidscene: bool = False
    scenarioDiscovery: bool = False
    fullScenarioWorkflow: bool = False
    reportMetadata: ReportDocumentMetadata | None = None
    tabParallelism: int = Field(default=4, ge=1, le=4)
    scenarioYaml: str | None = None
    scenarioSteps: list[dict[str, Any]] | None = None
    scenarioPlans: list[dict[str, Any]] | None = None
    scenarioGeneration: dict[str, Any] | None = None
    skippedRequirements: dict[str, str] = Field(default_factory=dict)
    workflowPhases: list[WorkflowPhase] | None = None
    filterPlan: list[FilterPlanStep] | None = Field(
        default=None,
        min_length=1,
        max_length=12,
    )
    captureScreenshots: bool = True

    @field_validator("urlA", "urlB", mode="before")
    @classmethod
    def unescape_power_bi_url(cls, value: str) -> str:
        return html.unescape(str(value))

    @field_validator("urlA", "urlB")
    @classmethod
    def power_bi_url(cls, value: HttpUrl) -> HttpUrl:
        if value.scheme != "https" or value.host != "app.powerbi.com":
            raise ValueError("URLs must be HTTPS app.powerbi.com links.")
        return value

    @field_validator("requirements")
    @classmethod
    def unique_requirements(cls, value: list[Requirement]) -> list[Requirement]:
        return list(dict.fromkeys(value))

    @field_validator("workflowPhases")
    @classmethod
    def unique_workflow_phases(
        cls,
        value: list[WorkflowPhase] | None,
    ) -> list[WorkflowPhase] | None:
        return list(dict.fromkeys(value)) if value is not None else None

    @field_validator("filterPlan")
    @classmethod
    def unique_filter_plan_names(
        cls,
        value: list[FilterPlanStep] | None,
    ) -> list[FilterPlanStep] | None:
        return _unique_filter_plan_names(value)

    @model_validator(mode="after")
    def enable_filter_plan_workflow(self) -> "ExtractionRequest":
        if self.filterPlan:
            self.fullScenarioWorkflow = True
            self.requirements = list(dict.fromkeys([*self.requirements, "filters"]))
            self.workflowPhases = list(dict.fromkeys([
                *(self.workflowPhases or []),
                "filterScenarios",
            ]))
        if "filterScenarios" in (self.workflowPhases or []):
            self.requirements = list(dict.fromkeys([*self.requirements, "filters"]))
        return self


class ScenarioGenerationRequest(BaseModel):
    urlA: HttpUrl
    urlB: HttpUrl
    extraction: dict[str, Any]
    requirements: list[Requirement] = Field(
        default_factory=lambda: ["dom", "visuals"],
        min_length=1,
    )
    other: str = Field(default="", max_length=4000)
    useMidscene: bool = False
    workflowPhases: list[WorkflowPhase] | None = None
    filterPlan: list[FilterPlanStep] | None = Field(
        default=None,
        min_length=1,
        max_length=12,
    )

    @field_validator("urlA", "urlB", mode="before")
    @classmethod
    def unescape_power_bi_url(cls, value: str) -> str:
        return html.unescape(str(value))

    @field_validator("urlA", "urlB")
    @classmethod
    def power_bi_url(cls, value: HttpUrl) -> HttpUrl:
        if value.scheme != "https" or value.host != "app.powerbi.com":
            raise ValueError("URLs must be HTTPS app.powerbi.com links.")
        return value

    @field_validator("requirements")
    @classmethod
    def unique_requirements(cls, value: list[Requirement]) -> list[Requirement]:
        return list(dict.fromkeys(value))

    @field_validator("workflowPhases")
    @classmethod
    def unique_workflow_phases(
        cls,
        value: list[WorkflowPhase] | None,
    ) -> list[WorkflowPhase] | None:
        return list(dict.fromkeys(value)) if value is not None else None

    @field_validator("filterPlan")
    @classmethod
    def unique_filter_plan_names(
        cls,
        value: list[FilterPlanStep] | None,
    ) -> list[FilterPlanStep] | None:
        return _unique_filter_plan_names(value)

    @model_validator(mode="after")
    def enable_filter_plan_workflow(self) -> "ScenarioGenerationRequest":
        if self.filterPlan:
            self.requirements = list(dict.fromkeys([*self.requirements, "filters"]))
            self.workflowPhases = list(dict.fromkeys([
                *(self.workflowPhases or []),
                "filterScenarios",
            ]))
        if "filterScenarios" in (self.workflowPhases or []):
            self.requirements = list(dict.fromkeys([*self.requirements, "filters"]))
        return self


def _start_node_worker() -> None:
    global NODE_PROCESS
    environment = os.environ.copy()
    environment["PBI_UI_HOST"] = "127.0.0.1"
    environment["PBI_UI_PORT"] = str(NODE_PORT)
    storage_state = environment.get("POWERBI_STORAGE_STATE")
    if storage_state and not Path(storage_state).is_absolute():
        candidates = [Path.cwd() / storage_state, ROOT.parent / storage_state]
        existing = next((candidate for candidate in candidates if candidate.exists()), None)
        if existing is not None:
            environment["POWERBI_STORAGE_STATE"] = str(existing.resolve())
    NODE_PROCESS = subprocess.Popen(
        ["node", "server.mjs"],
        cwd=ROOT,
        env=environment,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )


def _node_is_ready() -> bool:
    try:
        with urllib.request.urlopen(f"{NODE_URL}/", timeout=1) as response:
            return response.status == 200
    except (OSError, urllib.error.URLError):
        return False


async def _wait_for_node_worker() -> None:
    deadline = time.monotonic() + NODE_START_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        if NODE_PROCESS is not None and NODE_PROCESS.poll() is not None:
            detail = "The Playwright worker exited before becoming ready."
            if NODE_PROCESS.stderr is not None:
                error = NODE_PROCESS.stderr.read().strip()
                if error:
                    detail = f"{detail} {error[-1000:]}"
            raise RuntimeError(detail)
        if _node_is_ready():
            return
        await asyncio.sleep(0.25)
    raise RuntimeError("The Playwright worker did not become ready in 30 seconds.")


def _stop_node_worker() -> None:
    global NODE_PROCESS
    if NODE_PROCESS is None:
        return
    NODE_PROCESS.terminate()
    try:
        NODE_PROCESS.wait(timeout=5)
    except subprocess.TimeoutExpired:
        NODE_PROCESS.kill()
        NODE_PROCESS.wait()
    NODE_PROCESS = None


def _forward_extraction(payload: dict[str, Any]) -> dict[str, Any]:
    encoded_payload = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        f"{NODE_URL}/api/extract",
        data=encoded_payload,
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=EXTRACTION_TIMEOUT_SECONDS) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(detail)
            detail = parsed.get("detail") or parsed.get("message") or parsed.get("error") or detail
        except json.JSONDecodeError:
            pass
        logger.error("Node extraction failed with HTTP %s: %s", error.code, detail)
        raise HTTPException(status_code=error.code, detail=detail) from error
    except TimeoutError as error:
        logger.error(
            "Node extraction exceeded the %s-second timeout.",
            EXTRACTION_TIMEOUT_SECONDS,
        )
        raise HTTPException(
            status_code=504,
            detail=(
                "Extraction is still running or exceeded the backend timeout. "
                f"Increase PBI_EXTRACTION_TIMEOUT_SECONDS above {EXTRACTION_TIMEOUT_SECONDS} "
                "for exhaustive runs."
            ),
        ) from error
    except urllib.error.URLError as error:
        raise HTTPException(status_code=503, detail="Playwright worker is unavailable.") from error
    except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError) as error:
        logger.error(
            "Node worker closed the connection for a %s-byte extraction request: %s",
            len(encoded_payload),
            error,
        )
        raise HTTPException(
            status_code=503,
            detail=(
                "Playwright worker closed the extraction connection before completing "
                "the request. Check the worker logs and retry."
            ),
        ) from error


def _forward_report_links(payload: dict[str, Any]) -> dict[str, Any]:
    encoded_payload = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        f"{NODE_URL}/api/report-links/catch",
        data=encoded_payload,
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=EXTRACTION_TIMEOUT_SECONDS) as response:
            result = json.loads(response.read().decode("utf-8"))
            if not isinstance(result, dict):
                raise HTTPException(
                    status_code=502,
                    detail="Playwright worker returned an invalid report-link result.",
                )
            return result
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(detail)
            detail = parsed.get("detail") or parsed.get("message") or parsed.get("error") or detail
        except json.JSONDecodeError:
            pass
        logger.error("Node report-link discovery failed with HTTP %s: %s", error.code, detail)
        raise HTTPException(status_code=error.code, detail=detail) from error
    except TimeoutError as error:
        logger.error(
            "Report-link discovery exceeded the %s-second timeout.",
            EXTRACTION_TIMEOUT_SECONDS,
        )
        raise HTTPException(
            status_code=504,
            detail=(
                "Report-link discovery exceeded the backend timeout. "
                f"Increase PBI_EXTRACTION_TIMEOUT_SECONDS above {EXTRACTION_TIMEOUT_SECONDS} "
                "if Power BI needs more time to load."
            ),
        ) from error
    except urllib.error.URLError as error:
        raise HTTPException(status_code=503, detail="Playwright worker is unavailable.") from error
    except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError) as error:
        logger.error(
            "Node worker closed the report-link discovery connection for a %s-byte request: %s",
            len(encoded_payload),
            error,
        )
        raise HTTPException(
            status_code=503,
            detail=(
                "Playwright worker closed the report-link discovery connection before "
                "completing the request. Check the worker logs and retry."
            ),
        ) from error


def _load_scenario() -> ExtractionRequest:
    if not SCENARIO_PATH.exists():
        raise HTTPException(status_code=404, detail=f"Scenario file not found: {SCENARIO_PATH}")
    try:
        with SCENARIO_PATH.open("r", encoding="utf-8") as file:
            config = yaml.safe_load(file) or {}
    except yaml.YAMLError as error:
        raise HTTPException(status_code=422, detail=f"Invalid scenario YAML: {error}") from error
    dashboards = config.get("dashboards")
    if not isinstance(dashboards, list) or len(dashboards) != 2:
        raise HTTPException(status_code=422, detail="Scenario YAML must define exactly two dashboards.")
    scenarios = config.get("scenarios")
    if not isinstance(scenarios, list) or not scenarios:
        raise HTTPException(status_code=422, detail="Scenario YAML must define at least one scenario.")
    declared_requirements = config.get("requirements", [])
    if not isinstance(declared_requirements, list) or any(
        not isinstance(requirement, str) for requirement in declared_requirements
    ):
        raise HTTPException(
            status_code=422,
            detail="Scenario YAML requirements must be a list of strings.",
        )
    declared_other = config.get("other", "")
    if not isinstance(declared_other, str):
        raise HTTPException(
            status_code=422,
            detail="Scenario YAML 'other' requirement must be a string.",
        )
    scenario_plans = [
        {
            "page": scenario.get("page"),
            "steps": scenario.get("steps"),
            "expect": scenario.get("expect"),
        }
        for scenario in scenarios
        if isinstance(scenario, dict)
    ]
    steps = [
        step
        for plan in scenario_plans
        for step in (plan.get("steps") if isinstance(plan.get("steps"), list) else [])
        if isinstance(step, dict)
    ]
    actions = {step.get("action") for step in steps}
    requirements: list[str] = ["dom", "visuals"]
    requirements.extend(declared_requirements)
    if actions.intersection({"find_drillable_visual", "drill_down", "drill_up"}):
        requirements.append("drillDown")
    if "expand_hierarchy" in actions:
        requirements.append("drillExpand")
    if "extract_column_headers" in actions:
        requirements.append("columnHeaders")
    if "extract_row_headers" in actions:
        requirements.append("rowHeaders")
    if "extract_values" in actions:
        requirements.append("values")
    if "extract_drill_through" in actions:
        requirements.append("drillThrough")
    if "extract_filters" in actions:
        requirements.append("filters")
    if "extract_filter_options" in actions:
        requirements.append("filterOptions")
    hints = [
        f"{scenario.get('id', 'scenario')}: {step.get('action')}. "
        f"{step.get('ai_hint', '')}".strip()
        for scenario in scenarios
        if isinstance(scenario, dict)
        for step in scenario.get("steps", [])
        if isinstance(step, dict)
    ]
    other = "\n".join(
        value for value in (declared_other, *hints) if value.strip()
    )
    requirements = include_custom_requirements(requirements, declared_other)
    try:
        return ExtractionRequest(
            urlA=dashboards[0]["url"],
            urlB=dashboards[1]["url"],
            requirements=requirements,
            other=other,
            useMidscene=any(
                scenario.get("use_midscene") is True
                for scenario in scenarios
                if isinstance(scenario, dict)
            ) or "execute_qa_workflow" in actions,
            scenarioPlans=scenario_plans,
            skippedRequirements=config.get("skipped_requirements", {}),
        )
    except (KeyError, TypeError, ValueError) as error:
        raise HTTPException(status_code=422, detail=f"Invalid scenario configuration: {error}") from error


def _scenario_from_request(request: ExtractionRequest) -> str:
    steps: list[dict[str, str]] = [
        {"action": "open_dashboard", "target": "report_url"},
        {"action": "wait_for_render", "target": "report_page"},
        {
            "action": "clear_slicer_selections",
            "target": "all_slicers",
            "ai_hint": "Clear every selected slicer and wait for report rendering to settle before initial discovery. Keep the right-side Power BI Filters pane hidden; it is not a slicer or validation filter.",
        },
        {
            "action": "initial_discovery",
            "target": "report_page",
            "ai_hint": "Inventory visible pages, visuals, controls, filters, and interaction affordances.",
        },
        {"action": "extract_dom", "target": "report_page"},
    ]
    if "allReportFeatures" in request.requirements and not request.useMidscene:
        steps.append({
            "action": "extract_all_report_features",
            "target": "report_page",
            "ai_hint": "Extract every visible DOM feature and preserve labels, roles, geometry, and visual identity.",
        })
    step_map: dict[str, tuple[str, str]] = {
        "dom": ("extract_dom", "report_page"),
        "visuals": ("extract_visuals", "report_page"),
        "columnHeaders": ("extract_column_headers", "table_or_matrix"),
        "rowHeaders": ("extract_row_headers", "table_or_matrix"),
        "values": ("extract_values", "table_or_matrix"),
        "filters": ("extract_filters", "report_page"),
        "filterOptions": ("extract_filter_options", "report_page"),
        "drillThrough": ("extract_drill_through", "visual_container"),
    }
    selected_requirements = [] if request.useMidscene else request.requirements
    for requirement in selected_requirements:
        if requirement in {"allReportFeatures", "dom"}:
            continue
        if requirement in step_map:
            action, target = step_map[requirement]
            ai_hint = {
                "columnHeaders": (
                    "Use the live Scroll right control until the header view stops changing, "
                    "capture each view, then merge overlapping headers in their original order."
                ),
                "filterOptions": (
                    "Open each slicer dropdown, capture every checkbox option while scrolling to the end and back up, "
                    "then close it without changing selections."
                ),
            }.get(requirement, f"Extract the requested {requirement} information.")
            steps.append({
                "action": action,
                "target": target,
                "ai_hint": ai_hint,
            })
        elif requirement == "drillDown":
            steps.extend([
                {
                    "action": "find_drillable_visual",
                    "target": "visual_container",
                    "ai_hint": "Find a visible visual with a drill-down control.",
                },
                {
                    "action": "drill_down",
                    "target": "data_point_or_hierarchy",
                    "ai_hint": "Drill down one hierarchy level and wait for the visual to render.",
                },
            ])
        elif requirement == "drillExpand":
            steps.append({
                "action": "expand_hierarchy",
                "target": "data_point_or_hierarchy",
                "ai_hint": "Expand the visible hierarchy one level while preserving the parent row.",
            })
    if (
        re.search(r"\bscroll(?:ing)?\b", request.other, re.IGNORECASE)
        and re.search(r"\b(?:report|dashboard|page)\b", request.other, re.IGNORECASE)
        and re.search(r"\bvertical(?:ly)?\b", request.other, re.IGNORECASE)
    ):
        steps.append({
            "action": "scroll_report_page",
            "target": "report_page",
            "ai_hint": "Scroll vertically through the report page and capture each viewport state.",
        })
    if request.useMidscene or (
        request.filterPlan and
        all(phase == "filterScenarios" for phase in request.workflowPhases or [])
    ):
        steps.append({
            "action": "execute_qa_workflow",
            "target": "current_report_page",
            "ai_hint": "Apply the explicitly supplied cumulative filter plan using live Playwright interactions; do not invent filter names or values."
            if request.filterPlan and not request.useMidscene
            else (
                "Run selected phases in order: drill down and capture each confirmed level if selected; "
                "for expansion, Drill up to the top without an extra report reset or slicer clear between "
                "hierarchy phases, then expand one level at a time to the verified terminal level and "
                "capture hierarchy headers plus a screenshot only at that final level; then run filter "
                "scenarios if selected."
            ),
        })
    steps.append({"action": "capture_screenshot", "target": "report_page"})
    scenario = {
        "id": "generated_dashboard_validation",
        "source": "generator/template:dom_feature_extraction",
        "page": "current_report_page",
        "visual": "all_visuals",
        "steps": steps,
        "expect": [
            {"same_layout": True},
            {"same_visual_structure": True},
            {"same_interaction_controls": True},
        ],
        "compare_values": "values" in request.requirements,
    }
    config = {
        "name": "powerbi-dashboard-comparison-scenario",
        "dashboards": [
            {"name": "Dashboard A", "url": str(request.urlA)},
            {"name": "Dashboard B", "url": str(request.urlB)},
        ],
        "scenarios": [scenario],
    }
    request.scenarioSteps = steps
    return yaml.safe_dump(config, sort_keys=False, allow_unicode=False)


@asynccontextmanager
async def lifespan(_: FastAPI):
    _start_node_worker()
    await _wait_for_node_worker()
    try:
        yield
    finally:
        _stop_node_worker()


app = FastAPI(
    title="Power BI DOM Feature Extractor",
    version="1.0.0",
    description="FastAPI backend for Midscene and Playwright Power BI extraction.",
    lifespan=lifespan,
)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "worker": "ready" if _node_is_ready() else "unavailable"}


@app.post("/api/filter-plan/from-screenshot")
async def extract_filter_plan_screenshot(
    request: FilterPlanScreenshotRequest,
) -> dict[str, Any]:
    image_bytes = _decode_filter_plan_screenshot(request)
    try:
        return await extract_filter_plan_from_image(image_bytes, request.mimeType)
    except FilterPlanImageError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except ScenarioGenerationError as error:
        logger.error("Screenshot filter extraction failed: %s", error)
        raise HTTPException(status_code=502, detail=str(error)) from error


@app.get("/api/scenario")
async def scenario() -> dict[str, Any]:
    request = _load_scenario()
    return {
        "file": str(SCENARIO_PATH),
        "urlA": str(request.urlA),
        "urlB": str(request.urlB),
        "requirements": request.requirements,
        "other": request.other,
        "useMidscene": request.useMidscene,
    }


@app.post("/api/scenario/generate")
async def generate_scenario(request: ScenarioGenerationRequest) -> dict[str, Any]:
    requirements = include_custom_requirements(request.requirements, request.other)
    try:
        scenario_yaml, model, inventory, repair_attempts = await generate_scenario_yaml(
            str(request.urlA),
            str(request.urlB),
            request.extraction,
            request.other,
            requirements,
            request.useMidscene,
            request.workflowPhases,
            [step.model_dump() for step in request.filterPlan]
            if request.filterPlan
            else None,
        )
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except ScenarioGenerationError as error:
        logger.error("Vertex AI scenario generation failed: %s", error)
        raise HTTPException(status_code=502, detail=str(error)) from error

    output_directory = ROOT.parent / "output" / "generated_scenarios"
    output_directory.mkdir(parents=True, exist_ok=True)
    scenario_path = output_directory / f"vertex-scenario-{time.time_ns()}.yml"
    scenario_path.write_text(scenario_yaml, encoding="utf-8")
    parsed_scenario = yaml.safe_load(scenario_yaml)
    generated_scenarios = parsed_scenario["scenarios"]
    scenario_sources = list(dict.fromkeys(
        scenario.get("source", "")
        for scenario in generated_scenarios
        if scenario.get("source")
    ))
    return {
        "provider": "Vertex AI via Google ADK",
        "model": model,
        "source": ", ".join(scenario_sources),
        "scenarioYaml": scenario_yaml,
        "scenarioPath": str(scenario_path),
        "inventorySummary": inventory,
        "requirements": parsed_scenario.get("requirements", request.requirements),
        "skippedRequirements": parsed_scenario.get("skipped_requirements", {}),
        "scenarioWatchdog": {
            "status": "validated",
            "mode": "enforce",
            "repairAttempts": repair_attempts,
            "stages": [
                {
                    "stage": "initial_dom_validation",
                    "status": "passed",
                    "pageCount": len(inventory),
                },
                {
                    "stage": "scenario_plan_validation",
                    "status": "passed",
                    "scenarioCount": len(generated_scenarios),
                    "repairAttempts": repair_attempts,
                },
            ],
        },
        "scenarioPlans": [
            {
                "page": scenario["page"],
                "steps": scenario["steps"],
                "expect": scenario["expect"],
            }
            for scenario in generated_scenarios
        ],
    }


@app.post("/api/report-links/catch")
async def catch_report_links(request: ReportLinkCatchRequest) -> dict[str, Any]:
    return await asyncio.to_thread(
        _forward_report_links,
        request.model_dump(),
    )


@app.post("/api/extract")
async def extract(request: ExtractionRequest) -> dict[str, Any]:
    payload = request.model_dump(mode="json", exclude={"reportMetadata"})
    result = await asyncio.to_thread(_forward_extraction, payload)
    if request.reportMetadata is not None:
        result["reportMetadata"] = request.reportMetadata.model_dump(mode="json")
    if request.scenarioGeneration:
        result["scenarioGeneration"] = request.scenarioGeneration
    if request.scenarioDiscovery:
        return result
    return await asyncio.to_thread(write_report_artifacts, result)


@app.post("/api/extract/scenario")
async def extract_scenario(request: ExtractionRequest | None = None) -> dict[str, Any]:
    if request is not None:
        request.scenarioYaml = _scenario_from_request(request)
    else:
        request = _load_scenario()
    return await extract(request)


RUN_ID_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z")
RUN_HISTORY_LIMIT = 50
RUN_HISTORY_ARTIFACTS = (
    "scenario_generation.yml",
    "comparison.json",
    "final_report.xlsx",
    "visual_differences_report.xlsx",
    DOCX_REPORT_FILENAME,
    HIERARCHY_EXPORTS_ARCHIVE_FILENAME,
)


def _read_run_history_json(path: Path) -> dict[str, Any] | None:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        logger.exception("Could not read saved run history file %s", path)
        raise HTTPException(
            status_code=500,
            detail="Saved run history could not be read.",
        ) from error
    if not isinstance(payload, dict):
        logger.error("Saved run history file is not a JSON object: %s", path)
        raise HTTPException(
            status_code=500,
            detail="Saved run history contains an invalid record.",
        )
    return payload


@app.get("/api/runs")
def list_runs() -> dict[str, Any]:
    runs_directory = ROOT.parent / "output" / "runs"
    try:
        run_directories = sorted(
            (
                path
                for path in runs_directory.iterdir()
                if path.is_dir()
                and not path.is_symlink()
                and RUN_ID_PATTERN.fullmatch(path.name)
            ),
            key=lambda path: path.name,
            reverse=True,
        )
    except FileNotFoundError:
        return {"runs": [], "totalCount": 0}
    except OSError as error:
        logger.exception("Could not list saved validation runs")
        raise HTTPException(
            status_code=500,
            detail="Saved run history could not be loaded.",
        ) from error

    total_count = len(run_directories)
    runs = []
    for run_directory in run_directories[:RUN_HISTORY_LIMIT]:
        request = _read_run_history_json(run_directory / "request.json")
        comparison = _read_run_history_json(run_directory / "comparison.json")
        scenario_generation = (
            request.get("scenarioGeneration")
            if request is not None
            else None
        )
        generation_watchdog = (
            scenario_generation.get("scenarioWatchdog")
            if isinstance(scenario_generation, dict)
            else None
        )
        scenario_status = (
            generation_watchdog.get("status")
            if isinstance(generation_watchdog, dict)
            else None
        )
        if not isinstance(scenario_status, str) or not scenario_status:
            scenario_status = "Not recorded"

        if comparison is None:
            result_status = "Incomplete"
        else:
            result_status = comparison.get("status")
            if (
                not isinstance(result_status, str)
                or result_status not in {"Pass", "Fail", "Unable to Verify"}
            ):
                result_status = "Unable to Verify"

        def page_count(field: str) -> int | None:
            value = (comparison or {}).get(field)
            return value if type(value) is int and value >= 0 else None

        runs.append({
            "runId": run_directory.name,
            "status": result_status,
            "scenarioStatus": scenario_status,
            "basePageCount": page_count("tab_count_a"),
            "comparePageCount": page_count("tab_count_b"),
            "artifacts": [
                filename
                for filename in RUN_HISTORY_ARTIFACTS
                if (run_directory / filename).is_file()
            ],
        })
    return {"runs": runs, "totalCount": total_count}


@app.get("/api/runs/{run_id}/artifacts/{filename}")
async def get_run_artifact(run_id: str, filename: str) -> FileResponse:
    if not RUN_ID_PATTERN.fullmatch(run_id):
        raise HTTPException(status_code=404, detail="Run artifact not found.")
    if filename not in {
        "scenario_generation.yml",
        "comparison.json",
        "final_report.xlsx",
        "visual_differences_report.xlsx",
        DOCX_REPORT_FILENAME,
        HIERARCHY_EXPORTS_ARCHIVE_FILENAME,
    }:
        raise HTTPException(status_code=404, detail="Run artifact not found.")
    artifact_path = ROOT.parent / "output" / "runs" / run_id / filename
    if not artifact_path.is_file():
        raise HTTPException(status_code=404, detail="Run artifact not found.")
    media_types = {
        ".json": "application/json",
        ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".zip": "application/zip",
        ".yml": "text/yaml",
    }
    media_type = media_types[Path(filename).suffix]
    return FileResponse(artifact_path, media_type=media_type, filename=filename)


app.mount("/", StaticFiles(directory=ROOT / "public", html=True), name="ui")
