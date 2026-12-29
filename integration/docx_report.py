"""DOCX report generation using the bundled dashboard comparison template."""

from __future__ import annotations

from copy import deepcopy
from datetime import date
from pathlib import Path
import logging
import re
from typing import Any

from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT
from docx.shared import Inches, RGBColor
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.text.paragraph import Paragraph
from openpyxl import load_workbook


logger = logging.getLogger(__name__)
DOCX_REPORT_FILENAME = "dashboard_comparison_report.docx"
VISUAL_PASS_EXPECTED_RESULT = (
    "The visual should render and function correctly with consistent titles, "
    "labels, and formatting across both dashboards."
)
DOCX_TEMPLATE_PATH = (
    Path(__file__).resolve().parent
    / "templates"
    / "dashboard_comparison_template.docx"
)


def _sheet_rows(workbook_path: Path, sheet_name: str) -> list[tuple[Any, ...]]:
    workbook = load_workbook(workbook_path, read_only=True, data_only=True)
    try:
        if sheet_name not in workbook.sheetnames:
            logger.error("Excel report %s is missing worksheet %r", workbook_path, sheet_name)
            raise ValueError(f"The Excel report is missing the {sheet_name!r} worksheet.")
        return list(workbook[sheet_name].iter_rows(min_row=2, values_only=True))
    finally:
        workbook.close()


def _display_value(value: Any) -> str:
    text = str(value or "").strip()
    return "ALL" if text.casefold() == "all" else text or "Not Available"


def _scenario_number(scenario: str) -> int:
    match = re.match(r"filter\s+(\d+)", scenario.strip(), re.IGNORECASE)
    return int(match.group(1)) if match else 0


def _filter_state_data(
    rows: list[tuple[Any, ...]],
) -> tuple[
    dict[str, dict[str, dict[str, str]]],
    dict[str, dict[str, dict[str, dict[str, str]]]],
]:
    initial: dict[str, dict[str, dict[str, str]]] = {}
    changes: dict[str, dict[str, dict[str, dict[str, str]]]] = {}
    for row in rows:
        if len(row) < 8:
            continue
        _, page_value, scenario_value, compare_value, base_value, name_value = row[:6]
        page = str(page_value or "Not Available")
        scenario = str(scenario_value or "Initial").strip()
        name = str(name_value or "Filter selections").strip()
        if scenario.casefold() == "initial":
            page_states = initial.setdefault(page, {"Base": {}, "Compare": {}})
            page_states["Base"][name] = _display_value(base_value)
            page_states["Compare"][name] = _display_value(compare_value)
        else:
            page_changes = changes.setdefault(page, {})
            scenario_states = page_changes.setdefault(
                scenario, {"Base": {}, "Compare": {}}
            )
            scenario_states["Base"][name] = _display_value(base_value)
            scenario_states["Compare"][name] = _display_value(compare_value)
    return initial, changes


def _state_for(
    page: str,
    scenario: str,
    dashboard: str,
    initial: dict[str, dict[str, dict[str, str]]],
    changes: dict[str, dict[str, dict[str, dict[str, str]]]],
) -> dict[str, str]:
    state = dict(initial.get(page, {}).get(dashboard, {}))
    target_number = _scenario_number(scenario)
    ordered_changes = sorted(
        changes.get(page, {}).items(),
        key=lambda item: (_scenario_number(item[0]), item[0].casefold()),
    )
    for change_name, values in ordered_changes:
        change_number = _scenario_number(change_name)
        if change_number and (target_number == 0 or change_number > target_number):
            continue
        state.update(values[dashboard])
    return state


def _state_text(state: dict[str, str]) -> str:
    if not state:
        return "No filter selections captured."
    return "\n".join(f"{name}={value};" for name, value in state.items())


def _docx_display_text(value: Any) -> str:
    text = str(value or "")
    text = re.sub(
        r"\bBase Dashboard\b",
        "Source Dashboard (Snowflake)",
        text,
        flags=re.IGNORECASE,
    )
    return re.sub(
        r"\bCompare Dashboard\b",
        "Target Dashboard (GCP)",
        text,
        flags=re.IGNORECASE,
    )


