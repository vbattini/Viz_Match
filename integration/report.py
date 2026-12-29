"""Comparison summaries and detailed Excel reporting for Power BI extraction runs."""

from __future__ import annotations

import json
import logging
import re
import xml.etree.ElementTree as ET
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile
from collections import Counter
from pathlib import Path
from typing import Any, Iterable

import yaml
from openpyxl import Workbook, load_workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.utils.exceptions import InvalidFileException

from docx_report import DOCX_REPORT_FILENAME, generate_docx_report


logger = logging.getLogger(__name__)
HIERARCHY_EXPORTS_ARCHIVE_FILENAME = "hierarchy_data_exports.zip"

FEATURE_KEYS = (
    "visuals",
    "filters",
    "columnHeaders",
    "rowHeaders",
    "values",
    "drillDown",
    "drillThrough",
    "drillExpand",
)

DOM_FIELDS = (
    "tag",
    "role",
    "ariaColIndex",
    "text",
    "ariaLabel",
    "title",
    "name",
    "id",
    "className",
    "associatedVisual",
    "x",
    "y",
    "width",
    "height",
    "ariaExpanded",
    "ariaHasPopup",
    "disabled",
    "isApplicationChrome",
)

FEATURE_SHEETS = (
    ("visuals", "Visuals"),
    ("filters", "Filters"),
    ("columnHeaders", "Column Headers"),
    ("rowHeaders", "Row Headers"),
    ("values", "Values"),
    ("drillDown", "Drill Down"),
    ("drillThrough", "Drill Through"),
    ("drillExpand", "Drill Expand"),
)
REPORT_FILENAME = "visual_differences_report.xlsx"
_FILTER_SELECTION_PASS_OBSERVATION = (
    "The selected filter value matches on both dashboards "
    "(case-sensitive comparison). Visual rendering is assessed separately in "
    "the Visual & Functional Validation Log."
)
_FILTER_WORKFLOW_PASS_OBSERVATION = (
    "The filter was applied successfully, and its selected value matches on "
    "both dashboards (case-sensitive comparison). Visual rendering is assessed "
    "separately in the Visual & Functional Validation Log."
)
_FILTER_AND_VISUAL_PASS_OBSERVATION = (
    "The filter was applied successfully, its selected value matched on both "
    "dashboards, and all captured visual rendering states matched."
)
_EXCEL_CONTROL_CHARACTERS = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F]")

_HEADER_FILL = PatternFill("solid", fgColor="006F5B")
_HEADER_FONT = Font(bold=True, color="FFFFFF")
_PASS_FILL = PatternFill("solid", fgColor="E2F0D9")
_FAIL_FILL = PatternFill("solid", fgColor="FCE4D6")
_UNVERIFIED_FILL = PatternFill("solid", fgColor="FFF2CC")
_WRAP_ALIGNMENT = Alignment(wrap_text=True, vertical="top")


def _dom_snapshot(tab: dict[str, Any]) -> dict[str, Any]:
    snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
    initial = snapshots[0].get("dom") or {} if snapshots else tab.get("dom") or {}
    final_dom = tab.get("dom") or {}
    final_header_snapshot = next(
        (
            snapshot
            for snapshot in reversed(snapshots)
            if snapshot.get("state") == "workflow-final-interaction-state"
        ),
        None,
    )
    final_header_dom = (
        final_header_snapshot.get("dom")
        if isinstance(final_header_snapshot, dict)
        else None
    )
    final_row_headers = (
        final_header_dom.get("rowHeaders")
        if isinstance(final_header_dom, dict)
        else None
    )
    if not isinstance(final_row_headers, list):
        final_row_headers = final_dom.get("rowHeaders")
    if isinstance(final_row_headers, list):
        initial = dict(initial)
        initial["rowHeaders"] = final_row_headers
    scroll_capture = final_dom.get("columnHeaderScroll")
    initial_headers = initial.get("columnHeaders")
    if isinstance(scroll_capture, dict) and (
        not snapshots
        or not isinstance(initial_headers, list)
        or not initial_headers
    ):
        initial = dict(initial)
        initial["columnHeaders"] = final_dom.get("columnHeaders") or []
        initial["columnHeaderScroll"] = scroll_capture
        initial["columnHeaderScrollSnapshots"] = (
            final_dom.get("columnHeaderScrollSnapshots") or []
        )
    slicer_scroll = final_dom.get("slicerOptionScroll")
    if isinstance(slicer_scroll, dict):
        initial = dict(initial)
        initial["slicerOptionScroll"] = slicer_scroll
    return initial


def _feature_count(dom: dict[str, Any], key: str) -> int:
    value = dom.get(key)
    if key == "visuals" and (not isinstance(value, list) or not value):
        features = dom.get("domFeatures")
        value = features.get("visualContainers") if isinstance(features, dict) else value
    if not isinstance(value, list):
        return 0
    if key == "rowHeaders":
        def has_text(item: Any) -> bool:
            if isinstance(item, dict):
                item = item.get("text") or item.get("textWithLineBreaks")
            return bool(str(item or "").strip())

        return sum(has_text(item) for item in value)
    return len(value)


def _tab_result(base: dict[str, Any], compare: dict[str, Any]) -> dict[str, Any]:
    base_dom = _dom_snapshot(base)
    compare_dom = _dom_snapshot(compare)
    capture_ok = base.get("status") == "ok" and compare.get("status") == "ok"
    features = []
    for key in FEATURE_KEYS:
        base_count = _feature_count(base_dom, key)
        compare_count = _feature_count(compare_dom, key)
        if not capture_ok or (base_count == 0 and compare_count == 0):
            feature_result = "Unable to Verify"
        elif base_count == compare_count:
            feature_result = "Pass"
        elif (
            key == "columnHeaders"
            and (base_dom.get("columnHeaderScroll") or {}).get("complete") is True
            and (compare_dom.get("columnHeaderScroll") or {}).get("complete") is True
        ):
            feature_result = "Fail"
        else:
            feature_result = "Unable to Verify"
        features.append({
            "feature": key,
            "base_count": base_count,
            "compare_count": compare_count,
            "result": feature_result,
        })
    return {
        "tab_index": base.get("tabIndex", compare.get("tabIndex")),
        "tab_name_base": base.get("tabName", ""),
        "tab_name_compare": compare.get("tabName", ""),
        "base_status": base.get("status", "error"),
        "compare_status": compare.get("status", "error"),
        "features": features,
    }


def _normalized_page_name(value: Any) -> str:
    normalized = re.sub(r"\s+selected$", "", str(value or ""), flags=re.IGNORECASE)
    normalized = re.sub(r"\bgcp\b", " ", normalized, flags=re.IGNORECASE)
    return re.sub(r"\s+", " ", normalized).strip().casefold()


def _visual_identity(visual: dict[str, Any]) -> str | None:
    for key in ("visualTitle", "title", "ariaLabel", "dataVisualId", "id"):
        value = visual.get(key)
        if isinstance(value, str) and value.strip():
            return re.sub(r"\s+", " ", value).strip().casefold()
    return None


def _layout_assertion(base: dict[str, Any], compare: dict[str, Any]) -> dict[str, Any]:
    base_dom = _dom_snapshot(base)
    compare_dom = _dom_snapshot(compare)
    base_visuals = base_dom.get("visuals")
    compare_visuals = compare_dom.get("visuals")
    if not isinstance(base_visuals, list) or not base_visuals:
        base_visuals = (base_dom.get("domFeatures") or {}).get("visualContainers")
    if not isinstance(compare_visuals, list) or not compare_visuals:
        compare_visuals = (compare_dom.get("domFeatures") or {}).get("visualContainers")
    if not isinstance(base_visuals, list) or not isinstance(compare_visuals, list):
        return {
            "assertion": "same_layout",
            "status": "Unable to Verify",
            "detail": "Visual geometry was not captured on both dashboards.",
        }
    if len(base_visuals) != len(compare_visuals):
        return {
            "assertion": "same_layout",
            "status": "Unable to Verify",
            "detail": "Visual counts differ, so layout correspondence cannot be established.",
        }
    base_by_identity: dict[str, dict[str, Any]] = {}
    compare_by_identity: dict[str, dict[str, Any]] = {}
    for visual, destination in (
        *((visual, base_by_identity) for visual in base_visuals),
        *((visual, compare_by_identity) for visual in compare_visuals),
    ):
        if not isinstance(visual, dict):
            return {
                "assertion": "same_layout",
                "status": "Unable to Verify",
                "detail": "A visual geometry record is malformed.",
            }
        identity = _visual_identity(visual)
        if not identity or identity in destination:
            return {
                "assertion": "same_layout",
                "status": "Unable to Verify",
                "detail": "Visual identities are missing or ambiguous.",
            }
        destination[identity] = visual
    if base_by_identity.keys() != compare_by_identity.keys():
        return {
            "assertion": "same_layout",
            "status": "Unable to Verify",
            "detail": "Visual identities could not be paired across dashboards.",
        }
    geometry_fields = ("x", "y", "width", "height")
    for identity, base_visual in base_by_identity.items():
        compare_visual = compare_by_identity[identity]
        if any(
            not isinstance(base_visual.get(field), (int, float))
            or not isinstance(compare_visual.get(field), (int, float))
            for field in geometry_fields
        ):
            return {
                "assertion": "same_layout",
                "status": "Unable to Verify",
                "detail": f"Geometry is incomplete for visual '{identity}'.",
            }
        if any(base_visual[field] != compare_visual[field] for field in geometry_fields):
            return {
                "assertion": "same_layout",
                "status": "Fail",
                "detail": f"Captured position or dimensions differ for visual '{identity}'.",
            }
    return {
        "assertion": "same_layout",
        "status": "Pass",
        "detail": "All paired visual positions and dimensions match exactly.",
    }


def _scenario_expectation_results(result: dict[str, Any]) -> list[dict[str, Any]]:
    plans = result.get("scenarioExpectations")
    reports = result.get("reports") or []
    if not isinstance(plans, list) or not plans or len(reports) < 2:
        return []
    base_tabs = reports[0].get("tabs") or []
    compare_tabs = reports[1].get("tabs") or []
    outcomes = []
    for plan in plans:
        if not isinstance(plan, dict):
            outcomes.append({
                "page": "",
                "status": "Unable to Verify",
                "checks": [{"assertion": "scenario_expectation", "status": "Unable to Verify"}],
            })
            continue
        page = str(plan.get("page") or "")
        page_key = _normalized_page_name(page)
        base_matches = [tab for tab in base_tabs if _normalized_page_name(tab.get("tabName")) == page_key]
        compare_matches = [
            tab for tab in compare_tabs
            if _normalized_page_name(tab.get("tabName")) == page_key
        ]
        if len(base_matches) != 1 or len(compare_matches) != 1:
            outcomes.append({
                "page": page,
                "status": "Unable to Verify",
                "checks": [{
                    "assertion": "page_pairing",
                    "status": "Unable to Verify",
                    "detail": "The expected page is missing or ambiguous on one dashboard.",
                }],
            })
            continue
        base_tab, compare_tab = base_matches[0], compare_matches[0]
        feature_results = {
            feature["feature"]: feature
            for feature in _tab_result(base_tab, compare_tab)["features"]
        }
        checks = []

        def feature_group_assertion(
            assertion: str,
            keys: tuple[str, ...],
            detail: str,
        ) -> dict[str, Any]:
            if base_tab.get("status") != "ok" or compare_tab.get("status") != "ok":
                status = "Unable to Verify"
            else:
                records = [feature_results.get(key) for key in keys]
                if any(record is None for record in records):
                    status = "Unable to Verify"
                elif any(record["result"] == "Fail" for record in records):
                    status = "Fail"
                elif any(
                    record["result"] != "Pass" or record["base_count"] == 0
                    for record in records
                ):
                    status = "Unable to Verify"
                else:
                    status = "Pass"
            return {"assertion": assertion, "status": status, "detail": detail}

        def row_header_assertion() -> dict[str, Any]:
            base_headers = _captured_row_headers(base_tab, include_final_dom=True)
            compare_headers = _captured_row_headers(compare_tab, include_final_dom=True)
            if (
                base_tab.get("status") != "ok"
                or compare_tab.get("status") != "ok"
                or base_headers is None
                or compare_headers is None
            ):
                status = "Unable to Verify"
                detail = "Final-workflow row-header evidence is missing on one or both dashboards."
            elif not base_headers and not compare_headers:
                status = "Unable to Verify"
                detail = "No row-header labels were captured on either dashboard."
            elif [
                _normalized_comparison_text(value) for value in base_headers
            ] == [
                _normalized_comparison_text(value) for value in compare_headers
            ]:
                status = "Pass"
                detail = (
                    "Final-workflow row headers match in display order "
                    "with case-sensitive comparison."
                )
            else:
                status = "Fail"
                detail = (
                    "Final-workflow row headers differ in label or display order. "
                    f"Dashboard A: {'; '.join(base_headers) or 'none'}; "
                    f"Dashboard B: {'; '.join(compare_headers) or 'none'}."
                )
            final_status = status
            hierarchy_details = []
            hierarchy_statuses = []
            hierarchy_states = sorted(
                {
                    state
                    for state in (
                        set(_hierarchy_row_header_states(base_tab))
                        | set(_hierarchy_row_header_states(compare_tab))
                    )
                    if state.startswith("workflow-hierarchy_expansion-")
                },
                key=lambda state: (
                    0 if state.startswith("workflow-drill_down-") else 1,
                    int(state.rsplit("-", 1)[-1]),
                ),
            )
            for state in hierarchy_states:
                state_base = _captured_row_headers(base_tab, state=state)
                state_compare = _captured_row_headers(compare_tab, state=state)
                level_match = re.fullmatch(
                    r"workflow-(drill_down|hierarchy_expansion)-(\d+)",
                    state,
                )
                stage_label = (
                    "Drill-down" if level_match.group(1) == "drill_down"
                    else "Hierarchy expansion"
                )
                state_label = f"{stage_label} level {level_match.group(2)}"
                if (
                    base_tab.get("status") != "ok"
                    or compare_tab.get("status") != "ok"
                    or state_base is None
                    or state_compare is None
                ):
                    state_status = "Unable to Verify"
                elif not state_base and not state_compare:
                    state_status = "Unable to Verify"
                elif [
                    _normalized_comparison_text(value) for value in state_base
                ] == [
                    _normalized_comparison_text(value) for value in state_compare
                ]:
                    state_status = "Pass"
                else:
                    state_status = "Fail"
                hierarchy_statuses.append(state_status)
                hierarchy_details.append(
                    f"{state_label}: {state_status} "
                    f"(Dashboard A: {'; '.join(state_base or []) or 'none'}; "
                    f"Dashboard B: {'; '.join(state_compare or []) or 'none'})"
                )
            if "Fail" in [final_status, *hierarchy_statuses]:
                status = "Fail"
            elif "Unable to Verify" in [final_status, *hierarchy_statuses]:
                status = "Unable to Verify"
            else:
                status = "Pass"
            if hierarchy_details:
                detail = (
                    f"{detail} Row headers after settled hierarchy refreshes: "
                    + "; ".join(hierarchy_details)
                    + "."
                )
            return {
                "assertion": "same_row_headers",
                "status": status,
                "detail": detail,
            }

        expected = plan.get("expect") or []
        if not isinstance(expected, list) or not expected:
            checks.append({
                "assertion": "expectation_contract",
                "status": "Unable to Verify",
                "detail": "No generated comparison assertions were returned.",
            })
        else:
            for expectation in expected:
                if not isinstance(expectation, dict):
                    checks.append({
                        "assertion": "expectation_contract",
                        "status": "Unable to Verify",
                        "detail": "A generated expectation record is malformed.",
                    })
                    continue
                if expectation.get("same_visual_structure") is True:
                    checks.append(feature_group_assertion(
                        "same_visual_structure",
                        ("visuals", "columnHeaders"),
                        "Initial visual and column-header inventories must be captured; header-count differences require complete captures to confirm.",
                    ))
                if expectation.get("same_interaction_controls") is True:
                    checks.append(feature_group_assertion(
                        "same_interaction_controls",
                        ("filters", "drillDown", "drillThrough", "drillExpand"),
                        "Filter and hierarchy-control inventories must be captured and have matching counts.",
                    ))
                if expectation.get("same_row_headers") is True:
                    checks.append(row_header_assertion())
                if expectation.get("same_layout") is True:
                    checks.append(_layout_assertion(base_tab, compare_tab))
        statuses = [check["status"] for check in checks]
        status = (
            "Fail" if "Fail" in statuses
            else "Unable to Verify" if not statuses or "Unable to Verify" in statuses
            else "Pass"
        )
        outcomes.append({"page": page, "status": status, "checks": checks})
    return outcomes


def compare_reports(result: dict[str, Any]) -> dict[str, Any]:
    reports = result.get("reports") or []
    base = reports[0] if len(reports) > 0 else {}
    compare = reports[1] if len(reports) > 1 else {}
    base_tabs = base.get("tabs") or []
    compare_tabs = compare.get("tabs") or []
    logger.info(
        "Comparing reports: baseTabs=%s compareTabs=%s",
        len(base_tabs),
        len(compare_tabs),
    )
    tab_results = []
    for index in range(max(len(base_tabs), len(compare_tabs))):
        if index >= len(base_tabs) or index >= len(compare_tabs):
            tab_results.append({
                "tab_index": index,
                "result": "Fail",
                "observation": "The tab exists on only one dashboard.",
            })
            continue
        tab_results.append(_tab_result(base_tabs[index], compare_tabs[index]))
    screenshots = []
    screenshot_coverage = []
    missing_scenario_plans = []
    for dashboard_index, report in enumerate(reports[:2]):
        for tab in report.get("tabs") or []:
            if tab.get("scenarioPlanStatus") == "missing":
                missing_scenario_plans.append({
                    "dashboard_index": dashboard_index,
                    "tab_index": tab.get("tabIndex"),
                    "page": tab.get("tabName") or "Report",
                })
            snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
            initial_snapshot = next(
                (snapshot for snapshot in snapshots if snapshot.get("state") == "initial"),
                {},
            )
            initial_screenshot = initial_snapshot.get("screenshot") or {}
            screenshot_requested = (
                (tab.get("artifacts") or {}).get("screenshots") or {}
            ).get("enabled") is True
            screenshot_captured = bool(
                initial_screenshot.get("path") and not initial_screenshot.get("error")
            )
            screenshot_coverage.append({
                "dashboard_index": dashboard_index,
                "tab_index": tab.get("tabIndex"),
                "page": tab.get("tabName") or "Report",
                "requested": screenshot_requested,
                "captured": screenshot_captured,
                "path": initial_screenshot.get("path", ""),
                "error": initial_screenshot.get("error", ""),
            })
            for snapshot in snapshots:
                screenshot = snapshot.get("screenshot") or {}
                if screenshot.get("path") and not screenshot.get("error"):
                    screenshots.append({
                        "dashboard_index": dashboard_index,
                        "tab_index": tab.get("tabIndex"),
                        "page": tab.get("tabName") or "Report",
                        "state": snapshot.get("state"),
                        "path": screenshot["path"],
                    })
    screenshot_capture_requested = any(
        item["requested"] for item in screenshot_coverage
    )
    missing_screenshots = [
        item for item in screenshot_coverage
        if item["requested"] and not item["captured"]
    ]
    reports_captured = len(reports) >= 2 and all(
        report.get("status") == "ok"
        and all(tab.get("status") == "ok" for tab in (report.get("tabs") or []))
        for report in reports[:2]
    ) and bool(base_tabs) and bool(compare_tabs)
    watchdog_status = (result.get("scenarioWatchdog") or {}).get("status")
    generated_run = bool(result.get("scenarioGeneration"))
    watchdog_incomplete = watchdog_status in {"blocked", "incomplete"} or (
        generated_run and watchdog_status != "completed"
    )
    workflow_statuses = [
        (tab.get("scenarioExecution") or {}).get("workflowStatus")
        for report in reports[:2]
        for tab in report.get("tabs") or []
        if (tab.get("scenarioExecution") or {}).get("workflowStatus")
    ]
    workflow_complete = not workflow_statuses or all(
        status == "completed" for status in workflow_statuses
    )
    expectation_results = _scenario_expectation_results(result)
    row_header_comparisons = _row_header_data_comparisons(result)
    hierarchy_export_comparisons = _hierarchy_export_data_comparisons(result)
    if (
        not reports_captured
        or not workflow_complete
        or watchdog_incomplete
        or bool(missing_screenshots)
    ):
        overall_status = "Unable to Verify"
    elif any(expectation.get("status") == "Fail" for expectation in expectation_results):
        overall_status = "Fail"
    elif any(expectation.get("status") != "Pass" for expectation in expectation_results):
        overall_status = "Unable to Verify"
    elif len(base_tabs) != len(compare_tabs):
        overall_status = "Fail"
    elif any(
        feature["result"] != "Pass"
        for tab in tab_results
        for feature in tab.get("features", [])
    ):
        overall_status = "Unable to Verify"
    else:
        overall_status = "Pass"
    comparison = {
        "dashboard_a": base.get("url"),
        "dashboard_b": compare.get("url"),
        "tab_count_a": len(base_tabs),
        "tab_count_b": len(compare_tabs),
        "tabs": tab_results,
        "screenshots": screenshots,
        "screenshot_coverage": screenshot_coverage,
        "row_header_comparisons": row_header_comparisons,
        "hierarchy_export_comparisons": hierarchy_export_comparisons,
        "missing_scenario_plans": missing_scenario_plans,
        "scenario_expectations": expectation_results,
        "status": overall_status,
        "limitations": [
            "This comparison evaluates extracted DOM structure and feature counts.",
            "Hierarchy row-header lists are compared per captured state as data evidence; other cell values are not compared.",
            "Final-export hierarchy row-header paths are compared separately from measure/value columns; the row-header field boundary is inferred from label-bearing columns followed by numeric-only columns.",
            "Final-level Power BI Data with current layout exports are compared separately as data evidence; export differences do not determine visual Pass/Fail.",
            "Power BI exports can include hierarchy data beyond the currently visible drill level; results reflect the actual downloaded file.",
            "Visual screenshot appearance and business-value correctness require evidence-specific checks.",
        ] + (
            [
                "Initial screenshots were not captured for: " + ", ".join(
                    f"Dashboard {item['dashboard_index'] + 1} / {item['page']}"
                    for item in missing_screenshots
                ) + ".",
            ]
            if screenshot_capture_requested and missing_screenshots else []
        ) + (
            [
                "Generated scenario coverage is missing for: " + ", ".join(
                    f"Dashboard {item['dashboard_index'] + 1} / {item['page']}"
                    for item in missing_scenario_plans
                ) + ". Those pages were captured read-only.",
            ]
            if missing_scenario_plans else []
        ) + (
            ["One or more workflow stages failed, were unsupported, or could not be verified."]
            if not workflow_complete else []
        ) + (
            ["The scenario watchdog blocked or marked execution incomplete."]
            if watchdog_incomplete else []
        ),
    }
    logger.info(
        "Comparison finished: status=%s tabs=%s",
        comparison.get("status"),
        len(tab_results),
    )
    return comparison