def _format_filter_action(
    page: str,
    scenario: str,
    initial: dict[str, dict[str, dict[str, str]]],
    changes: dict[str, dict[str, dict[str, dict[str, str]]]],
) -> str:
    base_state = _state_for(page, scenario, "Base", initial, changes)
    base = _state_text({
        name: value
        for name, value in base_state.items()
        if value.strip().casefold() != "not available"
    })
    return base


def _set_cell_text(cell: Any, value: Any) -> None:
    text = _docx_display_text(value)
    paragraphs = cell.paragraphs
    if not paragraphs:
        cell.add_paragraph(text)
        return
    paragraph = paragraphs[0]
    if paragraph.runs:
        paragraph.runs[0].text = text
        for run in paragraph.runs[1:]:
            run.text = ""
    else:
        paragraph.add_run(text)
    for extra in paragraphs[1:]:
        extra._element.getparent().remove(extra._element)


def _set_paragraph_text(paragraph: Any, value: str) -> None:
    if paragraph.runs:
        paragraph.runs[0].text = value
        for run in paragraph.runs[1:]:
            run.text = ""
    else:
        paragraph.add_run(value)


def _snowflake_report_name(report_metadata: dict[str, Any]) -> str:
    explicit_name = report_metadata.get("snowflake_report_name")
    if isinstance(explicit_name, str) and explicit_name.strip():
        return explicit_name.strip()
    combined_name = report_metadata.get("dashboard_report_name")
    if not isinstance(combined_name, str):
        return ""
    source_name, separator, _ = combined_name.partition(" / ")
    return (source_name if separator else combined_name).strip()


def _shade_result(cell: Any, result: str) -> None:
    colors = {
        "Pass": ("E2F0D9", "006100"),
        "Fail": ("FCE4D6", "9C0006"),
        "Unable to Verify": ("FFF2CC", "9C6500"),
    }
    fill, color = colors.get(result, colors["Unable to Verify"])
    properties = cell._tc.get_or_add_tcPr()
    shading = properties.find(qn("w:shd"))
    if shading is None:
        shading = OxmlElement("w:shd")
        properties.append(shading)
    shading.set(qn("w:fill"), fill)
    for paragraph in cell.paragraphs:
        for run in paragraph.runs:
            run.font.color.rgb = RGBColor.from_string(color)
            run.font.bold = True


def _populate_table(table: Any, rows: list[list[Any]]) -> None:
    if len(table.rows) < 2:
        raise ValueError("The bundled DOCX template is missing its table style row.")
    style_row = deepcopy(table.rows[1]._tr)
    for existing in list(table.rows)[1:]:
        table._tbl.remove(existing._tr)
    for values in rows:
        table._tbl.append(deepcopy(style_row))
        row = table.rows[-1]
        for index, value in enumerate(values):
            _set_cell_text(row.cells[index], value)
            row.cells[index].vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.TOP
        if values and str(values[-1]) in {"Pass", "Fail", "Unable to Verify"}:
            _shade_result(row.cells[len(values) - 1], str(values[-1]))


def _deduplicate_report_rows(rows: list[list[Any]]) -> list[list[Any]]:
    unique_rows = []
    seen = set()
    for row in rows:
        key = tuple("" if value is None else str(value) for value in row[1:])
        if key in seen:
            continue
        seen.add(key)
        unique_rows.append(row)
    return unique_rows


def _filter_table_rows(
    rows: list[tuple[Any, ...]],
    initial: dict[str, dict[str, dict[str, str]]],
    changes: dict[str, dict[str, dict[str, dict[str, str]]]],
) -> list[list[Any]]:
    grouped: dict[tuple[str, str], dict[str, Any]] = {}
    for row in rows:
        if len(row) < 8:
            continue
        _, page_value, scenario_value = row[:3]
        page = str(page_value or "Not Available")
        scenario = str(scenario_value or "Initial")
        key = (page.casefold(), scenario.casefold())
        group = grouped.setdefault(key, {
            "page": page,
            "scenario": scenario,
            "rows": [],
        })
        group["rows"].append(row)

    output = []
    for group in grouped.values():
        page = group["page"]
        scenario = group["scenario"]
        scenario_rows = group["rows"]
        statuses = {
            str(row[7] or "").strip().casefold()
            for row in scenario_rows
        }
        if "fail" in statuses:
            result = "Fail"
        elif "unable to verify" in statuses:
            result = "Unable to Verify"
        elif statuses == {"pass"}:
            result = "Pass"
        else:
            result = "Unable to Verify"

        if result == "Pass":
            pass_observations = list(dict.fromkeys(
                str(row[6] or "").strip()
                for row in scenario_rows
                if str(row[7] or "").strip().casefold() == "pass"
                and str(row[6] or "").strip()
            ))
            observation = (
                pass_observations[0]
                if len(pass_observations) == 1
                else (
                    "All captured filter selections match on both dashboards. "
                    "Visual rendering is assessed separately in the Visual & "
                    "Functional Validation Log."
                )
            )
        else:
            relevant_rows = [
                row for row in scenario_rows
                if str(row[7] or "").strip().casefold() == result.casefold()
            ]
            observations = []
            seen_observations = set()
            for row in relevant_rows:
                observation = str(row[6] or "").strip()
                if not observation:
                    continue
                observation = re.sub(
                    r"\bapplied\s+.+?\s+on both dashboards\b",
                    "applied the captured filter state on both dashboards",
                    observation,
                    count=1,
                    flags=re.IGNORECASE | re.DOTALL,
                )
                if observation not in seen_observations:
                    seen_observations.add(observation)
                    observations.append(observation)
            observation = " ".join(observations) or (
                f"{scenario} filter state could not be verified."
            )

        output.append([
            "",
            page,
            _format_filter_action(page, scenario, initial, changes),
            observation,
            result,
        ])
    for index, row in enumerate(output, start=1):
        row[0] = f"{index:02d}"
    return output


def _visual_capture_action(visual_name: str) -> str:
    match = re.search(
        r"\((Drill-down level|Hierarchy expansion level)\s+(\d+)\)$",
        visual_name.strip(),
        flags=re.IGNORECASE,
    )
    if not match:
        return ""
    level = match.group(2)
    if match.group(1).casefold().startswith("drill-down"):
        return f"Drill-down - Level {level}"
    return f"Hierarchy Expansion - Level {level}"


def _visual_pass_expected_result(
    visual_name: str,
    check: str,
    *,
    is_filter_state: bool,
) -> str:
    if is_filter_state:
        visual_name = visual_name.strip() or "The visual"
        visual_type = check.strip()
        if visual_type.casefold() in {
            "",
            "unidentified",
            "not available",
            "undefined",
        } or visual_type.casefold() == visual_name.casefold():
            visual_label = visual_name
        else:
            visual_label = f"{visual_name} ({visual_type})"
        return (
            f"{visual_label} should render on both dashboards with the same "
            "visible rendering state and without a blank, error, or unresolved "
            "loading condition; underlying data values are not compared."
        )

    level_match = re.search(
        r"\((Drill-down level|Hierarchy expansion level)\s+(\d+)\)$",
        visual_name,
        flags=re.IGNORECASE,
    )
    if level_match:
        level_name, level = level_match.groups()
        return (
            f"All captured table column headers at {level_name.casefold()} {level} "
            "should match in spelling and display order across both dashboards."
        )

    if "column headers" in visual_name.casefold():
        return (
            "All captured table column headers should match in spelling and "
            "display order across both dashboards."
        )
    if check.strip().casefold() == "visual type and presence":
        return (
            "The corresponding visual should be present on both dashboards "
            "with the same detected visual type."
        )
    return VISUAL_PASS_EXPECTED_RESULT


def _filter_rendering_reason(observation: str, scenario: str) -> str:
    scenario_prefix = re.escape(scenario)
    prefixes = (
        rf"^\s*{scenario_prefix}\s+filter state(?:\s*\(.*?\))?\s*:\s*",
        rf"^\s*{scenario_prefix}\s+applied the captured filter state on both dashboards;\s*",
    )
    for prefix in prefixes:
        cleaned, count = re.subn(
            prefix,
            "",
            observation,
            count=1,
            flags=re.IGNORECASE | re.DOTALL,
        )
        if count:
            return cleaned.strip()
    return observation.strip()