def _excel_value(value: Any) -> Any:
    if value is None:
        return "null"
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, str):
        return _EXCEL_CONTROL_CHARACTERS.sub("", value)
    if isinstance(value, (int, float, bool)):
        return value
    return str(value)


def _excel_cell(sheet: Any, value: Any, wrap_text: bool = False) -> Any:
    value = _excel_value(value)
    if isinstance(value, str):
        cell = WriteOnlyCell(sheet, value=value)
        cell.data_type = "s"
        if wrap_text:
            cell.alignment = _WRAP_ALIGNMENT
        return cell
    return value


def _write_sheet(
    workbook: Workbook,
    title: str,
    headers: list[str],
    rows: Iterable[list[Any]],
    result_column: int | None = None,
    wrap_text: bool = False,
    column_widths: list[int] | None = None,
) -> None:
    sheet = workbook.create_sheet(title=title)
    sheet.freeze_panes = "A2"
    sheet.sheet_view.showGridLines = False
    for index, header in enumerate(headers, start=1):
        sheet.column_dimensions[get_column_letter(index)].width = (
            column_widths[index - 1]
            if column_widths and index <= len(column_widths)
            else min(max(len(header) + 2, 14), 44)
        )
    header_cells = []
    for header in headers:
        cell = WriteOnlyCell(sheet, value=header)
        cell.data_type = "s"
        cell.font = _HEADER_FONT
        cell.fill = _HEADER_FILL
        header_cells.append(cell)
    sheet.append(header_cells)
    row_count = 1
    for values in rows:
        cells = [_excel_cell(sheet, value, wrap_text=wrap_text) for value in values]
        if result_column is not None and result_column < len(cells):
            result = values[result_column]
            result_cell = cells[result_column]
            result_cell.fill = (
                _PASS_FILL
                if result == "Pass"
                else _FAIL_FILL if result == "Fail" else _UNVERIFIED_FILL
            )
        sheet.append(cells)
        row_count += 1
    if headers:
        sheet.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{row_count}"


def _iter_captures(tab: dict[str, Any]) -> Iterable[tuple[str, dict[str, Any]]]:
    snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
    for snapshot in snapshots:
        yield snapshot.get("state") or "scenario snapshot", snapshot.get("dom") or {}
    yield "final capture", tab.get("dom") or {}


def _feature_rows(result: dict[str, Any], feature: str) -> Iterable[list[Any]]:
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            for capture_state, dom in _iter_captures(tab):
                if feature == "rowHeaders" and (
                    capture_state != "initial"
                    and
                    capture_state != "workflow-final-interaction-state"
                    and not re.fullmatch(
                        r"workflow-(?:drill_down|hierarchy_expansion)-\d+",
                        capture_state,
                    )
                ):
                    continue
                records = dom.get(feature)
                if not isinstance(records, list):
                    continue
                for index, record in enumerate(records, start=1):
                    if isinstance(record, dict):
                        yield [
                            dashboard,
                            tab.get("tabName", ""),
                            capture_state,
                            index,
                            *[_excel_value(record.get(field)) for field in DOM_FIELDS],
                        ]
                    else:
                        yield [
                            dashboard,
                            tab.get("tabName", ""),
                            capture_state,
                            index,
                            _excel_value(record),
                        ]


def _all_dom_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            elements = (tab.get("dom") or {}).get("allVisibleElements") or []
            for index, element in enumerate(elements, start=1):
                if isinstance(element, dict):
                    yield [
                        dashboard,
                        tab.get("tabName", ""),
                        index,
                        *[_excel_value(element.get(field)) for field in DOM_FIELDS],
                    ]
                else:
                    yield [dashboard, tab.get("tabName", ""), index, _excel_value(element)]


def _control_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    control_keys = ("headings", "buttons", "links", "inputs", "grids", "visualContainers")
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            features = (tab.get("dom") or {}).get("domFeatures") or {}
            for control_type in control_keys:
                for index, control in enumerate(features.get(control_type) or [], start=1):
                    if isinstance(control, dict):
                        yield [
                            dashboard,
                            tab.get("tabName", ""),
                            control_type,
                            index,
                            *[_excel_value(control.get(field)) for field in DOM_FIELDS],
                        ]


def _comparison_rows(comparison: dict[str, Any]) -> Iterable[list[Any]]:
    for tab in comparison.get("tabs", []):
        if "features" not in tab:
            yield [
                (tab.get("tab_index") or 0) + 1,
                "",
                "",
                "",
                tab.get("observation", ""),
                "",
                "",
                tab.get("result", "Unable to Verify"),
            ]
            continue
        for feature in tab["features"]:
            yield [
                (tab.get("tab_index") or 0) + 1,
                tab.get("tab_name_base", ""),
                tab.get("tab_name_compare", ""),
                feature.get("feature", ""),
                feature.get("base_count", 0),
                feature.get("compare_count", 0),
                f"{feature.get('base_count', 0)} vs {feature.get('compare_count', 0)}",
                feature.get("result", "Unable to Verify"),
            ]


def _capture_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            dom = tab.get("dom") or {}
            page = dom.get("page") or {}
            snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
            yield [
                dashboard,
                report.get("url", ""),
                report.get("status", ""),
                tab.get("tabIndex", ""),
                tab.get("tabName", ""),
                tab.get("status", ""),
                page.get("title", ""),
                page.get("url", ""),
                page.get("viewport", {}),
                len(snapshots),
                *[_feature_count(dom, key) for key in FEATURE_KEYS],
                tab.get("error", ""),
            ]


def _scenario_step_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            execution = tab.get("scenarioExecution") or {}
            for step in execution.get("steps") or []:
                yield [
                    dashboard,
                    tab.get("tabName", ""),
                    step.get("index", ""),
                    step.get("action", ""),
                    step.get("target", ""),
                    step.get("target_id", ""),
                    step.get("outcome", ""),
                    step.get("detail", ""),
                ]


def _scenario_expectation_rows(comparison: dict[str, Any]) -> Iterable[list[Any]]:
    for expectation in comparison.get("scenario_expectations") or []:
        page = expectation.get("page", "")
        for check in expectation.get("checks") or []:
            yield [
                page,
                check.get("assertion", ""),
                check.get("status", "Unable to Verify"),
                check.get("detail", ""),
            ]


def _row_header_comparison_sheet_rows(
    comparison: dict[str, Any],
) -> Iterable[list[Any]]:
    for item in comparison.get("row_header_comparisons") or []:
        base_headers = item.get("base_row_headers")
        compare_headers = item.get("compare_row_headers")
        yield [
            item.get("page", ""),
            item.get("capture_state", ""),
            item.get("stage", ""),
            item.get("level", ""),
            item.get("visual_name", "Not Available"),
            item.get("scope", ""),
            item.get("base_capture_status", "Not Captured"),
            item.get("compare_capture_status", "Not Captured"),
            len(base_headers) if isinstance(base_headers, list) else "Not Available",
            len(compare_headers) if isinstance(compare_headers, list) else "Not Available",
            "\n".join(base_headers) if isinstance(base_headers, list) else "Not Available",
            "\n".join(compare_headers) if isinstance(compare_headers, list) else "Not Available",
            item.get("data_comparison", "Unable to Verify"),
            item.get("base_screenshot", "Not Available"),
            item.get("compare_screenshot", "Not Available"),
        ]


def _hierarchy_export_comparison_sheet_rows(
    comparison: dict[str, Any],
) -> Iterable[list[Any]]:
    for item in comparison.get("hierarchy_export_comparisons") or []:
        yield [
            item.get("page", ""),
            item.get("capture_state", ""),
            item.get("base_final_level", "Not Available"),
            item.get("compare_final_level", "Not Available"),
            item.get("visual_name", "Not Available"),
            item.get("requested_format", "Data with current layout"),
            item.get("base_export_status", "not_captured"),
            item.get("compare_export_status", "not_captured"),
            item.get("base_file", "Not Available"),
            item.get("compare_file", "Not Available"),
            item.get("base_sheet_count", "Not Available"),
            item.get("compare_sheet_count", "Not Available"),
            item.get("base_rows", "Not Available"),
            item.get("compare_rows", "Not Available"),
            item.get("base_columns", "Not Available"),
            item.get("compare_columns", "Not Available"),
            item.get("different_cells", "Not Available"),
            item.get("data_comparison", "Unable to Verify"),
            "\n".join(item.get("difference_locations") or []),
            item.get("detail", ""),
        ]


def _hierarchy_export_row_header_sheet_rows(
    comparison: dict[str, Any],
) -> Iterable[list[Any]]:
    for item in comparison.get("hierarchy_export_comparisons") or []:
        row_headers = item.get("row_header_comparison") or {}
        base_fields = row_headers.get("base_fields")
        compare_fields = row_headers.get("compare_fields")
        base_samples = row_headers.get("base_path_samples")
        compare_samples = row_headers.get("compare_path_samples")
        difference_examples = row_headers.get("difference_examples")
        row_order_matches = row_headers.get("row_order_matches")
        yield [
            item.get("page", ""),
            item.get("capture_state", ""),
            item.get("base_final_level", "Not Available"),
            item.get("compare_final_level", "Not Available"),
            item.get("visual_name", "Not Available"),
            item.get("base_export_status", "not_captured"),
            item.get("compare_export_status", "not_captured"),
            "; ".join(base_fields) if isinstance(base_fields, list) and base_fields else "Not Available",
            "; ".join(compare_fields) if isinstance(compare_fields, list) and compare_fields else "Not Available",
            row_headers.get("base_path_count", "Not Available"),
            row_headers.get("compare_path_count", "Not Available"),
            row_headers.get("different_row_positions", "Not Available"),
            row_headers.get("base_only_path_count", "Not Available"),
            row_headers.get("compare_only_path_count", "Not Available"),
            "Yes" if row_order_matches is True else "No" if row_order_matches is False else "Not Available",
            row_headers.get("data_comparison", "Unable to Verify"),
            "\n".join(base_samples) if isinstance(base_samples, list) else "",
            "\n".join(compare_samples) if isinstance(compare_samples, list) else "",
            "\n".join(difference_examples) if isinstance(difference_examples, list) else "",
            row_headers.get("detail", ""),
        ]


def _hierarchy_export_observation_rows(
    comparison: dict[str, Any],
    first_id: int,
) -> Iterable[list[Any]]:
    rows = []
    for item in comparison.get("hierarchy_export_comparisons") or []:
        row_headers = item.get("row_header_comparison") or {}
        base_level = item.get("base_final_level", "Not Available")
        compare_level = item.get("compare_final_level", "Not Available")
        if (
            base_level == compare_level
            and base_level not in (None, "", "Not Available")
        ):
            level_description = f"level {base_level}"
        else:
            level_description = (
                f"Base level {base_level}; Compare level {compare_level}"
            )
        comparison_result = (
            row_headers.get("data_comparison") or "Unable to Verify"
        )
        result = {
            "Match": "Pass",
            "Different": "Fail",
        }.get(comparison_result, "Unable to Verify")
        detail = row_headers.get("detail") or (
            "Final hierarchy export row-header paths are unavailable."
        )
        rows.append([
            f"{first_id + len(rows):02d}",
            item.get("page") or "Report",
            "Table",
            "Table",
            f"Hierarchy row-header export comparison ({level_description})",
            "Table",
            (
                f"{detail} Export row-header comparison result: "
                f"{comparison_result}. This is an exported hierarchy data check, "
                "not a screenshot-based visual assessment; see the Hierarchy "
                "Export Row Headers worksheet for the comparison."
            ),
            result,
        ])
    return rows


def _insert_hierarchy_export_observations(
    visual_rows: list[list[Any]],
    export_rows: list[list[Any]],
) -> list[list[Any]]:
    ordered_rows = [list(row) for row in visual_rows]
    for export_row in export_rows:
        page = str(export_row[1] or "Report")
        level_match = re.fullmatch(
            r"Hierarchy row-header export comparison \(level\s+(\d+)\)",
            str(export_row[4] or ""),
            flags=re.IGNORECASE,
        )
        matching_indices = []
        if level_match:
            expansion_name = re.compile(
                rf"\(Hierarchy expansion level\s+{level_match.group(1)}\)$",
                flags=re.IGNORECASE,
            )
            matching_indices = [
                index
                for index, row in enumerate(ordered_rows)
                if len(row) >= 8
                and str(row[1] or "Report") == page
                and expansion_name.search(str(row[4] or ""))
            ]

        if len(matching_indices) == 1:
            insert_index = matching_indices[0] + 1
        else:
            same_page_indices = [
                index
                for index, row in enumerate(ordered_rows)
                if len(row) >= 2 and str(row[1] or "Report") == page
            ]
            hierarchy_indices = [
                index
                for index in same_page_indices
                if "hierarchy expansion level"
                in str(ordered_rows[index][4] or "").casefold()
            ]
            if hierarchy_indices:
                insert_index = max(hierarchy_indices) + 1
            else:
                insert_index = next(
                    (
                        index
                        for index in same_page_indices
                        if str(ordered_rows[index][5] or "").startswith(
                            "Rendering after "
                        )
                    ),
                    max(same_page_indices) + 1
                    if same_page_indices
                    else len(ordered_rows),
                )
        ordered_rows.insert(insert_index, list(export_row))

    for index, row in enumerate(ordered_rows, start=1):
        row[0] = f"{index:02d}"
    return ordered_rows


def _scenario_evidence_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            execution = tab.get("scenarioExecution") or {}
            for evidence in execution.get("workflowEvidence") or []:
                selected_filters = evidence.get("selectedFilters") or []
                yield [
                    evidence.get("scenarioId", ""),
                    evidence.get("scenarioName", ""),
                    evidence.get("dashboardName", dashboard),
                    evidence.get("pageName", tab.get("tabName", "")),
                    evidence.get("visualName", ""),
                    evidence.get("action", ""),
                    json.dumps(selected_filters, ensure_ascii=False),
                    evidence.get("screenshotPath", ""),
                    evidence.get("executionStatus", ""),
                    evidence.get("detail", ""),
                ]


def _snapshot_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            execution = tab.get("scenarioExecution") or {}
            for snapshot in execution.get("stateSnapshots") or []:
                dom = snapshot.get("dom") or {}
                yield [
                    dashboard,
                    tab.get("tabName", ""),
                    snapshot.get("stepIndex", ""),
                    snapshot.get("state", ""),
                    snapshot.get("action", ""),
                    snapshot.get("capturedAt", ""),
                    *[_feature_count(dom, key) for key in FEATURE_KEYS],
                    _feature_count(dom, "allVisibleElements"),
                    (snapshot.get("screenshot") or {}).get("path", ""),
                    (snapshot.get("screenshot") or {}).get("error", ""),
                ]


def _initial_dom(tab: dict[str, Any]) -> dict[str, Any]:
    return _dom_snapshot(tab)


def _table_headers(dom: dict[str, Any]) -> list[str]:
    return [
        text
        for item in dom.get("columnHeaders") or []
        if isinstance(item, dict)
        and (
            item.get("role") == "columnheader"
            or item.get("tag") == "th"
            or (
                item.get("ariaColIndex")
                and item.get("role") not in {"gridcell", "rowheader"}
            )
        )
        and (text := str(item.get("text") or "").strip())
    ]


def _table_header_groups(dom: dict[str, Any]) -> list[dict[str, Any]]:
    headers = [
        item
        for item in dom.get("columnHeaders") or []
        if isinstance(item, dict)
        and (
            item.get("role") == "columnheader"
            or item.get("tag") == "th"
            or (
                item.get("ariaColIndex")
                and item.get("role") not in {"gridcell", "rowheader"}
            )
        )
        and all(isinstance(item.get(key), (int, float)) for key in ("x", "y", "width", "height"))
        and item.get("width", 0) > 0
        and item.get("height", 0) > 0
    ]
    if not headers:
        return []

    header_rows: list[list[dict[str, Any]]] = []
    for item in sorted(headers, key=lambda record: record["y"]):
        if not header_rows or item["y"] - header_rows[-1][0]["y"] > 2:
            header_rows.append([item])
        else:
            header_rows[-1].append(item)
    features = dom.get("domFeatures") or {}
    candidates = features.get("visualContainers")
    if not isinstance(candidates, list) or not candidates:
        candidates = dom.get("visuals")
    positioned_groups = []
    for item in candidates or []:
        if not isinstance(item, dict):
            continue
        class_name = str(item.get("className") or "")
        if (
            item.get("role") != "img"
            or "visualContainer" not in class_name
            or "noVisualTitle" not in class_name
            or not all(
                isinstance(item.get(key), (int, float))
                for key in ("x", "y", "width", "height")
            )
        ):
            continue
        text = re.sub(
            r"\s+",
            " ",
            str(item.get("textWithLineBreaks") or item.get("text") or ""),
        ).strip()
        if not text or item["width"] <= 0 or item["height"] <= 0:
            continue
        positioned_groups.append((
            item["y"],
            item["y"] + item["height"],
            item["x"],
            item["x"] + item["width"],
            text,
        ))

    qualifying_pairs = []
    for header_row in header_rows:
        header_top = min(item["y"] for item in header_row)
        header_left = min(item["x"] for item in header_row)
        header_right = max(item["x"] + item["width"] for item in header_row)
        header_width = header_right - header_left
        if header_width <= 0:
            continue
        nearby_groups = [
            (top, left, right, text)
            for top, bottom, left, right, text in positioned_groups
            if top <= header_top + 4 and bottom >= header_top - 8
        ]
        candidate_rows: list[list[tuple[float, float, float, str]]] = []
        for candidate in sorted(nearby_groups, key=lambda group: group[0]):
            if not candidate_rows or candidate[0] - candidate_rows[-1][0][0] > 4:
                candidate_rows.append([candidate])
            else:
                candidate_rows[-1].append(candidate)

        def header_coverage(row: list[tuple[float, float, float, str]]) -> float:
            intervals = sorted(
                (max(header_left, left), min(header_right, right))
                for _, left, right, _ in row
                if right > header_left and left < header_right
            )
            covered = 0.0
            interval_start = interval_end = None
            for start, end in intervals:
                if interval_start is None:
                    interval_start, interval_end = start, end
                elif start <= interval_end:
                    interval_end = max(interval_end, end)
                else:
                    covered += interval_end - interval_start
                    interval_start, interval_end = start, end
            if interval_start is not None:
                covered += interval_end - interval_start
            return covered / header_width

        for group_row in candidate_rows:
            coverage = header_coverage(group_row)
            if len(group_row) >= 2 and coverage >= 0.7:
                qualifying_pairs.append((
                    coverage,
                    len(group_row),
                    len(header_row),
                    -header_top,
                    header_row,
                    group_row,
                ))

    if not qualifying_pairs:
        return []
    _, _, _, _, primary_row, group_row = max(
        qualifying_pairs,
        key=lambda pair: pair[:4],
    )

    groups = []
    for _, left, right, text in sorted(group_row, key=lambda group: group[1]):
        children = [
            str(header.get("text") or "").strip()
            for header in sorted(primary_row, key=lambda record: record["x"])
            if str(header.get("text") or "").strip()
            and left <= header["x"] + header["width"] / 2 < right
        ]
        groups.append({"text": text, "children": children})
    return groups


def _column_header_scroll_evidence(
    tab: dict[str, Any],
    dom: dict[str, Any],
) -> dict[str, Any]:
    initial_capture = dom.get("columnHeaderScroll")
    if isinstance(initial_capture, dict) and initial_capture.get("complete") is True:
        return initial_capture

    final_dom = tab.get("dom") or {}
    final_capture = final_dom.get("columnHeaderScroll")
    if isinstance(final_capture, dict) and final_capture.get("complete") is True:
        initial_headers = {
            _normalized_comparison_text(header)
            for header in _deduplicate_headers(_table_headers(dom))
        }
        final_headers = {
            _normalized_comparison_text(header)
            for header in _deduplicate_headers(_table_headers(final_dom))
        }
        if initial_headers and initial_headers == final_headers:
            return final_capture

    return initial_capture if isinstance(initial_capture, dict) else {}