def _visual_table_rows(
    rows: list[tuple[Any, ...]],
    *,
    initial: dict[str, dict[str, dict[str, str]]] | None = None,
    changes: dict[str, dict[str, dict[str, dict[str, str]]]] | None = None,
) -> list[list[Any]]:
    output = []
    for row in rows:
        if len(row) < 8:
            continue
        (
            identifier,
            page_value,
            compare_type,
            base_type,
            visual_name,
            check,
            observation,
            result,
        ) = row[:8]
        page = str(page_value or "Not Available")
        visual_check = str(check or "Visual check")
        filter_state_match = re.fullmatch(
            r"Rendering after (Filter \d+(?: \(cumulative\)| only)?)",
            visual_check,
            flags=re.IGNORECASE,
        )
        if not filter_state_match:
            filter_state_match = re.match(
                r"^\s*(Filter \d+(?: \(cumulative\)| only)?)\s+"
                r"(?:filter state\b|applied the captured filter state\b)",
                str(observation or ""),
                flags=re.IGNORECASE,
            )
        hierarchy_export_pattern = (
            r"Hierarchy row-header export comparison \((.+)\)"
        )
        hierarchy_export_match = re.fullmatch(
            hierarchy_export_pattern,
            str(visual_name or ""),
            flags=re.IGNORECASE,
        ) or re.fullmatch(
            hierarchy_export_pattern,
            visual_check,
            flags=re.IGNORECASE,
        )
        if filter_state_match:
            scenario = filter_state_match.group(1)
            visual_check = next(
                (
                    str(value or "").strip()
                    for value in (base_type, compare_type, visual_check)
                    if str(value or "").strip().casefold()
                    not in {
                        "",
                        "unidentified",
                        "not available",
                        "undefined",
                    }
                    and not re.fullmatch(
                        r"Rendering after Filter \d+(?: \(cumulative\)| only)?",
                        str(value or "").strip(),
                        flags=re.IGNORECASE,
                    )
                ),
                "Unidentified",
            )
            filter_values = (
                _format_filter_action(page, scenario, initial, changes)
                if initial is not None and changes is not None
                else ""
            )
            action = filter_values or "Captured filter values unavailable."
        elif hierarchy_export_match:
            visual_check = "Table"
            action = (
                "Data with current layout export "
                f"({hierarchy_export_match.group(1)})"
            )
        else:
            capture_action = _visual_capture_action(str(visual_name or ""))
            if capture_action:
                filter_values = (
                    _format_filter_action(page, "Initial", initial, changes)
                    if initial is not None and changes is not None
                    else ""
                )
                action = f"{capture_action}\n{filter_values}" if filter_values else capture_action
            else:
                action = (
                    _format_filter_action(page, "Initial", initial, changes)
                    if initial is not None and changes is not None
                    else "Initial state"
                )
        row_result = str(result or "Unable to Verify").strip()
        row_result_key = row_result.casefold()
        row_observation = str(observation or "").strip()
        if filter_state_match and row_result_key != "pass":
            row_observation = _filter_rendering_reason(
                row_observation,
                filter_state_match.group(1),
            )
        has_export_evidence = (
            "hierarchy export row-header data evidence:" in row_observation.casefold()
        )
        if row_result_key == "pass" and not hierarchy_export_match:
            pass_expected_result = _visual_pass_expected_result(
                str(visual_name or ""),
                visual_check,
                is_filter_state=bool(filter_state_match),
            )
            row_observation = (
                f"{pass_expected_result}\n\nObserved: {row_observation}"
                if has_export_evidence
                else pass_expected_result
            )
        elif row_result_key == "fail" and not row_observation:
            row_observation = (
                "The check failed, but the captured evidence did not include "
                "a specific reason."
            )
        elif row_result_key == "unable to verify" and not row_observation:
            row_observation = (
                "The check could not be verified because the captured evidence "
                "does not state why."
            )
        if hierarchy_export_match:
            export_expected_result = (
                "Exported hierarchy row-header paths should match in content "
                "and row order across both dashboards."
            )
            if row_result_key == "pass":
                row_observation = export_expected_result
            else:
                row_observation = (
                    f"Expected: {export_expected_result}\nObserved: {row_observation}"
                    if row_observation
                    else f"Expected: {export_expected_result}"
                )

        output.append([
            identifier or "",
            page,
            visual_check,
            action,
            row_observation,
            row_result,
        ])
    output = _deduplicate_report_rows(output)
    for index, row in enumerate(output, start=1):
        row[0] = f"{index:02d}"
    return output


def _validation_status(
    filter_rows: list[tuple[Any, ...]],
    visual_rows: list[tuple[Any, ...]],
    comparison_status: Any = None,
) -> str:
    def all_rows_pass(rows: list[tuple[Any, ...]]) -> bool:
        populated_rows = [
            row for row in rows
            if any(value is not None and str(value).strip() for value in row)
        ]
        return bool(populated_rows) and all(
            len(row) >= 8 and str(row[7] or "").strip().casefold() == "pass"
            for row in populated_rows
        )

    row_statuses = {
        str(row[7] or "").strip().casefold()
        for rows in (filter_rows, visual_rows)
        for row in rows
        if len(row) >= 8
        and any(value is not None and str(value).strip() for value in row)
    }
    run_status = str(comparison_status or "").strip().casefold()
    if "fail" in row_statuses or run_status == "fail":
        return "Fail"
    if "unable to verify" in row_statuses:
        return "Unable to Verify"
    return (
        "Pass"
        if all_rows_pass(filter_rows) and all_rows_pass(visual_rows)
        else "Unable to Verify"
    )


def _set_status_dropdown(cell: Any, status: str) -> None:
    if status not in {"Pass", "Fail", "Unable to Verify"}:
        raise ValueError("DOCX result status must be Pass, Fail, or Unable to Verify.")
    controls = cell._tc.xpath(".//w:sdt")
    if not controls:
        _set_cell_text(cell, status)
        return

    properties = controls[0].find(qn("w:sdtPr"))
    dropdown = properties.find(qn("w:dropDownList")) if properties is not None else None
    if dropdown is None:
        _set_cell_text(cell, status)
        return
    allowed_values = {
        item.get(qn("w:value"))
        for item in dropdown.findall(qn("w:listItem"))
    }
    if "Unable to Verify" not in allowed_values:
        list_item = OxmlElement("w:listItem")
        list_item.set(qn("w:value"), "Unable to Verify")
        list_item.set(qn("w:displayText"), "Unable to Verify")
        dropdown.append(list_item)
        allowed_values.add("Unable to Verify")
    if status not in allowed_values:
        raise ValueError(f"The DOCX status dropdown does not contain {status!r}.")
    dropdown.set(qn("w:lastValue"), status)

    content = controls[0].find(qn("w:sdtContent"))
    if content is None:
        raise ValueError("The DOCX status dropdown has no content.")
    text_nodes = list(content.iter(qn("w:t")))
    if text_nodes:
        text_nodes[0].text = status
        for text_node in text_nodes[1:]:
            text_node.text = ""
    else:
        run = OxmlElement("w:r")
        text = OxmlElement("w:t")
        text.text = status
        run.append(text)
        content.append(run)

    fill, color = {
        "Pass": ("E2F0D9", "006100"),
        "Fail": ("FCE4D6", "9C0006"),
        "Unable to Verify": ("FFF2CC", "9C6500"),
    }[status]
    properties = cell._tc.get_or_add_tcPr()
    shading = properties.find(qn("w:shd"))
    if shading is None:
        shading = OxmlElement("w:shd")
        properties.append(shading)
    shading.set(qn("w:fill"), fill)
    for run in content.iter(qn("w:r")):
        run_properties = run.find(qn("w:rPr"))
        if run_properties is None:
            run_properties = OxmlElement("w:rPr")
            run.insert(0, run_properties)
        font_color = run_properties.find(qn("w:color"))
        if font_color is None:
            font_color = OxmlElement("w:color")
            run_properties.append(font_color)
        font_color.set(qn("w:val"), color)