def _final_header_dom(
    tab: dict[str, Any],
    fallback_dom: dict[str, Any],
) -> dict[str, Any]:
    final_dom = tab.get("dom") or {}
    final_headers = final_dom.get("columnHeaders")
    if not isinstance(final_headers, list) or not final_headers:
        return fallback_dom

    header_dom = dict(fallback_dom)
    header_dom["columnHeaders"] = final_headers
    for key in ("columnHeaderScroll", "columnHeaderScrollSnapshots", "domFeatures"):
        if key in final_dom:
            header_dom[key] = final_dom[key]
        else:
            header_dom.pop(key, None)
    return header_dom


def _captured_row_headers(
    tab: dict[str, Any],
    include_final_dom: bool = False,
    state: str | None = None,
) -> list[str] | None:
    snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
    if state is not None:
        header_snapshot = next(
            (
                snapshot
                for snapshot in reversed(snapshots)
                if snapshot.get("state") == state
            ),
            None,
        )
    else:
        header_snapshot = next(
            (
                snapshot
                for snapshot in reversed(snapshots)
                if snapshot.get("state") == "workflow-final-interaction-state"
            ),
            None,
        )
        if header_snapshot is None:
            header_snapshot = next(
                (
                    snapshot
                    for snapshot in reversed(snapshots)
                    if snapshot.get("action") == "extract_row_headers"
                ),
                None,
            )
    def values_from(dom: Any) -> list[str] | None:
        if not isinstance(dom, dict) or not isinstance(dom.get("rowHeaders"), list):
            return None
        return [
            text
            for item in dom["rowHeaders"]
            if (
                text := str(
                    (item.get("text") if isinstance(item, dict) else item) or ""
                ).strip()
            )
        ]

    dom = header_snapshot.get("dom") if isinstance(header_snapshot, dict) else None
    captured_values = values_from(dom)
    if state is not None or captured_values:
        return captured_values

    final_values = values_from(tab.get("dom")) if include_final_dom else None
    if final_values:
        return final_values

    initial_snapshot = next(
        (
            snapshot
            for snapshot in snapshots
            if snapshot.get("state") == "initial"
        ),
        snapshots[0] if snapshots else None,
    )
    initial_values = values_from(
        initial_snapshot.get("dom")
        if isinstance(initial_snapshot, dict)
        else None
    )
    if initial_values:
        return initial_values
    return captured_values if captured_values is not None else final_values


def _captured_column_headers(
    tab: dict[str, Any],
    state: str,
) -> list[str] | None:
    snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
    snapshot = next(
        (
            item for item in reversed(snapshots)
            if isinstance(item, dict) and item.get("state") == state
        ),
        None,
    )
    dom = snapshot.get("dom") if isinstance(snapshot, dict) else None
    if not isinstance(dom, dict) or not isinstance(dom.get("columnHeaders"), list):
        return None
    return _table_headers(dom)


def _hierarchy_row_header_states(tab: dict[str, Any]) -> list[str]:
    snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
    states = {
        snapshot.get("state")
        for snapshot in snapshots
        if isinstance(snapshot, dict)
        and isinstance(snapshot.get("state"), str)
        and re.fullmatch(
            r"workflow-(?:drill_down|hierarchy_expansion)-\d+",
            snapshot["state"],
        )
    }

    def order(state: str) -> tuple[int, int]:
        match = re.fullmatch(r"workflow-(drill_down|hierarchy_expansion)-(\d+)", state)
        stage_order = 0 if match and match.group(1) == "drill_down" else 1
        return stage_order, int(match.group(2)) if match else 0

    return sorted(states, key=order)


def _snapshot_for_state(tab: dict[str, Any], state: str) -> dict[str, Any] | None:
    snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
    return next(
        (
            snapshot
            for snapshot in reversed(snapshots)
            if isinstance(snapshot, dict) and snapshot.get("state") == state
        ),
        None,
    )


def _row_header_comparison_states(*tabs: dict[str, Any]) -> list[str]:
    states = set()
    has_final_snapshot = False
    for tab in tabs:
        snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
        states.update(
            snapshot["state"]
            for snapshot in snapshots
            if isinstance(snapshot, dict)
            and isinstance(snapshot.get("state"), str)
            and (
                snapshot["state"] in {
                    "initial",
                    "workflow-final-interaction-state",
                }
                or re.fullmatch(
                    r"workflow-(?:drill_down|hierarchy_expansion)-\d+",
                    snapshot["state"],
                )
            )
        )
        has_final_snapshot = has_final_snapshot or any(
            isinstance(snapshot, dict)
            and snapshot.get("state") == "workflow-final-interaction-state"
            for snapshot in snapshots
        )
    if not has_final_snapshot and any(
        isinstance((tab.get("dom") or {}).get("rowHeaders"), list)
        for tab in tabs
    ):
        states.add("final capture")

    def order(state: str) -> tuple[int, int]:
        if state == "initial":
            return 0, 0
        match = re.fullmatch(r"workflow-(drill_down|hierarchy_expansion)-(\d+)", state)
        if match:
            stage_order = 1 if match.group(1) == "drill_down" else 2
            return stage_order, int(match.group(2))
        return 3, 0

    return sorted(states, key=order)


def _row_header_values_for_state(
    tab: dict[str, Any],
    state: str,
) -> list[str] | None:
    if state == "final capture":
        return _captured_row_headers(tab, include_final_dom=True)
    return _captured_row_headers(tab, state=state)


def _row_header_data_comparisons(result: dict[str, Any]) -> list[dict[str, Any]]:
    reports = (result.get("reports") or [])[:2]
    base_tabs = reports[0].get("tabs") or [] if reports else []
    compare_tabs = reports[1].get("tabs") or [] if len(reports) > 1 else []
    comparisons = []
    for page_index in range(max(len(base_tabs), len(compare_tabs))):
        base_tab = base_tabs[page_index] if page_index < len(base_tabs) else {}
        compare_tab = compare_tabs[page_index] if page_index < len(compare_tabs) else {}
        page_name = (
            compare_tab.get("tabName")
            or base_tab.get("tabName")
            or f"Page {page_index + 1}"
        )
        for state in _row_header_comparison_states(base_tab, compare_tab):
            base_headers = _row_header_values_for_state(base_tab, state)
            compare_headers = _row_header_values_for_state(compare_tab, state)
            if (
                base_headers is None
                or compare_headers is None
                or (not base_headers and not compare_headers)
            ):
                data_comparison = "Unable to Verify"
            elif [
                _normalized_comparison_text(value) for value in base_headers
            ] == [
                _normalized_comparison_text(value) for value in compare_headers
            ]:
                data_comparison = "Match"
            else:
                data_comparison = "Different"

            level_match = re.fullmatch(
                r"workflow-(drill_down|hierarchy_expansion)-(\d+)",
                state,
            )
            stage = (
                "Drill-down" if level_match and level_match.group(1) == "drill_down"
                else "Hierarchy expansion" if level_match
                else "Initial" if state == "initial"
                else "Final"
            )
            level = int(level_match.group(2)) if level_match else "Not Applicable"
            base_snapshot = _snapshot_for_state(base_tab, state)
            compare_snapshot = _snapshot_for_state(compare_tab, state)
            base_screenshot = (
                (base_snapshot.get("screenshot") or {}).get("path")
                if base_snapshot
                else None
            )
            compare_screenshot = (
                (compare_snapshot.get("screenshot") or {}).get("path")
                if compare_snapshot
                else None
            )
            visual_name = (
                (base_snapshot or {}).get("visualName")
                or (compare_snapshot or {}).get("visualName")
                or "Not Available"
            )
            comparisons.append({
                "page": page_name,
                "capture_state": state,
                "stage": stage,
                "level": level,
                "visual_name": visual_name,
                "scope": (
                    "All visible matrix rows/branches"
                    if stage == "Hierarchy expansion"
                    else "Visible matrix row headers"
                ),
                "base_capture_status": (
                    "Captured" if base_headers is not None else "Not Captured"
                ),
                "compare_capture_status": (
                    "Captured" if compare_headers is not None else "Not Captured"
                ),
                "base_row_headers": base_headers,
                "compare_row_headers": compare_headers,
                "data_comparison": data_comparison,
                "base_screenshot": base_screenshot or "Not Available",
                "compare_screenshot": compare_screenshot or "Not Available",
            })
    return comparisons


def _final_hierarchy_export_snapshot(tab: dict[str, Any]) -> dict[str, Any] | None:
    snapshots = (tab.get("scenarioExecution") or {}).get("stateSnapshots") or []
    return next(
        (
            snapshot
            for snapshot in reversed(snapshots)
            if re.fullmatch(
                r"workflow-hierarchy_expansion-\d+",
                str(snapshot.get("state") or ""),
            )
            and isinstance(snapshot.get("dataExport"), dict)
        ),
        None,
    )


def _resolve_run_artifact_path(
    run_directory: Path,
    relative_path: Any,
) -> Path | None:
    if not isinstance(relative_path, str) or not relative_path.strip():
        return None
    run_root = run_directory.resolve()
    try:
        artifact_path = (run_root / relative_path).resolve()
        artifact_path.relative_to(run_root)
    except (OSError, ValueError):
        return None
    return artifact_path if artifact_path.is_file() else None


def _read_export_workbook(
    file_path: Path,
) -> tuple[dict[str, list[list[Any]]] | None, str]:
    try:
        workbook = load_workbook(file_path, read_only=True, data_only=True)
    except (BadZipFile, InvalidFileException, OSError, ValueError, ET.ParseError) as error:
        return None, f"Could not read the exported Excel file: {error}"
    try:
        sheets: dict[str, list[list[Any]]] = {}
        for worksheet in workbook.worksheets:
            rows = []
            for raw_row in worksheet.iter_rows(values_only=True):
                row = list(raw_row)
                while row and row[-1] is None:
                    row.pop()
                rows.append(row)
            while rows and all(value is None for value in rows[-1]):
                rows.pop()
            sheets[worksheet.title] = rows
        if not sheets or not any(
            value is not None
            for rows in sheets.values()
            for row in rows
            for value in row
        ):
            return None, "The exported Excel workbook contains no cell data."
        return sheets, ""
    finally:
        workbook.close()


def _export_cell_values_equal(base: Any, compare: Any) -> bool:
    if base is None or base == "":
        return compare is None or compare == ""
    if compare is None or compare == "":
        return False
    if isinstance(base, bool) or isinstance(compare, bool):
        return isinstance(base, bool) and isinstance(compare, bool) and base == compare
    return base == compare


def _compare_export_workbooks(
    base_sheets: dict[str, list[list[Any]]],
    compare_sheets: dict[str, list[list[Any]]],
) -> tuple[int, list[str]]:
    different_cells = 0
    difference_locations = []
    sheet_names = list(dict.fromkeys([*base_sheets, *compare_sheets]))
    for sheet_name in sheet_names:
        if sheet_name not in base_sheets or sheet_name not in compare_sheets:
            present_rows = base_sheets.get(sheet_name) or compare_sheets.get(sheet_name) or []
            present_cells = sum(
                value is not None
                for row in present_rows
                for value in row
            )
            different_cells += max(present_cells, 1)
            if len(difference_locations) < 10:
                difference_locations.append(f"{sheet_name}!A1")
            continue
        base_rows = base_sheets[sheet_name]
        compare_rows = compare_sheets[sheet_name]
        max_rows = max(len(base_rows), len(compare_rows))
        for row_index in range(max_rows):
            base_row = base_rows[row_index] if row_index < len(base_rows) else []
            compare_row = compare_rows[row_index] if row_index < len(compare_rows) else []
            for column_index in range(max(len(base_row), len(compare_row))):
                base_value = base_row[column_index] if column_index < len(base_row) else None
                compare_value = (
                    compare_row[column_index]
                    if column_index < len(compare_row)
                    else None
                )
                if _export_cell_values_equal(base_value, compare_value):
                    continue
                different_cells += 1
                if len(difference_locations) < 10:
                    difference_locations.append(
                        f"{sheet_name}!{get_column_letter(column_index + 1)}{row_index + 1}"
                    )
    return different_cells, difference_locations


def _export_row_header_value(value: Any) -> str:
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return _normalized_comparison_text(value)


def _export_row_header_path_text(path: tuple[tuple[str, str], ...] | None) -> str:
    if path is None:
        return "(no exported row)"
    if not path:
        return "(no row-header values)"
    return " > ".join(f"{field}: {value}" for field, value in path)


def _export_row_header_data(
    sheets: dict[str, list[list[Any]]] | None,
) -> tuple[dict[str, Any] | None, str]:
    if not sheets:
        return None, "No readable exported workbook is available."

    sheet_name, rows = next(iter(sheets.items()))
    if len(rows) < 2:
        return None, f"The primary export sheet {sheet_name!r} contains no data rows."

    column_count = max((len(row) for row in rows), default=0)
    if not column_count:
        return None, f"The primary export sheet {sheet_name!r} contains no columns."

    raw_headers = rows[0]
    headers = [
        _normalized_comparison_text(
            raw_headers[index] if index < len(raw_headers) else ""
        ) or f"Column {index + 1}"
        for index in range(column_count)
    ]
    seen_headers: dict[str, int] = {}
    for index, header in enumerate(headers):
        occurrence = seen_headers.get(header, 0) + 1
        seen_headers[header] = occurrence
        if occurrence > 1:
            headers[index] = f"{header} (column {index + 1})"

    def is_blank(value: Any) -> bool:
        return value is None or (
            isinstance(value, str) and not value.strip()
        )

    def is_numeric(value: Any) -> bool:
        return isinstance(value, (int, float)) and not isinstance(value, bool)

    label_column_indices = [
        column_index
        for column_index in range(column_count)
        if any(
            not is_blank(value) and not is_numeric(value)
            for row in rows[1:]
            for value in (
                [row[column_index]] if column_index < len(row) else [None]
            )
        )
    ]
    if not label_column_indices:
        return None, (
            "No nonnumeric row-label values were found, so hierarchy fields "
            "cannot be distinguished from numeric measures."
        )

    last_label_column = max(label_column_indices)
    trailing_columns = range(last_label_column + 1, column_count)
    has_trailing_numeric_values = any(
        is_numeric(row[column_index])
        for row in rows[1:]
        for column_index in trailing_columns
        if column_index < len(row)
    )
    if not has_trailing_numeric_values:
        return None, (
            "No trailing numeric-only value columns were available to distinguish "
            "hierarchy row headers from exported values."
        )

    fields = headers[:last_label_column + 1]
    paths = []
    for row in rows[1:]:
        if all(is_blank(value) for value in row):
            continue
        path = tuple(
            (fields[column_index], _export_row_header_value(row[column_index]))
            for column_index in range(len(fields))
            if column_index < len(row) and not is_blank(row[column_index])
        )
        paths.append(path)

    if not paths:
        return None, f"The primary export sheet {sheet_name!r} contains no nonblank data rows."

    excluded_value_columns = column_count - len(fields)
    detail = (
        f"Read {len(paths)} exported rows from {sheet_name!r}; treated the "
        f"{len(fields)} leading label-bearing column(s) through {fields[-1]!r} "
        "as hierarchy fields and excluded "
        f"{excluded_value_columns} trailing numeric-only column(s) as values."
    )
    return {
        "fields": fields,
        "paths": paths,
        "detail": detail,
    }, ""


def _compare_export_row_headers(
    base_sheets: dict[str, list[list[Any]]] | None,
    compare_sheets: dict[str, list[list[Any]]] | None,
) -> dict[str, Any]:
    base_data, base_error = _export_row_header_data(base_sheets)
    compare_data, compare_error = _export_row_header_data(compare_sheets)
    if base_data is None or compare_data is None:
        details = []
        if base_data is None:
            details.append(f"Base export: {base_error}")
        if compare_data is None:
            details.append(f"Compare export: {compare_error}")
        return {
            "data_comparison": "Unable to Verify",
            "base_fields": base_data["fields"] if base_data else [],
            "compare_fields": compare_data["fields"] if compare_data else [],
            "base_path_count": len(base_data["paths"]) if base_data else "Not Available",
            "compare_path_count": len(compare_data["paths"]) if compare_data else "Not Available",
            "different_row_positions": "Not Available",
            "base_only_path_count": "Not Available",
            "compare_only_path_count": "Not Available",
            "row_order_matches": None,
            "base_path_samples": [
                _export_row_header_path_text(path)
                for path in (base_data["paths"][:5] if base_data else [])
            ],
            "compare_path_samples": [
                _export_row_header_path_text(path)
                for path in (compare_data["paths"][:5] if compare_data else [])
            ],
            "difference_examples": [],
            "detail": " ".join(details),
        }

    base_paths = base_data["paths"]
    compare_paths = compare_data["paths"]
    base_counts = Counter(base_paths)
    compare_counts = Counter(compare_paths)
    base_only_path_count = sum((base_counts - compare_counts).values())
    compare_only_path_count = sum((compare_counts - base_counts).values())
    different_row_positions = 0
    difference_examples = []
    for index in range(max(len(base_paths), len(compare_paths))):
        base_path = base_paths[index] if index < len(base_paths) else None
        compare_path = compare_paths[index] if index < len(compare_paths) else None
        if base_path == compare_path:
            continue
        different_row_positions += 1
        if len(difference_examples) < 5:
            difference_examples.append(
                f"Export row {index + 2}: Base "
                f"{_export_row_header_path_text(base_path)}; Compare "
                f"{_export_row_header_path_text(compare_path)}"
            )

    row_order_matches = base_paths == compare_paths
    data_comparison = "Match" if row_order_matches else "Different"
    detail = (
        f"Compared {len(base_paths)} Base and {len(compare_paths)} Compare "
        "exported hierarchy row-header paths in order. "
        f"{different_row_positions} row position(s) differ; "
        f"{base_only_path_count} Base-only and {compare_only_path_count} "
        "Compare-only path occurrence(s). "
        f"Base: {base_data['detail']} Compare: {compare_data['detail']}"
    )
    return {
        "data_comparison": data_comparison,
        "base_fields": base_data["fields"],
        "compare_fields": compare_data["fields"],
        "base_path_count": len(base_paths),
        "compare_path_count": len(compare_paths),
        "different_row_positions": different_row_positions,
        "base_only_path_count": base_only_path_count,
        "compare_only_path_count": compare_only_path_count,
        "row_order_matches": row_order_matches,
        "base_path_samples": [
            _export_row_header_path_text(path) for path in base_paths[:5]
        ],
        "compare_path_samples": [
            _export_row_header_path_text(path) for path in compare_paths[:5]
        ],
        "difference_examples": difference_examples,
        "detail": detail,
    }


def _primary_export_dimensions(
    sheets: dict[str, list[list[Any]]] | None,
) -> tuple[int | str, int | str]:
    if not sheets:
        return "Not Available", "Not Available"
    rows = next(iter(sheets.values()), [])
    return len(rows), max((len(row) for row in rows), default=0)