def _screenshot_items(
    result: dict[str, Any],
) -> dict[str, dict[int, dict[int, list[tuple[str, str]]]]]:
    pages: dict[str, dict[int, dict[int, list[tuple[str, str]]]]] = {}
    for dashboard_index, report in enumerate((result.get("reports") or [])[:2]):
        for tab in report.get("tabs") or []:
            tab_index = int(tab.get("tabIndex", 0))
            page_name = str(tab.get("tabName") or f"Tab {tab_index + 1}")
            page = pages.setdefault(page_name, {})
            dashboard_items = page.setdefault(dashboard_index, {}).setdefault(tab_index, [])
            execution = tab.get("scenarioExecution") or {}
            for snapshot in execution.get("stateSnapshots") or []:
                screenshot = snapshot.get("screenshot") or {}
                path = screenshot.get("path")
                if path:
                    state = str(snapshot.get("state") or "Dashboard state")
                    dashboard_items.append((state, str(path)))
            for evidence in execution.get("workflowEvidence") or []:
                path = evidence.get("screenshotPath")
                if path:
                    label = str(
                        evidence.get("scenarioName")
                        or evidence.get("action")
                        or "Workflow scenario"
                    )
                    dashboard_items.append((label, str(path)))
    for page in pages.values():
        for dashboard_items in page.values():
            for tab_items in dashboard_items.values():
                seen: set[str] = set()
                unique_items = []
                for item in tab_items:
                    if item[1] in seen:
                        continue
                    seen.add(item[1])
                    unique_items.append(item)
                tab_items[:] = unique_items
    return pages


def _screenshot_state_key(state: str) -> str:
    normalized = re.sub(r"^workflow[-_]", "", state.strip().casefold())
    normalized = re.sub(r"[^a-z0-9]+", "_", normalized).strip("_")
    if normalized in {"initial", "initial_state"}:
        return "initial"
    if normalized in {"final", "final_state", "final_interaction_state"}:
        return "final_interaction_state"
    normalized = re.sub(
        r"^hierarchy_expansion_(?:final_level|level)_",
        "hierarchy_expansion_",
        normalized,
    )
    match = re.fullmatch(r"hierarchy_expansion_(\d+)", normalized)
    if match:
        return f"hierarchy_expansion_{match.group(1)}"
    match = re.fullmatch(r"drill_down_(?:level_)?(\d+)", normalized)
    if match:
        return f"drill_down_{match.group(1)}"
    return normalized


def _screenshot_state_title(state: str) -> str:
    key = _screenshot_state_key(state)
    if key == "initial":
        return "Initial State"
    if key == "final_interaction_state":
        return "Final Interaction State"
    match = re.fullmatch(r"hierarchy_expansion_(\d+)", key)
    if match:
        return f"Hierarchy Expansion — Level {match.group(1)}"
    match = re.fullmatch(r"drill_down_(\d+)", key)
    if match:
        return f"Drill-down — Level {match.group(1)}"
    return " ".join(word.capitalize() for word in key.split("_")) or "Dashboard State"


def _ordinal_level(level: int) -> str:
    words = {
        1: "first",
        2: "second",
        3: "third",
        4: "fourth",
        5: "fifth",
        6: "sixth",
        7: "seventh",
        8: "eighth",
        9: "ninth",
        10: "tenth",
        11: "eleventh",
        12: "twelfth",
    }
    if level in words:
        return words[level]
    suffix = "th"
    if not 10 <= level % 100 <= 13:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(level % 10, "th")
    return f"{level}{suffix}"


def _screenshot_state_description(state: str, dashboard_name: str) -> str:
    key = _screenshot_state_key(state)
    if key == "initial":
        return (
            f"The {dashboard_name} was captured in its original state before "
            "applying any filters or interactions."
        )
    if key == "final_interaction_state":
        return "Report view after the selected interaction steps completed."
    if key.startswith("hierarchy_expansion_"):
        return "Stable hierarchy expansion level with its captured headers."
    match = re.fullmatch(r"drill_down_(\d+)", key)
    if match:
        level = _ordinal_level(int(match.group(1)))
        return (
            f"The {dashboard_name} was successfully captured at the {level} "
            "level of the hierarchy."
        )
    if key.startswith("filter_"):
        return "Report view after the corresponding filter selection."
    return "Report view captured after dashboard visuals stabilized."


def _resolve_screenshot(run_directory: Path, screenshot_path: str) -> Path:
    normalized = screenshot_path.replace("\\", "/")
    path = Path(normalized)
    return path if path.is_absolute() else run_directory / path


def _insert_paragraph_after(
    anchor: Paragraph,
    text: str,
    *,
    bold: bool = False,
    canonicalize: bool = True,
) -> Paragraph:
    element = OxmlElement("w:p")
    anchor._p.addnext(element)
    paragraph = Paragraph(element, anchor._parent)
    run = paragraph.add_run(_docx_display_text(text) if canonicalize else str(text or ""))
    run.bold = bold
    return paragraph


def _add_screenshot_section(
    document: Any,
    heading: Paragraph,
    pages: dict[str, dict[int, dict[int, list[tuple[str, str]]]]],
    run_directory: Path,
    *,
    all_states: bool,
) -> None:
    anchor = heading
    if not pages:
        anchor = _insert_paragraph_after(anchor, "No screenshots were captured for this run.")
        return

    for page_name, dashboards in pages.items():
        anchor = _insert_paragraph_after(anchor, f"Page: {page_name}", bold=True)
        tab_indices = sorted({
            tab_index
            for dashboard_tabs in dashboards.values()
            for tab_index in dashboard_tabs
        })
        for tab_index in tab_indices:
            selected_by_dashboard = {}
            for dashboard_index in (0, 1):
                items = dashboards.get(dashboard_index, {}).get(tab_index, [])
                if not all_states and items:
                    initial = next(
                        (item for item in items if _screenshot_state_key(item[0]) == "initial"),
                        items[0],
                    )
                    items = [initial]
                selected_by_dashboard[dashboard_index] = items

            items_by_state = {0: {}, 1: {}}
            state_order = []
            for dashboard_index in (0, 1):
                for item in selected_by_dashboard[dashboard_index]:
                    state_key = _screenshot_state_key(item[0])
                    if state_key not in items_by_state[dashboard_index]:
                        items_by_state[dashboard_index][state_key] = []
                    items_by_state[dashboard_index][state_key].append(item)
                    if state_key not in state_order:
                        state_order.append(state_key)

            ordered_items = []
            for state_key in state_order:
                occurrence_count = max(
                    len(items_by_state[dashboard_index].get(state_key, []))
                    for dashboard_index in (0, 1)
                )
                for occurrence in range(occurrence_count):
                    for dashboard_index in (0, 1):
                        matching_items = items_by_state[dashboard_index].get(state_key, [])
                        if occurrence < len(matching_items):
                            ordered_items.append(
                                (dashboard_index, matching_items[occurrence])
                            )

            for dashboard_index, (state, screenshot_path) in ordered_items:
                dashboard_name = (
                    "Source Dashboard (Snowflake)"
                    if dashboard_index == 0
                    else "Target Dashboard (GCP)"
                )
                caption = f"{dashboard_name} — {_screenshot_state_title(state)}"
                anchor = _insert_paragraph_after(anchor, caption, bold=True)
                image_path = _resolve_screenshot(run_directory, screenshot_path)
                if not image_path.is_file():
                    anchor = _insert_paragraph_after(
                        anchor,
                        "Screenshot image is unavailable for this evidence state.",
                    )
                    continue
                image_paragraph = _insert_paragraph_after(anchor, "")
                image_paragraph.add_run().add_picture(
                    str(image_path),
                    width=Inches(6.0),
                )
                anchor = _insert_paragraph_after(
                    image_paragraph,
                        _screenshot_state_description(
                            state,
                            "Source Dashboard (Snowflake)"
                            if dashboard_index == 0
                            else "Compare Dashboard (GCP)",
                        ),
                        canonicalize=False,
                )