def _hierarchy_export_data_comparisons(result: dict[str, Any]) -> list[dict[str, Any]]:
    reports = (result.get("reports") or [])[:2]
    base_tabs = reports[0].get("tabs") or [] if reports else []
    compare_tabs = reports[1].get("tabs") or [] if len(reports) > 1 else []
    run_directory = Path((result.get("savedRun") or {}).get("directory", "."))
    comparisons = []
    for page_index in range(max(len(base_tabs), len(compare_tabs))):
        base_tab = base_tabs[page_index] if page_index < len(base_tabs) else {}
        compare_tab = compare_tabs[page_index] if page_index < len(compare_tabs) else {}
        base_execution = base_tab.get("scenarioExecution") or {}
        compare_execution = compare_tab.get("scenarioExecution") or {}
        phase_selected = any(
            "hierarchyExpansion" in (execution.get("workflowPhases") or [])
            for execution in (base_execution, compare_execution)
        )
        if not phase_selected:
            continue

        base_snapshot = _final_hierarchy_export_snapshot(base_tab) or {}
        compare_snapshot = _final_hierarchy_export_snapshot(compare_tab) or {}
        base_export = base_snapshot.get("dataExport") or {}
        compare_export = compare_snapshot.get("dataExport") or {}

        def final_level(snapshot: dict[str, Any], export: dict[str, Any]) -> int | str:
            level_match = re.fullmatch(
                r"workflow-hierarchy_expansion-(\d+)",
                str(snapshot.get("state") or ""),
            )
            if level_match:
                return int(level_match.group(1))
            return export.get("finalLevel") or "Not Available"

        base_final_level = final_level(base_snapshot, base_export)
        compare_final_level = final_level(compare_snapshot, compare_export)
        if (
            base_final_level == "Not Available"
            or compare_final_level == "Not Available"
        ):
            continue

        base_path = _resolve_run_artifact_path(
            run_directory,
            base_export.get("relativePath"),
        )
        compare_path = _resolve_run_artifact_path(
            run_directory,
            compare_export.get("relativePath"),
        )
        base_sheets = None
        compare_sheets = None
        base_read_detail = ""
        compare_read_detail = ""
        if base_export.get("status") == "exported" and base_path:
            base_sheets, base_read_detail = _read_export_workbook(base_path)
        if compare_export.get("status") == "exported" and compare_path:
            compare_sheets, compare_read_detail = _read_export_workbook(compare_path)

        if base_export.get("status") != "exported":
            data_comparison = "Unable to Verify"
            detail = (
                "Dashboard A's final-level current-layout export is unavailable. "
                f"{base_export.get('detail') or 'No export file was captured.'}"
            )
        elif compare_export.get("status") != "exported":
            data_comparison = "Unable to Verify"
            detail = (
                "Dashboard B's final-level current-layout export is unavailable. "
                f"{compare_export.get('detail') or 'No export file was captured.'}"
            )
        elif base_path is None:
            data_comparison = "Unable to Verify"
            detail = "Dashboard A's recorded export file could not be located inside this run."
        elif compare_path is None:
            data_comparison = "Unable to Verify"
            detail = "Dashboard B's recorded export file could not be located inside this run."
        elif base_sheets is None:
            data_comparison = "Unable to Verify"
            detail = f"Dashboard A export could not be compared. {base_read_detail}"
        elif compare_sheets is None:
            data_comparison = "Unable to Verify"
            detail = f"Dashboard B export could not be compared. {compare_read_detail}"
        else:
            different_cells, difference_locations = _compare_export_workbooks(
                base_sheets,
                compare_sheets,
            )
            data_comparison = "Match" if different_cells == 0 else "Different"
            detail = (
                "Current-layout export cells match exactly."
                if different_cells == 0
                else (
                    f"{different_cells} exported cell difference(s); first locations: "
                    f"{', '.join(difference_locations)}."
                )
            )

        base_rows, base_columns = _primary_export_dimensions(base_sheets)
        compare_rows, compare_columns = _primary_export_dimensions(compare_sheets)
        levels_aligned = (
            base_final_level != "Not Available"
            and compare_final_level != "Not Available"
            and base_final_level == compare_final_level
        )
        row_header_comparison = _compare_export_row_headers(
            base_sheets,
            compare_sheets,
        )
        if (
            base_export.get("status") == "exported"
            and compare_export.get("status") == "exported"
            and base_path
            and compare_path
            and base_sheets is not None
            and compare_sheets is not None
            and not levels_aligned
        ):
            data_comparison = "Unable to Verify"
            detail = (
                f"Final hierarchy levels do not align (Dashboard A: {base_final_level}; "
                f"Dashboard B: {compare_final_level}); both exports are retained, "
                "but cell-by-cell comparison is not reported."
            )
            row_header_comparison["data_comparison"] = "Unable to Verify"
            row_header_comparison["row_order_matches"] = None
            row_header_comparison["detail"] = (
                f"Final hierarchy levels do not align (Base: {base_final_level}; "
                f"Compare: {compare_final_level}); exported row-header paths are "
                "retained but are not compared."
            )
        comparisons.append({
            "page": (
                compare_tab.get("tabName")
                or base_tab.get("tabName")
                or f"Page {page_index + 1}"
            ),
            "capture_state": (
                base_snapshot.get("state")
                or compare_snapshot.get("state")
                or "Not Captured"
            ),
            "base_final_level": base_final_level,
            "compare_final_level": compare_final_level,
            "visual_name": (
                base_snapshot.get("visualName")
                or compare_snapshot.get("visualName")
                or "Not Available"
            ),
            "requested_format": (
                base_export.get("format")
                or compare_export.get("format")
                or "Data with current layout"
            ),
            "base_export_status": base_export.get("status", "not_captured"),
            "compare_export_status": compare_export.get("status", "not_captured"),
            "base_file": base_export.get("relativePath") or "Not Available",
            "compare_file": compare_export.get("relativePath") or "Not Available",
            "base_sheet_count": len(base_sheets) if base_sheets else "Not Available",
            "compare_sheet_count": len(compare_sheets) if compare_sheets else "Not Available",
            "base_rows": base_rows,
            "compare_rows": compare_rows,
            "base_columns": base_columns,
            "compare_columns": compare_columns,
            "different_cells": (
                different_cells if base_sheets is not None and compare_sheets is not None
                else "Not Available"
            ),
            "difference_locations": difference_locations if (
                base_sheets is not None and compare_sheets is not None
            ) else [],
            "row_header_comparison": row_header_comparison,
            "data_comparison": data_comparison,
            "detail": detail,
        })
    return comparisons


def _visual_has_header_evidence(
    visual: dict[str, Any],
    dom: dict[str, Any],
    visual_count: int,
) -> bool:
    headers = [
        item
        for key in ("columnHeaders", "rowHeaders")
        for item in dom.get(key) or []
        if isinstance(item, dict) and str(item.get("text") or "").strip()
    ]
    if not headers:
        return False
    if visual_count == 1:
        return True

    associations = {
        _normalized_header(str(item.get("associatedVisual") or ""))
        for item in headers
        if item.get("associatedVisual")
    }
    identifiers = {
        _normalized_header(str(visual.get(key) or ""))
        for key in ("dataVisualId", "id", "ariaLabel", "title")
        if visual.get(key)
    }
    title = _normalized_header(str(visual.get("visualTitle") or ""))
    return any(
        association in identifiers
        or (len(title) >= 4 and title in association)
        for association in associations
    )


def _visual_inventory(dom: dict[str, Any]) -> list[dict[str, Any]]:
    features = dom.get("domFeatures") or {}
    candidates = features.get("visualContainers")
    if not isinstance(candidates, list) or not candidates:
        candidates = dom.get("visuals")
    visuals = [dict(item) for item in candidates or [] if isinstance(item, dict)]
    grids = [
        item for item in features.get("grids") or []
        if isinstance(item, dict)
    ]

    if visuals:
        for visual in visuals:
            visual_type = str(
                visual.get("visualType")
                or visual.get("visual_type")
                or visual.get("dataVisualType")
                or ""
            ).strip()
            visual_type_evidence = str(visual.get("visualTypeEvidence") or "")
            visual_text = str(
                visual.get("textWithLineBreaks") or visual.get("text") or ""
            )
            visual_title = str(
                visual.get("visualTitle")
                or visual.get("title")
                or visual.get("ariaLabel")
                or ""
            ).strip()
            if (
                visual.get("containsSearchInput")
                or (
                    visual_type.casefold() == "unidentified"
                    and re.search(r"\bsearch\b", visual_title, re.IGNORECASE)
                )
            ):
                visual_type = "Search Input"
            elif visual_type.casefold() in {
                "",
                "unidentified",
                "paragraph / text box",
            } and (visual.get("containsTreeGrid") or visual.get("containsHierarchicalRows")):
                visual_type = "Matrix"
            elif visual_type.casefold() in {
                "",
                "unidentified",
                "paragraph / text box",
            } and (
                visual.get("containsTable")
                or (visual.get("containsGrid") and visual.get("containsColumnHeaders"))
            ):
                visual_type = "Table"
            elif (
                visual_type.casefold() in {"", "unidentified", "paragraph / text box"}
                and _has_time_series_line_chart_evidence(visual_text, visual)
            ):
                visual_type = "Line Chart"
            elif (
                visual_type.casefold() in {"", "unidentified", "paragraph / text box"}
                and _has_metric_card_evidence(visual_text, visual)
            ):
                visual_type = "KPI Card"
            elif (
                visual_type.casefold() in {"", "unidentified", "matrix"}
                and _has_paragraph_content(visual_text, visual)
                and not visual.get("containsTable")
                and not visual.get("containsGrid")
                and not visual.get("containsTreeGrid")
            ):
                visual_type = "Paragraph / Text Box"
            elif (
                visual_type.casefold() == "table"
                and visual_type_evidence == "table/grid semantics"
                and visual.get("containsGrid")
                and not visual.get("containsTable")
                and _has_single_metric(visual)
            ):
                visual_type = "KPI Card"
            if not visual_type or visual_type.casefold() == "unidentified":
                if visual.get("containsTreeGrid") or visual.get("containsHierarchicalRows"):
                    visual_type = "Matrix"
                elif visual.get("containsTable") or visual.get("containsGrid"):
                    visual_type = "Table"
                elif (
                    not visual.get("containsSlicer")
                    and not visual.get("containsSearchInput")
                    and _visual_has_header_evidence(visual, dom, len(visuals))
                ):
                    visual_type = "Table"
                elif visual.get("containsSlicer"):
                    visual_type = "Slicer / Dropdown"
                elif visual.get("containsTextBox"):
                    visual_type = "Paragraph / Text Box"
                elif len(visuals) == 1 and len(grids) == 1:
                    visual_type = "Table"
                else:
                    visual_type = "Unidentified"
            if visual_type in {"KPI Card", "Paragraph / Text Box"} and not visual_title:
                lines = [line.strip() for line in visual_text.splitlines() if line.strip()]
                if visual_type == "KPI Card":
                    lines = [line for line in lines if not _is_metric_value(line)]
                if lines:
                    visual["visualTitle"] = lines[0]
            visual["reportVisualType"] = visual_type
        return [
            visual for visual in visuals
            if str(visual.get("reportVisualType") or "").casefold()
            not in {"slicer / dropdown", "search input"}
        ]

    if grids:
        return [
            {
                "reportVisualType": "Table",
                "visualTitle": (
                    item.get("associatedVisual")
                    or item.get("ariaLabel")
                    or item.get("title")
                    or "Table"
                ),
                "id": item.get("id", ""),
            }
            for item in grids
        ]
    if _table_headers(dom):
        return [{"reportVisualType": "Table", "visualTitle": "Table"}]
    return []


def _is_metric_value(value: str) -> bool:
    return bool(re.fullmatch(
        r"(?:[$€£]\s*)?[-+]?\(?\d[\d,]*(?:\.\d+)?\s*(?:%|[KMBT])?\)?",
        value.strip(),
        re.IGNORECASE,
    ))


def _has_time_series_line_chart_evidence(
    text: str,
    visual: dict[str, Any],
) -> bool:
    if any(
        visual.get(key)
        for key in ("containsTable", "containsGrid", "containsTreeGrid", "containsSlicer")
    ):
        return False
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    has_time_axis = bool(
        re.search(
            r"\b(?:fiscal\s+week|fiscal\s+period|fiscal\s+year|weekly|monthly|quarterly|date)\b",
            text,
            re.IGNORECASE,
        )
    )
    percent_ticks = sum(bool(re.fullmatch(r"\d+(?:\.\d+)?%", line)) for line in lines)
    category_ticks = sum(
        bool(re.fullmatch(r"\d{1,2}", line))
        or bool(re.fullmatch(r"\d{1,2}/\d{1,2}/\d{4}", line))
        for line in lines
    )
    width = visual.get("width")
    height = visual.get("height")
    wide_visual = (
        not isinstance(width, (int, float))
        or not isinstance(height, (int, float))
        or width > height
    )
    return (
        has_time_axis
        and bool(re.search(r"\bfill\s+rate\b", text, re.IGNORECASE))
        and percent_ticks >= 3
        and category_ticks >= 3
        and wide_visual
    )


def _has_metric_card_evidence(text: str, visual: dict[str, Any]) -> bool:
    if any(
        visual.get(key)
        for key in ("containsTable", "containsGrid", "containsTreeGrid", "containsSlicer")
    ):
        return False
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    title = str(
        visual.get("visualTitle")
        or visual.get("ariaLabel")
        or visual.get("title")
        or ""
    ).strip()
    has_title = bool(title) or any(not _is_metric_value(line) for line in lines)
    metric_lines = [line for line in lines if _is_metric_value(line)]
    return (
        has_title
        and 2 <= len(lines) <= 4
        and len(text) <= 100
        and 1 <= len(metric_lines) <= 2
    )


def _has_single_metric(visual: dict[str, Any]) -> bool:
    text = str(visual.get("textWithLineBreaks") or visual.get("text") or "")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    title = str(
        visual.get("visualTitle")
        or visual.get("ariaLabel")
        or visual.get("title")
        or ""
    ).strip()
    content_lines = (
        [line for line in lines if _normalized_header(line) != _normalized_header(title)]
        if title
        else [line for line in lines if not _is_metric_value(line)]
    )
    return len(content_lines) <= 1 and any(_is_metric_value(line) for line in lines)


def _has_paragraph_content(text: str, visual: dict[str, Any] | None = None) -> bool:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    word_count = len(text.split())
    sentence_count = len(re.findall(r"[.!?](?:\s|$)", text))
    prose_lines = sum(len(line) >= 45 and bool(re.search(r"\s", line)) for line in lines)
    list_item_count = sum(
        bool(re.match(r"^(?:\d+[.)]|[-*•])\s+", line))
        for line in lines
    )
    structured_grid = visual and any(
        visual.get(key) for key in ("containsTable", "containsGrid", "containsTreeGrid")
    )
    return (
        (word_count >= 25 and sentence_count >= 2 and (prose_lines >= 2 or sentence_count >= 3))
        or (word_count >= 12 and list_item_count >= 2)
        or (
            not structured_grid
            and word_count >= 12
            and len(text) >= 75
            and len(lines) >= 3
        )
        or (
            not structured_grid
            and word_count >= 35
            and any(len(line) >= 120 for line in lines)
        )
    )


def _visual_identity(visual: dict[str, Any]) -> tuple[str, tuple[str, str] | None]:
    name = str(
        visual.get("visualTitle")
        or visual.get("title")
        or visual.get("ariaLabel")
        or visual.get("dataVisualId")
        or visual.get("id")
        or ""
    ).strip()
    if not name:
        return "Unidentified", None
    identity_kind = (
        "id"
        if name == str(visual.get("dataVisualId") or visual.get("id") or "").strip()
        and not visual.get("visualTitle")
        and not visual.get("title")
        and not visual.get("ariaLabel")
        else "name"
    )
    return name, (identity_kind, _normalized_header(name))


def _canonical_report_visual_type(visual_type: Any) -> str:
    normalized = re.sub(r"\s+", " ", str(visual_type or "").strip())
    if normalized.casefold() in {"table", "matrix", "table / matrix"}:
        return "Table"
    return normalized


def _header_dashboard_type(
    visuals: list[dict[str, Any]],
    headers: list[str],
) -> str:
    visual_types = {
        _canonical_report_visual_type(visual.get("reportVisualType")).casefold()
        for visual in visuals
        if str(visual.get("reportVisualType") or "").strip().casefold()
        in {"table", "matrix"}
    }
    if visual_types:
        return "Table"
    return "Table" if headers else "Not Available"


def _pair_visuals(
    base_visuals: list[dict[str, Any]],
    compare_visuals: list[dict[str, Any]],
) -> list[tuple[dict[str, Any] | None, dict[str, Any] | None]]:
    compare_by_identity: dict[tuple[str, str], list[int]] = {}
    for index, visual in enumerate(compare_visuals):
        _, identity = _visual_identity(visual)
        if identity:
            compare_by_identity.setdefault(identity, []).append(index)

    pairs_by_base: dict[
        int, tuple[dict[str, Any], dict[str, Any]]
    ] = {}
    matched_compare: set[int] = set()
    for base_index, base_visual in enumerate(base_visuals):
        _, identity = _visual_identity(base_visual)
        compare_index = next(
            (
                index
                for index in compare_by_identity.get(identity, [])
                if index not in matched_compare
            ),
            None,
        ) if identity else None
        if compare_index is None:
            continue
        matched_compare.add(compare_index)
        pairs_by_base[base_index] = (base_visual, compare_visuals[compare_index])

    unmatched_base_indices = [
        index for index in range(len(base_visuals))
        if index not in pairs_by_base
    ]
    unmatched_compare_indices = [
        index for index in range(len(compare_visuals))
        if index not in matched_compare
    ]
    visual_types = {
        _canonical_report_visual_type(
            visual.get("reportVisualType") or "Unidentified"
        ).casefold()
        for visual in (
            [base_visuals[index] for index in unmatched_base_indices]
            + [compare_visuals[index] for index in unmatched_compare_indices]
        )
    }
    for visual_type in visual_types:
        base_group = [
            index for index in unmatched_base_indices
            if _visual_identity(base_visuals[index])[1] is None
            and _canonical_report_visual_type(
                base_visuals[index].get("reportVisualType") or "Unidentified"
            ).casefold()
            == visual_type
        ]
        compare_group = [
            index for index in unmatched_compare_indices
            if _visual_identity(compare_visuals[index])[1] is None
            and _canonical_report_visual_type(
                compare_visuals[index].get("reportVisualType") or "Unidentified"
            ).casefold()
            == visual_type
        ]
        if len(base_group) == 1 and len(compare_group) == 1:
            base_index = base_group[0]
            compare_index = compare_group[0]
            pairs_by_base[base_index] = (
                base_visuals[base_index],
                compare_visuals[compare_index],
            )
            matched_compare.add(compare_index)

    pairs = [
        pairs_by_base.get(index, (visual, None))
        for index, visual in enumerate(base_visuals)
    ]
    pairs.extend(
        (None, visual)
        for index, visual in enumerate(compare_visuals)
        if index not in matched_compare
    )
    return pairs