def generate_docx_report(
    result: dict[str, Any],
    workbook_path: Path,
    output_path: Path,
) -> None:
    logger.info("Generating DOCX report: workbook=%s output=%s", workbook_path, output_path)
    if not DOCX_TEMPLATE_PATH.is_file():
        logger.error("DOCX report template not found: %s", DOCX_TEMPLATE_PATH)
        raise FileNotFoundError(f"DOCX report template not found: {DOCX_TEMPLATE_PATH}")
    workbook_path = Path(workbook_path)
    output_path = Path(output_path)
    saved_run = result.get("savedRun") or {}
    run_directory = Path(saved_run.get("directory") or workbook_path.parent)
    filter_rows = _sheet_rows(workbook_path, "Filter Validation Log")
    visual_rows = _sheet_rows(workbook_path, "Visual & Functional Validation")
    initial, changes = _filter_state_data(filter_rows)
    document = Document(DOCX_TEMPLATE_PATH)
    if len(document.tables) < 4:
        logger.error("DOCX template %s is missing required report tables", DOCX_TEMPLATE_PATH)
        raise ValueError("The bundled DOCX template is missing required report tables.")

    comparison = result.get("comparison")
    comparison_status = (
        comparison.get("status")
        if isinstance(comparison, dict)
        else None
    )
    status = _validation_status(filter_rows, visual_rows, comparison_status)
    _populate_table(
        document.tables[1],
        _filter_table_rows(filter_rows, initial, changes),
    )
    _populate_table(
        document.tables[2],
        _visual_table_rows(
            visual_rows,
            initial=initial,
            changes=changes,
        ),
    )

    report_metadata = result.get("reportMetadata")
    if not isinstance(report_metadata, dict):
        report_metadata = {}
    snowflake_report_name = _snowflake_report_name(report_metadata)
    if snowflake_report_name:
        for paragraph in document.paragraphs:
            if paragraph.text.strip() == "Dashboard Comparison":
                _set_paragraph_text(
                    paragraph,
                    snowflake_report_name,
                )
                break
    report_metadata_values = {
        **report_metadata,
        "snowflake_report_name": snowflake_report_name,
    }
    report_metadata_fields = {
        "dashboard / report name": "snowflake_report_name",
        "semantic model name": "semantic_model_name",
        "snowflake workspace name": "snowflake_workspace_name",
        "gcp workspace name": "gcp_workspace_name",
    }
    for row in document.tables[0].rows:
        label = row.cells[0].text.strip().casefold()
        metadata_key = report_metadata_fields.get(label)
        if metadata_key:
            value = report_metadata_values.get(metadata_key)
            if isinstance(value, str) and value.strip():
                _set_cell_text(row.cells[1], value)
        elif label == "overall status":
            _set_status_dropdown(row.cells[1], status)
        elif label == "validation date":
            _set_cell_text(row.cells[1], date.today().strftime("%m/%d/%Y"))
    _set_status_dropdown(document.tables[3].rows[0].cells[1], status)
    comment = f"Comments: Overall result is {status}."
    if str(comparison_status or "").strip().casefold() == "unable to verify":
        comment += " Structural comparison coverage remains Unable to Verify."
    for paragraph in document.paragraphs:
        if paragraph.text.strip() == "Comments:":
            _set_paragraph_text(paragraph, comment)

    screenshot_pages = _screenshot_items(result)
    screenshot_headings = [
        paragraph
        for paragraph in document.paragraphs
        if paragraph.text.strip().startswith("3.1 Page-by-Page Screenshots")
    ]
    if len(screenshot_headings) != 1:
        logger.error("DOCX template must contain one page-by-page screenshot section")
        raise ValueError("The bundled DOCX template must contain one page-by-page screenshot section.")
    _add_screenshot_section(
        document,
        screenshot_headings[0],
        screenshot_pages,
        run_directory,
        all_states=True,
    )
    output_path.parent.mkdir(parents=True, exist_ok=True)
    document.save(output_path)
    logger.info("DOCX report saved: %s status=%s screenshots=%s", output_path, status, len(screenshot_pages))