def _normalized_header(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip().casefold()


def _normalized_comparison_text(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _only_case_differs(base: Any, compare: Any) -> bool:
    base_text = _normalized_comparison_text(base)
    compare_text = _normalized_comparison_text(compare)
    return base_text != compare_text and base_text.casefold() == compare_text.casefold()


def _deduplicate_headers(headers: list[str]) -> list[str]:
    unique = []
    seen = set()
    for header in headers:
        normalized = _normalized_comparison_text(header)
        if normalized and normalized not in seen:
            unique.append(header)
            seen.add(normalized)
    return unique


def _header_summary(
    headers: list[str],
    groups: list[dict[str, Any]] | None = None,
) -> str:
    unique_headers = _deduplicate_headers(headers)
    summary = (
        f"{len(unique_headers)} unique headers"
        + (f": {'; '.join(unique_headers)}" if unique_headers else "")
    )
    if groups:
        group_summary = " | ".join(
            str(group["text"])
            + (
                f" > {'; '.join(group['children'])}"
                if group.get("children")
                else ""
            )
            for group in groups
        )
        summary += f"; grouped headers: {group_summary}"
    return summary


def _dashboard_end_line(values: list[str] | None) -> str:
    if not values:
        return "No captured values"
    return str(values[-1])


def _header_group_signature(groups: list[dict[str, Any]]) -> tuple[tuple[str, tuple[str, ...]], ...]:
    return tuple(
        (
            _normalized_comparison_text(group["text"]),
            tuple(
                _normalized_comparison_text(child)
                for child in group.get("children") or []
            ),
        )
        for group in groups
    )


def _header_difference(base_headers: list[str], compare_headers: list[str]) -> tuple[list[str], list[str]]:
    base_counts = Counter(_normalized_comparison_text(header) for header in base_headers)
    compare_remaining = Counter(_normalized_comparison_text(item) for item in compare_headers)
    missing_from_base = []
    missing_from_compare = []
    for header in compare_headers:
        normalized = _normalized_comparison_text(header)
        if base_counts[normalized]:
            base_counts[normalized] -= 1
        else:
            missing_from_base.append(header)
    for header in base_headers:
        normalized = _normalized_comparison_text(header)
        if compare_remaining[normalized]:
            compare_remaining[normalized] -= 1
        else:
            missing_from_compare.append(header)
    return missing_from_base, missing_from_compare


def _header_match_key(value: str) -> str:
    return re.sub(r"[\W_]+", "", _normalized_comparison_text(value)).casefold()


def _header_mismatch_reasons(
    base_headers: list[str],
    compare_headers: list[str],
    missing_from_base: list[str],
    missing_from_compare: list[str],
    groups_differ: bool,
    group_evidence_is_asymmetric: bool,
) -> list[str]:
    base_only = list(missing_from_compare)
    compare_only = list(missing_from_base)
    compare_headers_by_key: dict[str, list[str]] = {}
    for header in compare_only:
        key = _header_match_key(header)
        if key:
            compare_headers_by_key.setdefault(key, []).append(header)

    label_pairs = []
    unmatched_base_headers = []
    for header in base_only:
        key = _header_match_key(header)
        candidates = compare_headers_by_key.get(key) if key else None
        if candidates:
            label_pairs.append((header, candidates.pop(0)))
        else:
            unmatched_base_headers.append(header)
    unmatched_compare_headers = [
        header
        for candidates in compare_headers_by_key.values()
        for header in candidates
    ]

    reasons = []
    if label_pairs:
        count = len(label_pairs)
        noun = "header label" if count == 1 else "header labels"
        verb = "differs" if count == 1 else "differ"
        examples = [
            f"Base '{base}' vs Compare '{compare}'"
            for base, compare in label_pairs[:2]
        ]
        additional = count - len(examples)
        reason = f"{count} {noun} {verb} in case or separator formatting"
        if examples:
            reason += f" (e.g., {'; '.join(examples)}"
            if additional:
                reason += f"; {additional} more"
            reason += ")"
        reasons.append(reason)

    def format_headers(headers: list[str]) -> str:
        examples = [f"'{header}'" for header in headers[:2]]
        remaining = len(headers) - len(examples)
        if remaining:
            examples.append(f"{remaining} more")
        return ", ".join(examples)

    if unmatched_base_headers:
        noun = "header" if len(unmatched_base_headers) == 1 else "headers"
        reasons.append(
            f"Base-only {noun}: {format_headers(unmatched_base_headers)}"
        )
    if unmatched_compare_headers:
        noun = "header" if len(unmatched_compare_headers) == 1 else "headers"
        reasons.append(
            f"Compare-only {noun}: {format_headers(unmatched_compare_headers)}"
        )

    base_keys = [_header_match_key(header) for header in base_headers]
    compare_keys = [_header_match_key(header) for header in compare_headers]
    if Counter(base_keys) == Counter(compare_keys) and base_keys != compare_keys:
        for base_index, key in enumerate(base_keys):
            compare_index = compare_keys.index(key)
            if compare_index != base_index:
                reasons.append(
                    f"Column order differs: Base '{base_headers[base_index]}' is "
                    f"column {base_index + 1}, while Compare places it at "
                    f"column {compare_index + 1}"
                )
                break

    if groups_differ:
        reasons.append(
            "grouped header labels or their associated child columns differ"
        )
    if group_evidence_is_asymmetric:
        reasons.append(
            "grouped-header evidence was captured on only one dashboard"
        )
    return reasons or ["header content differs"]


def _is_filter_pane_toggle_name(name: str) -> bool:
    normalized_name = re.sub(r"\s+", " ", name).strip().casefold()
    return bool(re.fullmatch(
        r"(?:show\s*/\s*hide|show\s+or\s+hide|show|hide)\s+"
        r"(?:the\s+)?filters?\s+pane",
        normalized_name,
    ))


def _is_filter_value_unavailable(value: str) -> bool:
    return not str(value or "").strip() or str(value).strip().casefold() == "not available"


def _is_aggregate_filter_name(name: str) -> bool:
    return bool(re.search(r"(?:\bis\s*)?\(\s*all\s*\)\s*$", str(name or "").strip(), re.I))


def _filter_selections(dom: dict[str, Any]) -> list[tuple[str, str]]:
    selections: dict[tuple[str, str], tuple[str, str, int]] = {}
    for item in dom.get("filters") or []:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "").casefold()
        class_name = str(item.get("className") or "").casefold()
        aria_label = str(item.get("ariaLabel") or "").strip()
        if not (
            role in {"combobox", "listbox"}
            or "slicer" in class_name
            or "filter" in aria_label.casefold()
            or item.get("filterType") in {"filter-pane", "filter-control"}
            or bool(item.get("filterName"))
        ):
            continue
        text_lines = [
            line.strip()
            for line in str(item.get("text") or "").splitlines()
            if line.strip()
        ]
        name = str(
            item.get("filterName") or
            aria_label or
            item.get("title") or
            (text_lines[0] if "slicer" in class_name and len(text_lines) > 1 else "")
        ).strip()
        if not name:
            continue
        if _is_filter_pane_toggle_name(name):
            continue
        raw_selection = item.get("selection")
        if raw_selection is None:
            raw_selection = item.get("text") if role == "combobox" else None
        selection = str(raw_selection or "").strip() or "Not Available"
        visual_context = str(item.get("associatedVisual") or "").strip().casefold()
        key = (name.casefold(), visual_context)
        score = (
            int(role == "combobox") * 4
            + int(bool(item.get("filterName"))) * 3
            + int(bool(item.get("selection"))) * 2
            + int(bool(aria_label or item.get("title")))
        )
        existing = selections.get(key)
        if existing is None or score > existing[2]:
            selections[key] = (name, selection, score)
    return [(name, selection) for name, selection, _ in selections.values()]


def _workflow_filter_selections(tab: dict[str, Any]) -> list[dict[str, Any]]:
    selections = []
    execution = tab.get("scenarioExecution") or {}
    for evidence in execution.get("workflowEvidence") or []:
        if not isinstance(evidence, dict):
            continue
        evidence_scenario = str(evidence.get("scenarioName") or "Workflow scenario").strip()
        normalized_scenario = _normalized_header(evidence_scenario)
        status = str(evidence.get("executionStatus") or "").strip()
        selected_filters = [
            item for item in evidence.get("selectedFilters") or []
            if isinstance(item, dict)
            and not _is_filter_pane_toggle_name(str(item.get("name") or ""))
        ]
        filter_result = evidence.get("filterResult")
        if not isinstance(filter_result, dict):
            filter_result = {}
        legacy_filter_2 = normalized_scenario == "filter 2"
        if normalized_scenario == "filter 1 plus filter 2":
            step_number = 2
        elif legacy_filter_2:
            step_number = 2
        else:
            match = re.fullmatch(
                r"filter (\d+)(?: \(cumulative\)| only)?",
                normalized_scenario,
            )
            step_number = int(match.group(1)) if match else 0
        if not step_number:
            continue
        scenario = (
            "Filter 1" if step_number == 1
            else "Filter 2" if legacy_filter_2
            else f"Filter {step_number} (cumulative)"
        )
        selected_index = 0 if legacy_filter_2 else step_number - 1
        selected = selected_filters[selected_index] if selected_index < len(selected_filters) else {}
        retained = (
            selected_filters[step_number - 2]
            if step_number > 1 and step_number - 2 < len(selected_filters)
            else None
        )
        raw_value = selected.get("value")
        raw_name = selected.get("name")
        name = str(raw_name or "").strip()
        if not name or name.casefold() == "not available":
            continue
        retained_value = retained.get("value") if retained else None
        selections.append({
            "scenario": scenario,
            "status": status,
            "name": name,
            "value": str(raw_value).strip() if raw_value is not None else "Not Available",
            "selected_filters": [
                {
                    "name": str(item.get("name") or "").strip(),
                    "value": str(
                        item.get("value")
                        if item.get("value") is not None
                        else "Not Available"
                    ).strip(),
                }
                for item in selected_filters
            ],
            "retained_filter": str(retained.get("name") or "Not Available").strip()
            if retained else "",
            "retained_value": str(retained_value).strip()
            if retained_value is not None else "",
            "retained_filters": [
                {
                    "name": str(item.get("name") or "").strip(),
                    "value": str(item.get("value") or "").strip(),
                }
                for item in selected_filters[:selected_index]
            ],
            "detail": str(evidence.get("detail") or "").strip(),
            "filter_result_status": str(filter_result.get("status") or "").strip(),
            "filter_result_detail": str(filter_result.get("detail") or "").strip(),
        })
    return selections


def _visual_error_detail(visual: dict[str, Any]) -> str:
    raw_text = " ".join(
        str(visual.get(key) or "").strip()
        for key in (
            "visualTitle",
            "title",
            "ariaLabel",
            "text",
            "textWithLineBreaks",
            "visualIdentity",
        )
    )
    normalized_text = raw_text.casefold()
    if "error fetching data for this visual" in normalized_text:
        return "Error fetching data for this visual"
    if "query has exceeded the available resources" in normalized_text:
        return "Query has exceeded the available resources"
    error_match = re.search(
        r"\bvisual error\s*:\s*([^\r\n|]+)",
        raw_text,
        flags=re.IGNORECASE,
    )
    if error_match:
        detail = re.sub(
            r"\s*(?:See details|Press Enter to explore data).*?$",
            "",
            error_match.group(1).strip(),
            flags=re.IGNORECASE,
        ).strip()
        return detail or "Visual reported a rendering error"
    if re.search(r"\bvisual error\b", normalized_text):
        return "Visual reported a rendering error"
    return ""


def _workflow_visual_errors(dom: dict[str, Any]) -> list[dict[str, str]]:
    features = dom.get("domFeatures")
    if not isinstance(features, dict):
        features = {}
    containers = features.get("visualContainers")
    if not isinstance(containers, list) or not containers:
        containers = dom.get("visuals") or []
    errors = []
    seen = set()
    for visual in containers:
        if not isinstance(visual, dict):
            continue
        detail = _visual_error_detail(visual)
        if not detail:
            continue
        name = str(
            visual.get("visualTitle")
            or visual.get("title")
            or visual.get("ariaLabel")
            or ""
        ).strip()
        if name and _visual_error_detail({"visualTitle": name}):
            name = ""
        if not name:
            stable_id = str(
                visual.get("dataVisualId") or visual.get("id") or ""
            ).strip()
            name = f"Visual ID {stable_id}" if stable_id else "Unidentified visual"
        visual_type = str(
            visual.get("reportVisualType") or visual.get("visualType") or ""
        ).strip()
        if visual_type.casefold() in {"", "undefined", "unidentified", "not available"}:
            visual_type = "Unidentified"
        key = (name.casefold(), visual_type.casefold(), detail.casefold())
        if key in seen:
            continue
        seen.add(key)
        errors.append({
            "name": name,
            "type": visual_type,
            "detail": detail,
        })
    return errors


def _workflow_is_data_visual_type(visual_type: Any) -> bool:
    normalized = str(visual_type or "").strip().casefold()
    return any(token in normalized for token in (
        "table",
        "matrix",
        "chart",
        "kpi",
        "card",
        "gauge",
        "map",
        "heatmap",
        "treemap",
        "funnel",
        "scatter",
        "histogram",
        "waterfall",
        "ribbon",
        "sankey",
    ))


def _workflow_visual_identity(
    visual: dict[str, Any],
) -> tuple[str, str] | None:
    lineage = visual.get("_workflowLineageIdentity")
    if isinstance(lineage, tuple) and len(lineage) == 2:
        return lineage
    if _visual_error_detail(visual):
        return None
    stable_identity = str(visual.get("visualIdentity") or "").strip()
    if stable_identity and str(
        visual.get("visualIdentityStable") or ""
    ).strip().casefold() == "true":
        return "visual", _normalized_header(stable_identity)
    return _visual_identity(visual)[1]


def _workflow_visual_type(visual: dict[str, Any] | None) -> str:
    if not visual:
        return "Not Available"
    return _canonical_report_visual_type(
        visual.get("_workflowLineageType")
        or visual.get("reportVisualType")
        or visual.get("visualType")
        or "Unidentified"
    ).strip()


def _workflow_visual_name(visual: dict[str, Any] | None) -> str:
    if not visual:
        return "Unidentified visual"
    inherited_name = str(visual.get("_workflowLineageName") or "").strip()
    if inherited_name:
        return inherited_name
    if not _visual_error_detail(visual):
        title = str(
            visual.get("visualTitle")
            or visual.get("title")
            or visual.get("ariaLabel")
            or ""
        ).strip()
        if title and title.casefold() not in {
            "unidentified",
            "not available",
        }:
            return title
        visual_id = str(
            visual.get("dataVisualId") or visual.get("id") or ""
        ).strip()
        if visual_id:
            return f"Visual ID {visual_id}"
        visual_type = _workflow_visual_type(visual)
        identity = str(
            visual.get("visualIdentity") or visual.get("associatedVisual") or ""
        ).strip()
        identity_parts = [
            item.strip() for item in identity.split("|") if item.strip()
        ]
        if identity_parts and _workflow_is_data_visual_type(visual_type):
            return (
                f"{visual_type} "
                f"[{identity_parts[0]} - {identity_parts[-1]}]"
            )
        if _workflow_is_data_visual_type(visual_type):
            return visual_type
    return "Unidentified visual"


def _workflow_filter_visual_inventory(dom: dict[str, Any]) -> list[dict[str, Any]]:
    visuals = _visual_inventory(dom)
    page_title = str(((dom.get("page") or {}).get("title") or "")).strip()
    filtered = []
    for visual in visuals:
        visual_type = str(
            visual.get("reportVisualType") or visual.get("visualType") or ""
        ).strip()
        text = str(
            visual.get("textWithLineBreaks") or visual.get("text") or ""
        ).strip()
        title = str(
            visual.get("visualTitle")
            or visual.get("title")
            or visual.get("ariaLabel")
            or ""
        ).strip()
        role = str(visual.get("role") or "").strip().casefold()
        if _visual_error_detail(visual) or _workflow_is_data_visual_type(visual_type):
            filtered.append(visual)
            continue
        if visual_type.casefold() in {
            "image",
            "button",
            "paragraph / text box",
            "search input",
            "slicer / dropdown",
            "shape / line",
        } or role in {"img", "image", "link", "button"}:
            continue
        if "refresh date" in f"{title} {text}".casefold():
            continue
        if (
            page_title
            and _normalized_page_name(text) == _normalized_page_name(page_title)
        ) or (
            page_title
            and _normalized_page_name(title) == _normalized_page_name(page_title)
        ):
            continue
        if _has_paragraph_content(text, visual):
            continue
        stable_identity = (
            str(visual.get("visualIdentityStable") or "").strip().casefold()
            == "true"
            and bool(str(visual.get("visualIdentity") or "").strip())
        )
        visual_id = str(
            visual.get("dataVisualId") or visual.get("id") or ""
        ).strip()
        if title or stable_identity or visual_id:
            filtered.append(visual)
    return filtered


def _workflow_visual_bounds(
    visual: dict[str, Any],
) -> tuple[float, float, float, float] | None:
    values = [visual.get(key) for key in ("x", "y", "width", "height")]
    if not all(
        isinstance(value, (int, float)) and not isinstance(value, bool)
        for value in values
    ):
        return None
    return (
        float(values[0]),
        float(values[1]),
        float(values[2]),
        float(values[3]),
    )


def _workflow_attach_visual_lineage(
    states: dict[str, dict[str, Any]],
) -> None:
    known_by_bounds: dict[
        tuple[float, float, float, float],
        dict[tuple[str, str], dict[str, str]],
    ] = {}
    for state in states.values():
        for visual in state.get("visuals") or []:
            if not isinstance(visual, dict) or _visual_error_detail(visual):
                continue
            visual_type = _workflow_visual_type(visual)
            identity = _workflow_visual_identity(visual)
            bounds = _workflow_visual_bounds(visual)
            if (
                not identity
                or not bounds
                or not _workflow_is_data_visual_type(visual_type)
            ):
                continue
            records = known_by_bounds.setdefault(bounds, {})
            name = _workflow_visual_name(visual)
            existing = records.get(identity)
            if existing and existing["type"] != visual_type:
                existing["type"] = ""
            else:
                records[identity] = {"name": name, "type": visual_type}

    for state in states.values():
        for visual in state.get("visuals") or []:
            if (
                not isinstance(visual, dict)
                or not _visual_error_detail(visual)
                or _workflow_visual_identity(visual)
            ):
                continue
            bounds = _workflow_visual_bounds(visual)
            candidates = known_by_bounds.get(bounds, {}) if bounds else {}
            if len(candidates) != 1:
                continue
            identity, details = next(iter(candidates.items()))
            if not details["type"]:
                continue
            visual["_workflowLineageIdentity"] = identity
            visual["_workflowLineageName"] = details["name"]
            visual["_workflowLineageType"] = details["type"]


def _workflow_visual_text_lines(visual: dict[str, Any]) -> list[str]:
    text = str(visual.get("textWithLineBreaks") or visual.get("text") or "")
    ignored_controls = {
        "scroll up",
        "scroll down",
        "scroll left",
        "scroll right",
        "press enter to explore data",
        "see details",
    }
    return [
        re.sub(r"\s+", " ", line).strip()
        for line in text.splitlines()
        if line.strip()
        and re.sub(r"\s+", " ", line).strip().casefold() not in ignored_controls
    ]


def _workflow_visual_associated_elements(
    state: dict[str, Any],
    visual: dict[str, Any],
    field: str,
) -> list[dict[str, Any]]:
    dom = state.get("dom") or {}
    elements = dom.get(field) or []
    if not isinstance(elements, list):
        return []
    identity = str(
        visual.get("visualIdentity") or visual.get("associatedVisual") or ""
    ).strip()
    if identity:
        matching = [
            item for item in elements
            if isinstance(item, dict)
            and _normalized_header(str(item.get("associatedVisual") or ""))
            == _normalized_header(identity)
        ]
        if matching:
            return matching
    table_visuals = [
        item for item in state.get("visuals") or []
        if isinstance(item, dict)
        and _workflow_visual_type(item).casefold() in {"table", "matrix"}
    ]
    return [
        item for item in elements if isinstance(item, dict)
    ] if len(table_visuals) == 1 else []


def _workflow_visual_rendering_state(
    state: dict[str, Any],
    visual: dict[str, Any] | None,
) -> tuple[str, str]:
    if not visual:
        return "Unable to Verify", "no corresponding visual was captured"
    error = _visual_error_detail(visual)
    if error:
        return "Error", error
    lines = _workflow_visual_text_lines(visual)
    normalized_lines = [_normalized_header(line) for line in lines]
    if any(line in {"loading", "loading...", "please wait"} for line in normalized_lines):
        return "Loading", "the visual was still loading when captured"
    if any(line in {"(blank)", "blank"} for line in normalized_lines):
        return "Blank", "the visual displays a blank value"

    visual_type = _workflow_visual_type(visual).casefold()
    if visual_type in {"table", "matrix"}:
        headers = _workflow_visual_associated_elements(
            state,
            visual,
            "columnHeaders",
        )
        header_texts = [
            str(item.get("text") or "").strip()
            for item in headers
            if str(item.get("text") or "").strip()
        ]
        if not header_texts:
            return "Unable to Verify", "table column headers were not captured"
        header_keys = [_normalized_header(item) for item in header_texts]
        trailing_lines: list[str] | None = None
        for start in range(len(normalized_lines) - len(header_keys) + 1):
            if normalized_lines[start:start + len(header_keys)] == header_keys:
                trailing_lines = lines[start + len(header_keys):]
                break
        if trailing_lines is None:
            return (
                "Unable to Verify",
                "captured table content could not be aligned with its column headers",
            )
        values = _workflow_visual_associated_elements(state, visual, "values")
        has_nonempty_values = any(
            str(item.get("text") or "").strip() for item in values
        )
        has_detail_text = any(
            line
            and not re.fullmatch(
                r"(?:grand\s+)?total|subtotal",
                _normalized_header(line),
            )
            for line in trailing_lines
        )
        if has_nonempty_values or has_detail_text:
            return "Rendered", "visible table content was captured"
        return "No data", "column headers and a total row are visible, with no detail rows"

    if any(line in {"no data", "no results", "no results found", "no records"} for line in normalized_lines):
        return "No data", "the visual explicitly reports no data"
    title = _normalized_header(str(
        visual.get("visualTitle")
        or visual.get("title")
        or visual.get("ariaLabel")
        or ""
    ))
    content_lines = [
        line for line in lines
        if _normalized_header(line) != title
    ]
    if "kpi" in visual_type or "card" in visual_type:
        if any(_is_metric_value(line) for line in content_lines) or _has_metric_card_evidence(
            "\n".join(lines),
            visual,
        ):
            return "Rendered", "a visible metric was captured"
        return "Unable to Verify", "no visible metric was captured"
    if "chart" in visual_type:
        if _has_time_series_line_chart_evidence("\n".join(lines), visual):
            return "Rendered", "visible chart labels were captured"
        if content_lines:
            return "Rendered", "visible chart content was captured"
        return "Unable to Verify", "no visible chart content was captured"
    if content_lines and _workflow_is_data_visual_type(visual_type):
        return "Rendered", "visible visual content was captured"
    return "Unable to Verify", "the captured evidence does not establish a rendered state"


def _workflow_pair_filter_visuals(
    base_visuals: list[dict[str, Any]],
    compare_visuals: list[dict[str, Any]],
) -> list[tuple[dict[str, Any] | None, dict[str, Any] | None]]:
    pairs: list[tuple[dict[str, Any] | None, dict[str, Any] | None]] = []
    unmatched_base = set(range(len(base_visuals)))
    unmatched_compare = set(range(len(compare_visuals)))
    base_keys: dict[tuple[str, str], list[int]] = {}
    compare_keys: dict[tuple[str, str], list[int]] = {}
    for index, visual in enumerate(base_visuals):
        identity = _workflow_visual_identity(visual)
        if identity:
            base_keys.setdefault(identity, []).append(index)
    for index, visual in enumerate(compare_visuals):
        identity = _workflow_visual_identity(visual)
        if identity:
            compare_keys.setdefault(identity, []).append(index)
    for identity, base_indexes in base_keys.items():
        compare_indexes = compare_keys.get(identity, [])
        if len(base_indexes) == len(compare_indexes) == 1:
            base_index, compare_index = base_indexes[0], compare_indexes[0]
            pairs.append((base_visuals[base_index], compare_visuals[compare_index]))
            unmatched_base.discard(base_index)
            unmatched_compare.discard(compare_index)

    compatible_pairs = []
    for base_index in unmatched_base:
        base_visual = base_visuals[base_index]
        base_identity = _workflow_visual_identity(base_visual)
        base_type = _workflow_visual_type(base_visual).casefold()
        base_bounds = _workflow_visual_bounds(base_visual)
        for compare_index in unmatched_compare:
            compare_visual = compare_visuals[compare_index]
            compare_identity = _workflow_visual_identity(compare_visual)
            if base_identity and compare_identity:
                continue
            compare_type = _workflow_visual_type(compare_visual).casefold()
            compare_bounds = _workflow_visual_bounds(compare_visual)
            same_type = (
                base_type == compare_type
                and _workflow_is_data_visual_type(base_type)
            )
            has_error = bool(
                _visual_error_detail(base_visual)
                or _visual_error_detail(compare_visual)
            )
            if (
                base_bounds
                and base_bounds == compare_bounds
                and (same_type or has_error)
            ):
                compatible_pairs.append((base_index, compare_index))

    for base_index, compare_index in compatible_pairs:
        if (
            base_index not in unmatched_base
            or compare_index not in unmatched_compare
        ):
            continue
        base_candidates = [
            pair for pair in compatible_pairs if pair[0] == base_index
        ]
        compare_candidates = [
            pair for pair in compatible_pairs if pair[1] == compare_index
        ]
        if len(base_candidates) == len(compare_candidates) == 1:
            pairs.append((base_visuals[base_index], compare_visuals[compare_index]))
            unmatched_base.discard(base_index)
            unmatched_compare.discard(compare_index)

    pairs.extend((base_visuals[index], None) for index in sorted(unmatched_base))
    pairs.extend((None, compare_visuals[index]) for index in sorted(unmatched_compare))
    return pairs


def _workflow_filter_visual_pair_result(
    base_state: dict[str, Any] | None,
    compare_state: dict[str, Any] | None,
    base_visual: dict[str, Any] | None,
    compare_visual: dict[str, Any] | None,
) -> str:
    base_rendering, _ = _workflow_visual_rendering_state(
        base_state or {},
        base_visual,
    )
    compare_rendering, _ = _workflow_visual_rendering_state(
        compare_state or {},
        compare_visual,
    )
    if "Error" in {base_rendering, compare_rendering}:
        return "Fail"
    if not base_visual or not compare_visual:
        return "Unable to Verify"
    if (
        base_state
        and str(base_state.get("status") or "").casefold() != "completed"
    ) or (
        compare_state
        and str(compare_state.get("status") or "").casefold() != "completed"
    ):
        return "Unable to Verify"
    base_type = _workflow_visual_type(base_visual).casefold()
    compare_type = _workflow_visual_type(compare_visual).casefold()
    placeholders = {"", "unidentified", "not available", "undefined"}
    if (
        base_type not in placeholders
        and compare_type not in placeholders
        and base_type != compare_type
    ):
        return "Fail"
    if "Unable to Verify" in {base_rendering, compare_rendering} or "Loading" in {
        base_rendering,
        compare_rendering,
    }:
        return "Unable to Verify"
    for state in (base_state, compare_state):
        if not state:
            continue
        filter_result = str(state.get("filter_result_status") or "").casefold()
        if filter_result == "fail":
            return "Fail"
        if filter_result == "unable to verify":
            return "Unable to Verify"
    return "Pass" if base_rendering == compare_rendering else "Fail"


def _workflow_filter_state_snapshots(tab: dict[str, Any]) -> dict[str, dict[str, Any]]:
    state_scenarios = {
        "filter-1-only": "Filter 1",
        "filter-1-plus-filter-2": "Filter 2 (cumulative)",
    }
    evidence_by_scenario = {
        _normalized_header(item["scenario"]): item
        for item in _workflow_filter_selections(tab)
    }
    states = {}
    execution = tab.get("scenarioExecution") or {}
    for snapshot in execution.get("stateSnapshots") or []:
        if not isinstance(snapshot, dict):
            continue
        state = _normalized_header(snapshot.get("state") or "").replace("_", "-")
        if state.startswith("workflow-"):
            state = state[len("workflow-"):]
        plan_step = re.fullmatch(r"filter-plan-step-(\d+)", state)
        if plan_step:
            step_number = int(plan_step.group(1))
            scenario = (
                "Filter 1" if step_number == 1
                else f"Filter {step_number} (cumulative)"
            )
        else:
            scenario = state_scenarios.get(state)
        if not scenario:
            continue
        evidence = evidence_by_scenario.get(_normalized_header(scenario), {})
        dom = snapshot.get("dom") or {}
        states[scenario] = {
            "dom": dom,
            "visuals": _workflow_filter_visual_inventory(dom),
            "filters": _filter_selections(dom),
            "status": evidence.get("status") or "completed",
            "detail": evidence.get("detail", ""),
            "filter_result_status": evidence.get("filter_result_status", ""),
            "filter_result_detail": evidence.get("filter_result_detail", ""),
            "selected_filters": evidence.get("selected_filters", []),
            "visual_errors": _workflow_visual_errors(dom),
        }
    return states


def _workflow_visual_state_data(
    tab: dict[str, Any],
    captured_states: dict[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    states = {
        scenario: dict(state)
        for scenario, state in captured_states.items()
    }
    for evidence in _workflow_filter_selections(tab):
        state = states.setdefault(evidence["scenario"], {
            "filters": [],
            "visual_errors": [],
            "visuals": [],
            "dom": {},
        })
        state.setdefault("filters", [])
        state.setdefault("visual_errors", [])
        state.setdefault("visuals", [])
        state.setdefault("dom", {})
        for key in (
            "status",
            "detail",
            "filter_result_status",
            "filter_result_detail",
            "selected_filters",
        ):
            if evidence.get(key) or key not in state:
                state[key] = evidence.get(key, "")
    return states


def _workflow_visual_state_side_text(
    state: dict[str, Any] | None,
    dashboard_name: str,
) -> str:
    if not state:
        return f"{dashboard_name} Dashboard capture is unavailable."
    errors = state.get("visual_errors") or []
    if errors:
        descriptions = [
            (
                f"{error['name']} displays an error: {error['detail']}"
                if error["name"] == "Unidentified visual"
                else f"{error['name']}: {error['detail']}"
            )
            for error in errors
        ]
        return f"{dashboard_name} Dashboard: {'; '.join(descriptions)}."
    if str(state.get("filter_result_status") or "").casefold() == "fail":
        detail = str(state.get("filter_result_detail") or "").strip().rstrip(".")
        if not detail:
            detail = "the selected filter produced no usable visual data"
        return f"{dashboard_name} Dashboard did not render usable data: {detail}."
    if str(state.get("filter_result_status") or "").casefold() == "pass":
        return (
            f"{dashboard_name} Dashboard workflow reported usable data, but "
            "per-visual rendering evidence was not captured."
        )
    if str(state.get("filter_result_status") or "").casefold() == "unable to verify":
        detail = str(
            state.get("filter_result_detail") or state.get("detail") or ""
        ).strip()
        if not detail:
            detail = "the workflow did not confirm usable visual data"
        return f"{dashboard_name} Dashboard rendering could not be verified: {detail}."
    return f"No per-visual rendering evidence was captured for {dashboard_name} Dashboard."


def _workflow_filter_visual_side_text(
    state: dict[str, Any] | None,
    visual: dict[str, Any] | None,
    dashboard_name: str,
) -> str:
    if not state:
        return f"{dashboard_name} Dashboard capture is unavailable."
    if not visual:
        return (
            f"{dashboard_name} Dashboard has no reliably paired visual in "
            "the captured state."
        )
    rendering, detail = _workflow_visual_rendering_state(state, visual)
    visual_name = _workflow_visual_name(visual)
    if rendering == "Error":
        observation = (
            f"{dashboard_name} Dashboard {visual_name} displays an error: {detail}."
        )
    elif rendering == "No data":
        observation = (
            f"{dashboard_name} Dashboard {visual_name}: {detail}."
        )
    elif rendering == "Blank":
        observation = (
            f"{dashboard_name} Dashboard {visual_name} displays blank content."
        )
    elif rendering == "Loading":
        observation = (
            f"{dashboard_name} Dashboard {visual_name} was still loading when captured."
        )
    elif rendering == "Rendered":
        observation = (
            f"{dashboard_name} Dashboard {visual_name} rendered visible content; "
            "underlying values were not compared."
        )
    else:
        observation = (
            f"{dashboard_name} Dashboard rendering for {visual_name} could not "
            f"be verified: {detail}."
        )
    if visual.get("_workflowLineageType") and rendering == "Error":
        observation += (
            " The visual identity and type are carried from a successful capture "
            "of the same visual in another filter state."
        )
    if str(state.get("filter_result_status") or "").casefold() == "fail" and rendering != "Error":
        workflow_detail = str(
            state.get("filter_result_detail") or state.get("detail") or ""
        ).strip()
        if workflow_detail:
            observation += f" Workflow rendering check failed: {workflow_detail}."
    return observation


def _workflow_selected_filter_values(state: dict[str, Any] | None) -> list[tuple[str, str]]:
    if not state:
        return []
    selected_filters = state.get("selected_filters") or []
    values = []
    for item in selected_filters:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        raw_value = item.get("value")
        values.append((
            name,
            str(raw_value if raw_value is not None else "").strip(),
        ))
    if not values:
        values = [
            (str(name).strip(), str(value).strip())
            for name, value in state.get("filters") or []
            if str(name).strip()
        ]
    return [
        (name, value)
        for name, value in values
        if not _is_filter_value_unavailable(value)
    ]


def _workflow_filter_state_description(
    base_state: dict[str, Any] | None,
    compare_state: dict[str, Any] | None,
) -> str:
    base_values = _workflow_selected_filter_values(base_state)
    compare_values = _workflow_selected_filter_values(compare_state)
    if base_values and compare_values and base_values == compare_values:
        return "; ".join(f"{name}={value}" for name, value in base_values)
    descriptions = []
    if base_values:
        descriptions.append(
            "Base: " + "; ".join(f"{name}={value}" for name, value in base_values)
        )
    if compare_values:
        descriptions.append(
            "Compare: " + "; ".join(f"{name}={value}" for name, value in compare_values)
        )
    return " | ".join(descriptions)


def _workflow_visual_state_type(state: dict[str, Any] | None) -> str:
    if not state:
        return "Not Available"
    visual_types = list(dict.fromkeys(
        _canonical_report_visual_type(error.get("type")).strip()
        for error in state.get("visual_errors") or []
        if str(error.get("type") or "").strip()
    ))
    if len(visual_types) == 1:
        return visual_types[0]
    return "Multiple" if visual_types else "Not Available"


def _workflow_filter_visual_rows(
    page_name: str,
    base_states: dict[str, dict[str, Any]],
    compare_states: dict[str, dict[str, Any]],
) -> list[list[Any]]:
    _workflow_attach_visual_lineage(base_states)
    _workflow_attach_visual_lineage(compare_states)
    rows = []
    scenarios = list(dict.fromkeys([*base_states, *compare_states]))
    for scenario in scenarios:
        base_state = base_states.get(scenario)
        compare_state = compare_states.get(scenario)
        base_visuals = list((base_state or {}).get("visuals") or [])
        compare_visuals = list((compare_state or {}).get("visuals") or [])
        visual_pairs = _workflow_pair_filter_visuals(
            base_visuals,
            compare_visuals,
        )
        filter_state = _workflow_filter_state_description(base_state, compare_state)
        observation_prefix = (
            f"{scenario} filter state ({filter_state}): "
            if filter_state
            else f"{scenario} filter state: "
        )
        if not visual_pairs:
            result = "Unable to Verify"
            visual_errors = [
                error
                for state in (base_state, compare_state)
                if state
                for error in state.get("visual_errors") or []
            ]
            visual_name = (
                visual_errors[0]["name"]
                if len(visual_errors) == 1
                else "Unidentified visual"
            )
            observation = (
                f"{observation_prefix}No individual data visual could be "
                "reliably identified. "
                f"{_workflow_visual_state_side_text(base_state, 'Base')} "
                f"{_workflow_visual_state_side_text(compare_state, 'Compare')}"
            )
            rows.append([
                "",
                page_name,
                _workflow_visual_state_type(compare_state),
                _workflow_visual_state_type(base_state),
                visual_name,
                f"Rendering after {scenario}",
                observation,
                result,
            ])
            continue

        for base_visual, compare_visual in visual_pairs:
            result = _workflow_filter_visual_pair_result(
                base_state,
                compare_state,
                base_visual,
                compare_visual,
            )
            base_name = _workflow_visual_name(base_visual)
            compare_name = _workflow_visual_name(compare_visual)
            visual_name = (
                base_name
                if base_name != "Unidentified visual"
                else compare_name
            )
            observation = (
                f"{observation_prefix}"
                f"{_workflow_filter_visual_side_text(base_state, base_visual, 'Base')} "
                f"{_workflow_filter_visual_side_text(compare_state, compare_visual, 'Compare')}"
            )
            rows.append([
                "",
                page_name,
                _workflow_visual_type(compare_visual),
                _workflow_visual_type(base_visual),
                visual_name,
                f"Rendering after {scenario}",
                observation,
                result,
            ])
    return rows


def _ensure_visual_observation_reasons(
    visual_rows: list[list[Any]],
) -> None:
    for row in visual_rows:
        if len(row) < 8 or str(row[6] or "").strip():
            continue
        result = str(row[7] or "").strip().casefold()
        if result == "fail":
            row[6] = (
                "The check failed, but the captured evidence did not include "
                "a specific reason."
            )
        elif result == "unable to verify":
            row[6] = (
                "The check could not be verified because the captured evidence "
                "does not state why."
            )


def _group_workflow_filter_selections(
    selections: list[dict[str, Any]],
) -> dict[tuple[str, str], list[dict[str, Any]]]:
    grouped: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for item in selections:
        key = (_normalized_header(item["scenario"]), "")
        grouped.setdefault(key, []).append(item)
    return grouped


def _validation_analysis(result: dict[str, Any]) -> dict[str, Any]:
    reports = (result.get("reports") or [])[:2]
    requirements = set(result.get("requirements") or [])
    base = reports[0] if reports else {}
    compare = reports[1] if len(reports) > 1 else {}
    base_tabs = base.get("tabs") or []
    compare_tabs = compare.get("tabs") or []
    visual_rows = []
    filter_rows = []
    page_rows = []
    header_scroll_pages = 0
    for page_index in range(max(len(base_tabs), len(compare_tabs))):
        base_tab = base_tabs[page_index] if page_index < len(base_tabs) else {}
        compare_tab = compare_tabs[page_index] if page_index < len(compare_tabs) else {}
        base_name = base_tab.get("tabName", "")
        compare_name = compare_tab.get("tabName", "")
        page_name = compare_name or base_name or f"Page {page_index + 1}"
        base_dom = _initial_dom(base_tab) if base_tab else {}
        compare_dom = _initial_dom(compare_tab) if compare_tab else {}
        base_header_dom = _final_header_dom(base_tab, base_dom)
        compare_header_dom = _final_header_dom(compare_tab, compare_dom)
        captures_ok = (
            base_tab.get("status") == "ok"
            and compare_tab.get("status") == "ok"
        )
        base_headers = _table_headers(base_header_dom)
        compare_headers = _table_headers(compare_header_dom)
        base_header_groups = _table_header_groups(base_header_dom)
        compare_header_groups = _table_header_groups(compare_header_dom)
        groups_match = (
            bool(base_header_groups)
            and bool(compare_header_groups)
            and _header_group_signature(base_header_groups)
            == _header_group_signature(compare_header_groups)
        )
        groups_differ = (
            bool(base_header_groups)
            and bool(compare_header_groups)
            and not groups_match
        )
        group_evidence_is_asymmetric = bool(base_header_groups) != bool(
            compare_header_groups
        )
        base_scroll = _column_header_scroll_evidence(base_tab, base_header_dom)
        compare_scroll = _column_header_scroll_evidence(compare_tab, compare_header_dom)
        if base_scroll.get("complete") is True and compare_scroll.get("complete") is True:
            header_scroll_pages += 1
        base_visuals = _visual_inventory(base_dom)
        compare_visuals = _visual_inventory(compare_dom)

        base_page_title = ((base_tab.get("dom") or {}).get("page") or {}).get("title", "")
        compare_page_title = ((compare_tab.get("dom") or {}).get("page") or {}).get("title", "")
        page_rows.append([
            f"{page_index + 1:02d}",
            page_name,
            compare_page_title or "Not Available",
            base_page_title or "Not Available",
            "Page capture and identity",
            (
                f"Both captures completed for page '{page_name}'. "
                "Screenshot-based layout, branding, and refresh-date presentation were not captured."
                if captures_ok
                else "One or both page captures did not complete successfully."
            ),
            "Pass" if captures_ok and base_name == compare_name else "Unable to Verify",
            "Not Captured",
            "Not Captured",
        ])

        for base_visual, compare_visual in _pair_visuals(base_visuals, compare_visuals):
            base_type = (
                _canonical_report_visual_type(
                    base_visual.get("reportVisualType") or "Unidentified"
                )
                if base_visual else "Not Available"
            )
            compare_type = (
                _canonical_report_visual_type(
                    compare_visual.get("reportVisualType") or "Unidentified"
                )
                if compare_visual else "Not Available"
            )
            placeholder_types = {"", "undefined", "unidentified", "not available"}
            if (
                base_type.strip().casefold() in placeholder_types
                or compare_type.strip().casefold() in placeholder_types
            ):
                continue
            base_name, base_identity = (
                _visual_identity(base_visual) if base_visual else ("", None)
            )
            compare_name, compare_identity = (
                _visual_identity(compare_visual) if compare_visual else ("", None)
            )
            if (
                base_name.strip().casefold() == "unidentified"
                and compare_name.strip().casefold() == "unidentified"
            ):
                continue
            visual_name = (
                compare_name if compare_name != "Unidentified"
                else base_name or "Unidentified"
            )
            if base_visual and compare_visual:
                if not captures_ok:
                    type_result = "Unable to Verify"
                    type_observation = "One or both dashboard captures failed."
                elif "unidentified" in {base_type.casefold(), compare_type.casefold()}:
                    type_result = "Unable to Verify"
                    type_observation = (
                        "A matching visual was found, but DOM evidence does not establish its type on both dashboards."
                    )
                elif (
                    base_identity
                    and compare_identity
                    and base_identity[0] == compare_identity[0] == "name"
                    and _normalized_comparison_text(base_name)
                    != _normalized_comparison_text(compare_name)
                ):
                    type_result = "Fail"
                    type_observation = (
                        f"Visual titles differ: Base Dashboard shows '{base_name}', "
                        f"while Compare Dashboard shows '{compare_name}'."
                    )
                elif _normalized_comparison_text(base_type) == _normalized_comparison_text(compare_type):
                    type_result = "Pass"
                    type_observation = (
                        f"Both dashboards expose a {base_type} visual named '{visual_name}'. "
                        "Screenshot styling requires separate visual review."
                    )
                else:
                    type_result = "Fail"
                    type_observation = (
                        f"'{visual_name}' is {base_type} on the Base Dashboard and "
                        f"{compare_type} on the Compare Dashboard."
                    )
            else:
                opposite_visuals = compare_visuals if base_visual else base_visuals
                ambiguous_unidentified = any(
                    _visual_identity(item)[1] is None for item in opposite_visuals
                )
                if not captures_ok or ambiguous_unidentified:
                    type_result = "Unable to Verify"
                    type_observation = (
                        f"'{visual_name}' could not be reliably paired with a visual on the other dashboard."
                    )
                else:
                    type_result = "Fail"
                    present_on = "Base" if base_visual else "Compare"
                    type_observation = (
                        f"'{visual_name}' is present on the {present_on} Dashboard but no matching visual was found "
                        "on the other dashboard."
                    )
            visual_rows.append([
                f"{len(visual_rows) + 1:02d}",
                page_name,
                compare_type,
                base_type,
                visual_name,
                "Visual type and presence",
                type_observation,
                type_result,
            ])

        if base_headers or compare_headers:
            unique_base_headers = _deduplicate_headers(base_headers)
            unique_compare_headers = _deduplicate_headers(compare_headers)
            missing_from_base, missing_from_compare = _header_difference(
                unique_base_headers,
                unique_compare_headers,
            )
            if not base_headers or not compare_headers:
                missing_dashboard = (
                    "Base" if not base_headers else "Compare"
                )
                header_result = "Fail" if captures_ok else "Unable to Verify"
                header_observation = (
                    f"Table column headers were not captured on the "
                    f"{missing_dashboard} Dashboard."
                    if captures_ok
                    else
                    f"Header comparison could not be verified because column "
                    f"headers were not captured on the {missing_dashboard} "
                    "Dashboard and a page capture was incomplete."
                )
            elif group_evidence_is_asymmetric and (
                not missing_from_base
                and not missing_from_compare
                and [_normalized_comparison_text(item) for item in unique_base_headers]
                == [_normalized_comparison_text(item) for item in unique_compare_headers]
            ):
                header_result = "Unable to Verify"
                header_observation = (
                    "Leaf column headers match, but grouped-header evidence "
                    "was captured on only one dashboard."
                )
            elif (
                not missing_from_base
                and not missing_from_compare
                and [_normalized_comparison_text(item) for item in unique_base_headers]
                == [_normalized_comparison_text(item) for item in unique_compare_headers]
                and not groups_differ
            ):
                header_result = "Pass"
                header_observation = (
                    "Captured table column headers match after case-sensitive comparison, including captured grouped headings. "
                    f"Base Dashboard: {_header_summary(unique_base_headers, base_header_groups)}; "
                    f"Compare Dashboard: {_header_summary(unique_compare_headers, compare_header_groups)}. "
                    f"Base Dashboard end: {_dashboard_end_line(unique_base_headers)}; "
                    f"Compare Dashboard end: {_dashboard_end_line(unique_compare_headers)}. "
                    "Original header spelling is preserved in the detail sheets."
                    + (
                        " Full horizontal scroll or workflow capture was incomplete; this result applies to the captured headers."
                        if (
                            not captures_ok
                            or base_scroll.get("complete") is not True
                            or compare_scroll.get("complete") is not True
                        )
                        else ""
                    )
                )
            elif (
                base_scroll.get("complete") is not True
                or compare_scroll.get("complete") is not True
            ):
                incomplete_scroll_dashboards = [
                    dashboard
                    for dashboard, scroll in (
                        ("Base", base_scroll),
                        ("Compare", compare_scroll),
                    )
                    if scroll.get("complete") is not True
                ]
                header_result = "Unable to Verify"
                header_observation = (
                    "Header comparison could not be verified because complete "
                    "horizontal-scroll evidence is missing on "
                    + " and ".join(
                        f"{dashboard} Dashboard"
                        for dashboard in incomplete_scroll_dashboards
                    )
                    + "."
                )
            else:
                header_result = "Fail"
                differences = _header_mismatch_reasons(
                    unique_base_headers,
                    unique_compare_headers,
                    missing_from_base,
                    missing_from_compare,
                    groups_differ,
                    group_evidence_is_asymmetric,
                )
                header_observation = (
                    "Table column headers differ: " + "; ".join(differences) + "."
                )
            base_header_type = _header_dashboard_type(base_visuals, unique_base_headers)
            compare_header_type = _header_dashboard_type(
                compare_visuals,
                unique_compare_headers,
            )
            visual_rows.append([
                f"{len(visual_rows) + 1:02d}",
                page_name,
                compare_header_type,
                base_header_type,
                "Table column headers",
                "Table",
                header_observation,
                header_result,
            ])

        hierarchy_column_header_states = sorted(
            set(_hierarchy_row_header_states(base_tab))
            | set(_hierarchy_row_header_states(compare_tab)),
            key=lambda state: (
                0 if state.startswith("workflow-drill_down-") else 1,
                int(state.rsplit("-", 1)[-1]),
            ),
        )
        for state in hierarchy_column_header_states:
            base_state_headers = _captured_column_headers(base_tab, state)
            compare_state_headers = _captured_column_headers(compare_tab, state)
            match = re.fullmatch(
                r"workflow-(drill_down|hierarchy_expansion)-(\d+)",
                state,
            )
            stage_label = (
                "Drill-down" if match.group(1) == "drill_down"
                else "Hierarchy expansion"
            )
            visual_name = f"Table column headers ({stage_label} level {match.group(2)})"
            base_detail = "; ".join(base_state_headers or []) or "No column headers captured"
            compare_detail = "; ".join(compare_state_headers or []) or "No column headers captured"
            if base_state_headers is None or compare_state_headers is None:
                state_result = "Fail"
                state_observation = (
                    f"Column-header evidence after {stage_label.lower()} refresh failed "
                    "on one or both dashboards. "
                    f"Base: {base_detail}; Compare: {compare_detail}. "
                    f"Base Dashboard end: {_dashboard_end_line(base_state_headers)}; "
                    f"Compare Dashboard end: {_dashboard_end_line(compare_state_headers)}."
                )
            elif not base_state_headers and not compare_state_headers:
                state_result = "Fail"
                state_observation = (
                    f"No column headers were captured after {stage_label.lower()} refresh "
                    "on either dashboard. Base Dashboard end: No captured values; "
                    "Compare Dashboard end: No captured values."
                )
            elif [
                _normalized_comparison_text(value) for value in base_state_headers
            ] == [
                _normalized_comparison_text(value) for value in compare_state_headers
            ]:
                state_result = "Pass"
                state_observation = (
                    f"Column headers after {stage_label.lower()} refresh match in display order. "
                    f"Base: {base_detail}; Compare: {compare_detail}. "
                    f"Base Dashboard end: {_dashboard_end_line(base_state_headers)}; "
                    f"Compare Dashboard end: {_dashboard_end_line(compare_state_headers)}."
                    + (
                        " Workflow capture was incomplete; this result applies to the captured column headers."
                        if not captures_ok
                        else ""
                    )
                )
            else:
                state_result = "Fail"
                state_observation = (
                    f"Column headers after {stage_label.lower()} refresh differ. "
                    f"Base: {base_detail}; Compare: {compare_detail}."
                )
            visual_rows.append([
                f"{len(visual_rows) + 1:02d}",
                page_name,
                "Table",
                "Table",
                visual_name,
                "Table",
                state_observation,
                state_result,
            ])

        base_filters = _filter_selections(base_dom)
        compare_filters = _filter_selections(compare_dom)
        base_workflow_filters = _workflow_filter_selections(base_tab)
        compare_workflow_filters = _workflow_filter_selections(compare_tab)
        filter_names = list(dict.fromkeys(
            name.casefold()
            for name, _ in base_filters + compare_filters
        ))
        display_names = {}
        for filter_name, _ in base_filters + compare_filters:
            display_names.setdefault(filter_name.casefold(), filter_name)
        for normalized_name in filter_names:
            name = display_names[normalized_name]
            base_matches = [
                (filter_name, value) for filter_name, value in base_filters
                if filter_name.casefold() == normalized_name
            ]
            compare_matches = [
                (filter_name, value) for filter_name, value in compare_filters
                if filter_name.casefold() == normalized_name
            ]
            occurrences = max(len(base_matches), len(compare_matches))
            for occurrence in range(occurrences):
                base_filter_name, base_value = (
                    base_matches[occurrence]
                    if occurrence < len(base_matches)
                    else ("Not Available", "Not Available")
                )
                compare_filter_name, compare_value = (
                    compare_matches[occurrence]
                    if occurrence < len(compare_matches)
                    else ("Not Available", "Not Available")
                )
                if (
                    _is_filter_value_unavailable(base_value)
                    and _is_filter_value_unavailable(compare_value)
                ):
                    continue
                if not base_matches or not compare_matches:
                    continue
                if "Not Available" in (base_value, compare_value):
                    filter_result = "Unable to Verify"
                    observation = "The filter was detected, but its selected value could not be read."
                elif _normalized_comparison_text(base_filter_name) != _normalized_comparison_text(compare_filter_name):
                    filter_result = "Fail"
                    observation = (
                        f"Filter names differ: Base Dashboard shows '{base_filter_name}', "
                        f"while Compare Dashboard shows '{compare_filter_name}'."
                    )
                elif _normalized_comparison_text(base_value) == _normalized_comparison_text(compare_value):
                    filter_result = "Pass"
                    observation = _FILTER_SELECTION_PASS_OBSERVATION
                else:
                    filter_result = "Fail"
                    observation = (
                        f"Filter selection differs: Base Dashboard shows '{base_value}', "
                        f"while Compare Dashboard shows '{compare_value}'."
                    )
                filter_rows.append([
                    f"{len(filter_rows) + 1:02d}",
                    page_name,
                    "Initial",
                    compare_value,
                    base_value,
                    name,
                    observation,
                    filter_result,
                ])

        base_workflow_states = _workflow_filter_state_snapshots(base_tab)
        compare_workflow_states = _workflow_filter_state_snapshots(compare_tab)
        base_visual_states = _workflow_visual_state_data(
            base_tab,
            base_workflow_states,
        )
        compare_visual_states = _workflow_visual_state_data(
            compare_tab,
            compare_workflow_states,
        )
        for visual_state_row in _workflow_filter_visual_rows(
            page_name,
            base_visual_states,
            compare_visual_states,
        ):
            visual_state_row[0] = f"{len(visual_rows) + 1:02d}"
            visual_rows.append(visual_state_row)
        workflow_visual_results = {}
        visual_result_priority = {
            "pass": 0,
            "unable to verify": 1,
            "fail": 2,
        }
        for row in visual_rows:
            check = str(row[5] or "")
            if row[1] != page_name or not check.startswith("Rendering after "):
                continue
            scenario = check[len("Rendering after "):].casefold()
            status = str(row[7] or "").strip().casefold()
            current = workflow_visual_results.get(scenario)
            if current is None or visual_result_priority.get(
                status,
                1,
            ) > visual_result_priority.get(current, 1):
                workflow_visual_results[scenario] = status
        if base_workflow_states or compare_workflow_states:
            scenarios = list(dict.fromkeys([
                *base_workflow_states,
                *compare_workflow_states,
            ]))
            for scenario in scenarios:
                base_state = base_workflow_states.get(scenario)
                compare_state = compare_workflow_states.get(scenario)
                if not base_state and not compare_state:
                    continue
                base_state_filters = base_state["filters"] if base_state else []
                compare_state_filters = compare_state["filters"] if compare_state else []
                filter_names = list(dict.fromkeys(
                    [name.casefold() for name, _ in base_state_filters]
                    + [name.casefold() for name, _ in compare_state_filters]
                ))
                display_names = {
                    name.casefold(): name
                    for name, _ in base_state_filters + compare_state_filters
                }
                for normalized_name in filter_names:
                    name = display_names[normalized_name]
                    if _is_aggregate_filter_name(name):
                        continue
                    base_matches = [
                        value for filter_name, value in base_state_filters
                        if filter_name.casefold() == normalized_name
                    ]
                    compare_matches = [
                        value for filter_name, value in compare_state_filters
                        if filter_name.casefold() == normalized_name
                    ]
                    base_name_matches = [
                        filter_name for filter_name, _ in base_state_filters
                        if filter_name.casefold() == normalized_name
                    ]
                    compare_name_matches = [
                        filter_name for filter_name, _ in compare_state_filters
                        if filter_name.casefold() == normalized_name
                    ]
                    occurrences = max(len(base_matches), len(compare_matches))
                    for occurrence in range(occurrences):
                        base_value = (
                            base_matches[occurrence]
                            if occurrence < len(base_matches)
                            else "Not Available"
                        )
                        compare_value = (
                            compare_matches[occurrence]
                            if occurrence < len(compare_matches)
                            else "Not Available"
                        )
                        base_filter_name = (
                            base_name_matches[occurrence]
                            if occurrence < len(base_name_matches)
                            else "Not Available"
                        )
                        compare_filter_name = (
                            compare_name_matches[occurrence]
                            if occurrence < len(compare_name_matches)
                            else "Not Available"
                        )
                        if (
                            _is_filter_value_unavailable(base_value)
                            and _is_filter_value_unavailable(compare_value)
                        ):
                            continue
                        base_status = base_state["status"] if base_state else "missing"
                        compare_status = compare_state["status"] if compare_state else "missing"
                        if (
                            not base_state
                            or not compare_state
                            or base_status.casefold() != "completed"
                            or compare_status.casefold() != "completed"
                        ):
                            workflow_result = "Unable to Verify"
                            workflow_observation = (
                                f"{scenario} filter state could not be verified. "
                                f"Base status: {base_status}; Compare status: {compare_status}."
                            )
                        elif not base_matches or not compare_matches:
                            workflow_result = "Fail"
                            workflow_observation = (
                                f"{scenario} filter '{name}' was not available on both dashboards."
                            )
                        elif "Not Available" in (base_value, compare_value):
                            workflow_result = "Unable to Verify"
                            workflow_observation = (
                                f"{scenario} filter '{name}' was detected, but its selected value "
                                "could not be read."
                            )
                        elif _normalized_comparison_text(base_filter_name) != _normalized_comparison_text(compare_filter_name):
                            workflow_result = "Fail"
                            workflow_observation = (
                                f"{scenario} filter names differ: Base Dashboard shows "
                                f"'{base_filter_name}', while Compare Dashboard shows "
                                f"'{compare_filter_name}'."
                            )
                        elif _normalized_comparison_text(base_value) == _normalized_comparison_text(compare_value):
                            workflow_result = "Pass"
                            workflow_observation = (
                                _FILTER_AND_VISUAL_PASS_OBSERVATION
                                if workflow_visual_results.get(scenario.casefold()) == "pass"
                                else _FILTER_WORKFLOW_PASS_OBSERVATION
                            )
                        else:
                            workflow_result = "Fail"
                            workflow_observation = (
                                f"{scenario} filter selection differs: Base Dashboard shows "
                                f"'{base_value}', while Compare Dashboard shows '{compare_value}'."
                            )
                        filter_rows.append([
                            f"{len(filter_rows) + 1:02d}",
                            page_name,
                            scenario,
                            compare_value,
                            base_value,
                            name,
                            workflow_observation,
                            workflow_result,
                        ])
        else:
            base_workflow_groups = _group_workflow_filter_selections(base_workflow_filters)
            compare_workflow_groups = _group_workflow_filter_selections(compare_workflow_filters)
            workflow_keys = list(dict.fromkeys(
                list(base_workflow_groups) + list(compare_workflow_groups)
            ))
            for key in workflow_keys:
                base_matches = base_workflow_groups.get(key, [])
                compare_matches = compare_workflow_groups.get(key, [])
                occurrences = max(len(base_matches), len(compare_matches))
                for occurrence in range(occurrences):
                    base_selection = (
                        base_matches[occurrence] if occurrence < len(base_matches) else None
                    )
                    compare_selection = (
                        compare_matches[occurrence]
                        if occurrence < len(compare_matches)
                        else None
                    )
                    base_value = (
                        base_selection["value"] if base_selection else "Not Available"
                    )
                    compare_value = (
                        compare_selection["value"] if compare_selection else "Not Available"
                    )
                    if (
                        _is_filter_value_unavailable(base_value)
                        and _is_filter_value_unavailable(compare_value)
                    ):
                        continue
                    scenario = (
                        compare_selection["scenario"] if compare_selection
                        else base_selection["scenario"] if base_selection
                        else "Workflow scenario"
                    )
                    name = (
                        compare_selection["name"] if compare_selection
                        else base_selection["name"] if base_selection
                        else "Filter"
                    )
                    base_status = base_selection["status"] if base_selection else "missing"
                    compare_status = compare_selection["status"] if compare_selection else "missing"
                    base_detail = base_selection["detail"] if base_selection else ""
                    compare_detail = compare_selection["detail"] if compare_selection else ""
                    retained_values_match = True
                    retained_case_mismatch = False
                    retained_summary = ""
                    if scenario.endswith(" (cumulative)"):
                        base_retained = (
                            base_selection.get("retained_filters", [])
                            if base_selection else []
                        )
                        compare_retained = (
                            compare_selection.get("retained_filters", [])
                            if compare_selection else []
                        )
                        retained_values_match = len(base_retained) == len(compare_retained)
                        retained_descriptions = []
                        for base_item, compare_item in zip(base_retained, compare_retained):
                            retained_base_name = base_item.get("name", "")
                            retained_compare_name = compare_item.get("name", "")
                            retained_base_value = base_item.get("value", "Not Available")
                            retained_compare_value = compare_item.get("value", "Not Available")
                            if (
                                _normalized_comparison_text(retained_base_name)
                                != _normalized_comparison_text(retained_compare_name)
                            ):
                                if _only_case_differs(retained_base_name, retained_compare_name):
                                    retained_case_mismatch = True
                                retained_values_match = False
                            if _is_filter_value_unavailable(retained_base_value) or \
                                _is_filter_value_unavailable(retained_compare_value):
                                retained_values_match = False
                            elif _normalized_comparison_text(retained_base_value) != \
                                _normalized_comparison_text(retained_compare_value):
                                if _only_case_differs(retained_base_value, retained_compare_value):
                                    retained_case_mismatch = True
                                retained_values_match = False
                            retained_descriptions.append(
                                f"{retained_base_name}='{retained_base_value}' on Base / "
                                f"{retained_compare_name}='{retained_compare_value}' on Compare"
                            )
                        if scenario == "Filter 2 (cumulative)" and base_retained and compare_retained:
                            retained_summary = (
                                f" Filter 1 retained as '{base_retained[0]['value']}' on Base and "
                                f"'{compare_retained[0]['value']}' on Compare."
                            )
                        elif retained_descriptions:
                            retained_summary = (
                                " Prior cumulative selections: " +
                                "; ".join(retained_descriptions) + "."
                            )
                    if (
                        not captures_ok
                        or not base_selection
                        or not compare_selection
                        or base_status.casefold() != "completed"
                        or compare_status.casefold() != "completed"
                        or "Not Available" in (base_value, compare_value)
                    ):
                        workflow_result = "Unable to Verify"
                        workflow_observation = (
                            f"{scenario} could not be verified. "
                            f"Base status: {base_status}; Compare status: {compare_status}."
                        )
                        if base_detail:
                            workflow_observation += f" Base detail: {base_detail}"
                        if compare_detail:
                            workflow_observation += f" Compare detail: {compare_detail}"
                    elif retained_case_mismatch:
                        workflow_result = "Fail"
                        workflow_observation = (
                            f"{scenario} prior cumulative filter value or name differs by capitalization."
                            f"{retained_summary}"
                        )
                    elif not retained_values_match:
                        workflow_result = "Unable to Verify"
                        workflow_observation = (
                            f"{scenario} used different prior cumulative selections or filter names on the two dashboards."
                            f"{retained_summary}"
                        )
                    elif _only_case_differs(
                        base_selection["name"],
                        compare_selection["name"],
                    ):
                        workflow_result = "Fail"
                        workflow_observation = (
                            f"{scenario} filter names differ by capitalization: "
                            f"Base '{base_selection['name']}', Compare "
                            f"'{compare_selection['name']}'."
                        )
                    elif (
                        _normalized_comparison_text(base_selection["name"])
                        != _normalized_comparison_text(compare_selection["name"])
                    ):
                        workflow_result = "Unable to Verify"
                        workflow_observation = (
                            f"{scenario} selected different filter names on the two dashboards: "
                            f"Base '{base_selection['name']}', Compare '{compare_selection['name']}'."
                        )
                    elif _normalized_comparison_text(base_value) == _normalized_comparison_text(compare_value):
                        workflow_result = "Pass"
                        workflow_observation = (
                            (
                                _FILTER_AND_VISUAL_PASS_OBSERVATION
                                if workflow_visual_results.get(scenario.casefold()) == "pass"
                                else _FILTER_WORKFLOW_PASS_OBSERVATION
                            ) + retained_summary
                        )
                    elif _only_case_differs(base_value, compare_value):
                        workflow_result = "Fail"
                        workflow_observation = (
                            f"{scenario} selected values differ by capitalization: "
                            f"Base '{base_value}', Compare '{compare_value}'."
                            f"{retained_summary}"
                        )
                    else:
                        workflow_result = "Unable to Verify"
                        workflow_observation = (
                            f"{scenario} applied different selected values independently "
                            f"(Base: '{base_value}'; Compare: '{compare_value}'); the changed-state "
                            f"comparison is not verified because the workflow inputs differ.{retained_summary}"
                        )
                    filter_rows.append([
                        f"{len(filter_rows) + 1:02d}",
                        page_name,
                        scenario,
                        compare_value,
                        base_value,
                        name,
                        workflow_observation,
                        workflow_result,
                    ])

    _ensure_visual_observation_reasons(visual_rows)
    counted_results = [
        row[-1] for row in filter_rows
    ] + [
        row[7] for row in visual_rows
    ]
    return {
        "filter_rows": filter_rows,
        "visual_rows": visual_rows,
        "page_rows": page_rows,
        "check_results": counted_results,
        "header_scroll_pages": header_scroll_pages,
        "paired_pages": min(len(base_tabs), len(compare_tabs)),
    }


def _screenshot_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    comparison = result.get("comparison") or {}
    screenshots = comparison.get("screenshots") or []
    if screenshots:
        for screenshot in screenshots:
            yield [
                screenshot.get("dashboard_index", 0) + 1,
                screenshot.get("page") or screenshot.get("tab_index", ""),
                screenshot.get("state", ""),
                screenshot.get("path", ""),
                "",
            ]
    coverage = comparison.get("screenshot_coverage") or []
    if coverage:
        for item in coverage:
            if item.get("requested") and not item.get("captured"):
                yield [
                    f"Dashboard {item.get('dashboard_index', 0) + 1}",
                    item.get("page") or item.get("tab_index", ""),
                    "initial",
                    item.get("path", ""),
                    item.get("error") or "Initial screenshot was requested but not captured.",
                ]
        if screenshots or any(item.get("requested") for item in coverage):
            return
    if screenshots:
        return
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            yield [
                dashboard,
                tab.get("tabName", ""),
                "",
                "",
                "No screenshots were captured for this run.",
            ]


def _scenario_metadata(
    result: dict[str, Any],
    run_directory: Path,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    metadata = result.get("scenarioGeneration") or {}
    request_path = run_directory / "request.json"
    if not metadata and request_path.is_file():
        request = json.loads(request_path.read_text(encoding="utf-8"))
        metadata = request.get("scenarioGeneration") or {}
    scenario_path = run_directory / "scenario_generation.yml"
    config = (
        yaml.safe_load(scenario_path.read_text(encoding="utf-8")) or {}
        if scenario_path.is_file()
        else {}
    )
    scenarios = config.get("scenarios") or []
    sources = list(dict.fromkeys(
        scenario.get("source", "")
        for scenario in scenarios
        if scenario.get("source")
    ))
    source = metadata.get("source") or ", ".join(sources) or "Not recorded"
    provider = metadata.get("provider")
    if not provider and "adk_vertex" in source:
        provider = "Vertex AI via Google ADK"
    return {
        "provider": provider or "Not recorded",
        "model": metadata.get("model") or "Not recorded for this run",
        "source": source,
        "generatedAt": metadata.get("generatedAt") or "Not recorded",
        "scenarioCount": metadata.get("scenarioCount", len(scenarios)),
    }, scenarios


def _scenario_generation_rows(
    result: dict[str, Any],
    run_directory: Path,
) -> Iterable[list[Any]]:
    metadata, scenarios = _scenario_metadata(result, run_directory)
    yield ["Generator", "Provider", metadata["provider"], "", ""]
    yield ["Generator", "Model", metadata["model"], "", ""]
    yield ["Generator", "Source", metadata["source"], "", ""]
    yield ["Generator", "Generated at", metadata["generatedAt"], "", ""]
    yield ["Generator", "Scenario count", metadata["scenarioCount"], "", ""]
    for scenario in scenarios:
        steps = scenario.get("steps") or []
        yield [
            "Generated scenario",
            scenario.get("page", ""),
            scenario.get("id", ""),
            len(steps),
            ", ".join(step.get("action", "") for step in steps),
        ]


def _scenario_yaml_rows(run_directory: Path) -> Iterable[list[Any]]:
    scenario_path = run_directory / "scenario_generation.yml"
    if not scenario_path.is_file():
        yield ["", "", "", "", "", "", "", "", "Scenario YAML was not saved for this run."]
        return
    config = yaml.safe_load(scenario_path.read_text(encoding="utf-8")) or {}
    for scenario in config.get("scenarios") or []:
        for index, step in enumerate(scenario.get("steps") or [], start=1):
            yield [
                scenario.get("id", ""),
                scenario.get("page", ""),
                scenario.get("visual", ""),
                index,
                step.get("action", ""),
                step.get("target", ""),
                step.get("target_id", ""),
                step.get("value", ""),
                step.get("ai_hint", ""),
            ]


def _scroll_evidence_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            dom = tab.get("dom") or {}
            scroll = dom.get("columnHeaderScroll") or {}
            if not scroll:
                yield [
                    dashboard,
                    tab.get("tabName", ""),
                    "Merged header result",
                    "",
                    "Not Recorded",
                    ", ".join(_table_headers(dom)),
                    "This saved run has no live horizontal-scroll evidence; rerun to verify all headers.",
                ]
                continue
            for snapshot in dom.get("columnHeaderScrollSnapshots") or []:
                headers = snapshot.get("headers") or []
                yield [
                    dashboard,
                    tab.get("tabName", ""),
                    "Scrolled view",
                    f"{snapshot.get('direction', '')} #{snapshot.get('index', '')}",
                    scroll.get("complete", False),
                    ", ".join(
                        str(item.get("text") or "").strip()
                        for item in headers
                        if isinstance(item, dict) and item.get("text")
                    ),
                    scroll.get("note", ""),
                ]
            yield [
                dashboard,
                tab.get("tabName", ""),
                "Merged header result",
                "",
                scroll.get("complete", False),
                ", ".join(_table_headers(dom)),
                scroll.get("note", ""),
            ]


def _slicer_option_rows(result: dict[str, Any]) -> Iterable[list[Any]]:
    requirements = set(result.get("requirements") or [])
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        dashboard = "Dashboard A" if dashboard_index == 0 else "Dashboard B"
        for tab in report.get("tabs") or []:
            capture = (tab.get("dom") or {}).get("slicerOptionScroll")
            if not isinstance(capture, dict):
                if requirements.intersection({"filterOptions", "allReportFeatures"}):
                    yield [
                        dashboard,
                        tab.get("tabName", ""),
                        "Not captured",
                        "Unavailable",
                        "",
                        "",
                        False,
                        "Slicer option scrolling was requested but no capture evidence was saved.",
                    ]
                continue
            for slicer in capture.get("slicers") or []:
                options = slicer.get("options") or []
                option_text = " | ".join(
                    str(option.get("text") or "")
                    for option in options
                    if isinstance(option, dict)
                )
                yield [
                    dashboard,
                    tab.get("tabName", ""),
                    slicer.get("name", ""),
                    "Merged options",
                    "",
                    option_text,
                    slicer.get("complete", False),
                    slicer.get("error") or capture.get("note", ""),
                ]
                for view in slicer.get("scrollViews") or []:
                    visible_options = view.get("options") or []
                    yield [
                        dashboard,
                        tab.get("tabName", ""),
                        slicer.get("name", ""),
                        f"{view.get('direction', '')} #{view.get('index', '')}",
                        view.get("scrollTop", ""),
                        " | ".join(
                            str(option.get("text") or "")
                            for option in visible_options
                            if isinstance(option, dict)
                        ),
                        slicer.get("complete", False),
                        "Visible slicer options at this vertical scroll position.",
                    ]


def _screenshot_coverage_summary(comparison: dict[str, Any]) -> str:
    coverage = comparison.get("screenshot_coverage") or []
    if not coverage:
        return "Not available"
    parts = []
    for dashboard_index, label in enumerate(("Dashboard A", "Dashboard B")):
        dashboard_tabs = [
            item for item in coverage
            if item.get("dashboard_index") == dashboard_index
        ]
        requested_tabs = [item for item in dashboard_tabs if item.get("requested")]
        if not requested_tabs:
            if dashboard_tabs:
                parts.append(f"{label}: not requested")
            continue
        captured = sum(item.get("captured") is True for item in requested_tabs)
        parts.append(f"{label}: {captured}/{len(requested_tabs)} tabs")
    return "; ".join(parts) if parts else "Not requested"


def _summary_rows(
    result: dict[str, Any],
    comparison: dict[str, Any],
    analysis: dict[str, Any],
) -> Iterable[list[Any]]:
    reports = (result.get("reports") or [])[:2]
    base_tabs = (reports[0].get("tabs") or []) if reports else []
    compare_tabs = (reports[1].get("tabs") or []) if len(reports) > 1 else []
    check_results = analysis["check_results"]
    run = result.get("savedRun") or {}
    requirements = result.get("requirements") or []
    run_directory = Path(run.get("directory", ""))
    scenario_metadata, _ = _scenario_metadata(result, run_directory)
    rendering_issues = sum(
        row[7] == "Fail" and str(row[5]).startswith("Rendering after ")
        for row in analysis["visual_rows"]
    )
    visual_failures = sum(
        row[7] == "Fail" and not str(row[5]).startswith("Rendering after ")
        for row in analysis["visual_rows"]
    )
    confirmed_missing_visuals = sum(
        row[7] == "Fail" and row[5] == "Visual type and presence"
        for row in analysis["visual_rows"]
    )
    filter_failures = sum(
        row[-1] == "Fail" for row in analysis["filter_rows"]
    )
    expansion_row_header_comparisons = [
        item
        for item in comparison.get("row_header_comparisons") or []
        if item.get("stage") == "Hierarchy expansion"
    ]
    hierarchy_export_comparisons = comparison.get("hierarchy_export_comparisons") or []
    exported_row_header_comparisons = [
        item.get("row_header_comparison") or {}
        for item in hierarchy_export_comparisons
    ]
    comparison_status = comparison.get("status", "Unable to Verify")
    if "Fail" in check_results or comparison_status == "Fail":
        overall_status = "Fail"
    elif "Unable to Verify" in check_results or not check_results:
        overall_status = "Unable to Verify"
    else:
        overall_status = "Pass"
    metadata = [
        ("Report", "Power BI Dashboard Validation Report"),
        ("Overall validation result", overall_status),
        ("DOM feature-count comparison result", comparison.get("status", "Unable to Verify")),
        ("Dashboard A tabs captured", len(base_tabs)),
        ("Dashboard B tabs captured", len(compare_tabs)),
        ("Total filter, visual, and export checks", len(check_results)),
        ("Pass", check_results.count("Pass")),
        ("Fail", check_results.count("Fail")),
        ("Unable to Verify", check_results.count("Unable to Verify")),
        ("Confirmed visual mismatches", visual_failures),
        ("Confirmed missing visuals", confirmed_missing_visuals),
        ("Confirmed rendering issues", rendering_issues),
        ("Filter mismatches", filter_failures),
        (
            "Hierarchy expansion row-header states compared (data validation)",
            len(expansion_row_header_comparisons),
        ),
        (
            "Hierarchy expansion row-header differences (data validation)",
            sum(
                item.get("data_comparison") == "Different"
                for item in expansion_row_header_comparisons
            ),
        ),
        (
            "Final hierarchy current-layout exports compared",
            sum(item.get("data_comparison") != "Unable to Verify" for item in hierarchy_export_comparisons),
        ),
        (
            "Final hierarchy current-layout export differences (data validation)",
            sum(item.get("data_comparison") == "Different" for item in hierarchy_export_comparisons),
        ),
        (
            "Final hierarchy current-layout exports unable to verify",
            sum(item.get("data_comparison") == "Unable to Verify" for item in hierarchy_export_comparisons),
        ),
        (
            "Final hierarchy export row-header comparisons",
            sum(
                item.get("data_comparison") != "Unable to Verify"
                for item in exported_row_header_comparisons
            ),
        ),
        (
            "Final hierarchy export row-header differences",
            sum(
                item.get("data_comparison") == "Different"
                for item in exported_row_header_comparisons
            ),
        ),
        (
            "Final hierarchy export row headers unable to verify",
            sum(
                item.get("data_comparison") == "Unable to Verify"
                for item in exported_row_header_comparisons
            ),
        ),
        (
            "Pages with complete live header scrolling",
            f"{analysis['header_scroll_pages']} of {analysis['paired_pages']}",
        ),
        ("Screenshots captured", len(comparison.get("screenshots") or [])),
        (
            "Initial tab screenshot coverage",
            _screenshot_coverage_summary(comparison),
        ),
        ("Selected requirements", ", ".join(requirements)),
        ("Scenario generator provider", scenario_metadata["provider"]),
        ("Scenario generator model", scenario_metadata["model"]),
        ("Scenario generator source", scenario_metadata["source"]),
        ("Generated scenarios", scenario_metadata["scenarioCount"]),
        (
            "Scenario expectation result",
            "Fail" if any(
                expectation.get("status") == "Fail"
                for expectation in comparison.get("scenario_expectations") or []
            ) else "Unable to Verify" if any(
                expectation.get("status") != "Pass"
                for expectation in comparison.get("scenario_expectations") or []
            ) else "Pass" if comparison.get("scenario_expectations") else "Not Requested",
        ),
        ("Run ID", run.get("runId", "")),
        ("Dashboard A URL", comparison.get("dashboard_a", "")),
        ("Dashboard B URL", comparison.get("dashboard_b", "")),
        (
            "Report identity A",
            ((base_tabs[0].get("dom") or {}).get("page") or {}).get("title", "")
            if base_tabs else "",
        ),
        (
            "Report identity B",
            ((compare_tabs[0].get("dom") or {}).get("page") or {}).get("title", "")
            if compare_tabs else "",
        ),
        ("Comparison scope", "DOM structure, captured feature counts, and separately reported final-level hierarchy exports."),
        (
            "Value comparison",
            "Hierarchy row headers are compared per captured state and separately from measures in final-level exports. Confirmed final-level row-header differences are marked Fail as export data checks, not as screenshot-based visual mismatches. Full Data with current layout exports are also compared cell-by-cell.",
        ),
        (
            "Visual comparison",
            "Automated screenshot-based styling comparison was not performed. "
            "Filtered-state rendering is assessed per visual using captured DOM "
            "content and explicit error or no-data evidence; visual data values "
            "are not compared.",
        ),
    ]
    yield from ([label, value] for label, value in metadata)


def _write_xlsx(result: dict[str, Any], comparison: dict[str, Any], path: Path) -> None:
    workbook = Workbook(write_only=True)
    workbook.properties.title = "Power BI Dashboard Validation Report"
    workbook.properties.subject = "Detailed DOM feature comparison"
    run_directory = Path((result.get("savedRun") or {}).get("directory", path.parent))
    analysis = _validation_analysis(result)
    export_observation_rows = list(
        _hierarchy_export_observation_rows(
            comparison,
            len(analysis["visual_rows"]) + 1,
        )
    )
    analysis["check_results"].extend(
        row[7] for row in export_observation_rows
    )
    visual_log_rows = []
    for row in analysis["visual_rows"]:
        visual_check = row[5]
        if visual_check == "Visual type and presence":
            visual_check = row[3]
        elif re.fullmatch(
            r"Rendering after Filter \d+(?: \(cumulative\)| only)?",
            str(visual_check or ""),
            flags=re.IGNORECASE,
        ):
            base_type = str(row[3] or "").strip()
            compare_type = str(row[2] or "").strip()
            placeholders = {"", "unidentified", "not available", "undefined"}
            visual_check = (
                base_type
                if base_type.casefold() not in placeholders
                else compare_type
                if compare_type.casefold() not in placeholders
                else row[4] or "Unidentified visual"
            )
        visual_log_rows.append(row[:5] + [visual_check] + row[6:])
    visual_log_rows = _insert_hierarchy_export_observations(
        visual_log_rows,
        export_observation_rows,
    )

    _write_sheet(
        workbook,
        "Visual Differences Summary",
        ["Metric", "Value"],
        _summary_rows(result, comparison, analysis),
        wrap_text=True,
        column_widths=[42, 90],
    )
    _write_sheet(
        workbook,
        "Dashboard - Page Validation",
        [
            "ID",
            "Page / Area",
            "Compare Dashboard",
            "Base Dashboard",
            "Visual / Check",
            "Observation",
            "Result",
            "Compare Screenshot",
            "Base Screenshot",
        ],
        analysis["page_rows"],
        result_column=6,
        wrap_text=True,
        column_widths=[10, 20, 32, 32, 36, 76, 20, 24, 24],
    )
    _write_sheet(
        workbook,
        "Filter Validation Log",
        [
            "ID",
            "Page / Area",
            "Workflow Scenario",
            "Compare Dashboard",
            "Base Dashboard",
            "Filter Name",
            "Observation",
            "Result",
        ],
        analysis["filter_rows"],
        result_column=7,
        wrap_text=True,
        column_widths=[10, 24, 24, 28, 28, 28, 76, 16],
    )
    _write_sheet(
        workbook,
        "Visual & Functional Validation",
        [
            "ID",
            "Page / Area",
            "Compare Dashboard",
            "Base Dashboard",
            "Visual Name",
            "Visual / Check",
            "Observation",
            "Result",
        ],
        visual_log_rows,
        result_column=7,
        wrap_text=True,
        column_widths=[10, 20, 56, 56, 28, 30, 76, 16, 24, 48, 48],
    )
    _write_sheet(
        workbook,
        "Tab Validation",
        [
            "Tab #",
            "Dashboard A Page",
            "Dashboard B Page",
            "Feature",
            "Dashboard A Count",
            "Dashboard B Count",
            "Count Detail",
            "Result",
        ],
        _comparison_rows(comparison),
        result_column=7,
    )
    _write_sheet(
        workbook,
        "Capture Details",
        [
            "Dashboard",
            "Report URL",
            "Report Status",
            "Tab #",
            "Page",
            "Page Capture Status",
            "Report/Page Title",
            "Captured Page URL",
            "Viewport",
            "Scenario Snapshots",
            *FEATURE_KEYS,
            "Capture Error",
        ],
        _capture_rows(result),
    )
    _write_sheet(
        workbook,
        "Hierarchy Row Header Comparison",
        [
            "Page",
            "Capture State",
            "Stage",
            "Level",
            "Visual Name",
            "Hierarchy Scope",
            "Base Capture Status",
            "Compare Capture Status",
            "Base Row Header Count",
            "Compare Row Header Count",
            "Base Row Headers",
            "Compare Row Headers",
            "Data Comparison",
            "Base Screenshot",
            "Compare Screenshot",
        ],
        _row_header_comparison_sheet_rows(comparison),
        wrap_text=True,
        column_widths=[24, 38, 20, 14, 30, 34, 20, 22, 18, 20, 60, 60, 20, 40, 40],
    )
    _write_sheet(
        workbook,
        "Hierarchy Export Comparison",
        [
            "Page",
            "Capture State",
            "Base Final Level",
            "Compare Final Level",
            "Visual Name",
            "Requested Format",
            "Base Export Status",
            "Compare Export Status",
            "Base Export File",
            "Compare Export File",
            "Base Sheet Count",
            "Compare Sheet Count",
            "Base Rows",
            "Compare Rows",
            "Base Columns",
            "Compare Columns",
            "Different Cells",
            "Data Comparison",
            "Difference Locations",
            "Detail",
        ],
        _hierarchy_export_comparison_sheet_rows(comparison),
        wrap_text=True,
        column_widths=[24, 38, 16, 19, 30, 30, 20, 22, 50, 50, 16, 18, 14, 16, 16, 18, 18, 20, 50, 80],
    )
    _write_sheet(
        workbook,
        "Hierarchy Export Row Headers",
        [
            "Page",
            "Capture State",
            "Base Final Level",
            "Compare Final Level",
            "Visual Name",
            "Base Export Status",
            "Compare Export Status",
            "Base Hierarchy Fields",
            "Compare Hierarchy Fields",
            "Base Row-Header Paths",
            "Compare Row-Header Paths",
            "Different Row Positions",
            "Base-Only Path Occurrences",
            "Compare-Only Path Occurrences",
            "Row Order Match",
            "Row-Header Comparison",
            "Base Path Samples",
            "Compare Path Samples",
            "Difference Examples",
            "Detail",
        ],
        _hierarchy_export_row_header_sheet_rows(comparison),
        wrap_text=True,
        column_widths=[
            24, 38, 16, 19, 30, 20, 22, 55, 55, 18, 20, 22, 24, 26, 18, 22,
            60, 60, 80, 100,
        ],
    )

    for feature, sheet_name in FEATURE_SHEETS:
        if feature in {"drillDown", "drillThrough", "drillExpand"}:
            headers = ["Dashboard", "Page", "Capture State", "Record #", "Value"]
        else:
            headers = ["Dashboard", "Page", "Capture State", "Record #", *DOM_FIELDS]
        _write_sheet(workbook, sheet_name, headers, _feature_rows(result, feature))

    _write_sheet(
        workbook,
        "All DOM Elements",
        ["Dashboard", "Page", "Record #", *DOM_FIELDS],
        _all_dom_rows(result),
    )
    _write_sheet(
        workbook,
        "DOM Controls",
        ["Dashboard", "Page", "Control Type", "Record #", *DOM_FIELDS],
        _control_rows(result),
    )
    _write_sheet(
        workbook,
        "Scenario Steps",
        ["Dashboard", "Page", "Step #", "Action", "Target", "Target ID", "Outcome", "Detail"],
        _scenario_step_rows(result),
    )
    _write_sheet(
        workbook,
        "Scenario Evidence",
        [
            "Scenario ID",
            "Scenario Name",
            "Dashboard",
            "Page",
            "Visual / Filter",
            "Action",
            "Selected Filter Values",
            "Screenshot Path",
            "Execution Status",
            "Detail",
        ],
        _scenario_evidence_rows(result),
        wrap_text=True,
    )
    _write_sheet(
        workbook,
        "State Snapshots",
        [
            "Dashboard",
            "Page",
            "Step #",
            "State",
            "Action",
            "Captured At",
            *FEATURE_KEYS,
            "All Visible Elements",
            "Screenshot Path",
            "Screenshot Error",
        ],
        _snapshot_rows(result),
    )
    _write_sheet(
        workbook,
        "Scenario Generation",
        ["Section", "Field / Page", "Value / Scenario ID", "Step Count", "Actions"],
        _scenario_generation_rows(result, run_directory),
    )
    _write_sheet(
        workbook,
        "Scenario Expectations",
        ["Page", "Assertion", "Result", "Evidence / Limitation"],
        _scenario_expectation_rows(comparison),
        result_column=3,
        wrap_text=True,
    )
    _write_sheet(
        workbook,
        "Scenario YAML Steps",
        ["Scenario ID", "Page", "Visual", "Step #", "Action", "Target", "Target ID", "Value", "AI Hint"],
        _scenario_yaml_rows(run_directory),
    )
    _write_sheet(
        workbook,
        "Header Scroll Evidence",
        [
            "Dashboard",
            "Page",
            "Capture View",
            "Scroll Position",
            "Complete",
            "Captured Headers",
            "Observation",
        ],
        _scroll_evidence_rows(result),
    )
    _write_sheet(
        workbook,
        "Slicer Options",
        [
            "Dashboard",
            "Page",
            "Slicer",
            "Capture View",
            "Scroll Top",
            "Captured Options",
            "Complete",
            "Observation",
        ],
        _slicer_option_rows(result),
        wrap_text=True,
    )
    _write_sheet(
        workbook,
        "Screenshot Evidence",
        ["Dashboard", "Page / Tab", "State", "Screenshot Path", "Note"],
        _screenshot_rows(result),
    )
    _write_sheet(
        workbook,
        "Limitations",
        ["Limitation"],
        ([limitation] for limitation in comparison.get("limitations", [])),
    )
    workbook.save(path)
    logger.info("Excel validation report written: %s", path)


def write_report_artifacts(result: dict[str, Any]) -> dict[str, Any]:
    saved_run = result.get("savedRun") or {}
    directory = saved_run.get("directory")
    if not directory:
        logger.error("Cannot write report artifacts: saved run directory is missing")
        raise ValueError("The extraction result does not contain a saved run directory.")
    run_directory = Path(directory)
    logger.info("Writing report artifacts for run: %s", run_directory)
    comparison = compare_reports(result)
    result["comparison"] = comparison
    export_archive = _write_hierarchy_exports_archive(result, run_directory)
    comparison_path = run_directory / "comparison.json"
    report_path = run_directory / REPORT_FILENAME
    docx_path = run_directory / DOCX_REPORT_FILENAME
    comparison_path.write_text(json.dumps(comparison, indent=2), encoding="utf-8")
    _write_xlsx(result, comparison, report_path)
    generate_docx_report(result, report_path, docx_path)
    files = list(saved_run.get("files", []))
    for filename in ("comparison.json", REPORT_FILENAME, DOCX_REPORT_FILENAME):
        if filename not in files:
            files.append(filename)
    if export_archive and HIERARCHY_EXPORTS_ARCHIVE_FILENAME not in files:
        files.append(HIERARCHY_EXPORTS_ARCHIVE_FILENAME)
    saved_run["files"] = files
    result["savedRun"] = saved_run
    logger.info("Report artifacts complete: status=%s files=%s", comparison.get("status"), len(files))
    return result


def _write_hierarchy_exports_archive(
    result: dict[str, Any],
    run_directory: Path,
) -> Path | None:
    exports = []
    seen_paths = set()
    for report in (result.get("reports") or [])[:2]:
        for tab in report.get("tabs") or []:
            snapshot = _final_hierarchy_export_snapshot(tab)
            export = (snapshot or {}).get("dataExport") or {}
            relative_path = export.get("relativePath")
            file_path = _resolve_run_artifact_path(run_directory, relative_path)
            if file_path is None or file_path in seen_paths:
                continue
            seen_paths.add(file_path)
            exports.append((
                file_path,
                str(relative_path).replace("\\", "/"),
            ))
    if not exports:
        return None
    archive_path = run_directory / HIERARCHY_EXPORTS_ARCHIVE_FILENAME
    with ZipFile(archive_path, "w", compression=ZIP_DEFLATED) as archive:
        for file_path, archive_name in exports:
            archive.write(file_path, arcname=archive_name)
    logger.info("Hierarchy exports archive written: %s files=%s", archive_path, len(exports))
    return archive_path
