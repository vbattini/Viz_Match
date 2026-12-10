import tempfile
import struct
import unittest
import zlib
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from docx.oxml.ns import qn
from openpyxl import Workbook, load_workbook

from docx_report import (
    DOCX_REPORT_FILENAME,
    DOCX_TEMPLATE_PATH,
    _filter_state_data,
    _filter_table_rows,
    _screenshot_state_description,
    _set_status_dropdown,
    _validation_status,
    _visual_table_rows,
    VISUAL_PASS_EXPECTED_RESULT,
    generate_docx_report,
)
from report import (
    _summary_rows,
    _ensure_visual_observation_reasons,
    _insert_hierarchy_export_observations,
    _validation_analysis,
    _write_xlsx,
    compare_reports,
    write_report_artifacts,
)


def _tab(name, status="ok", dom=None):
    return {
        "tabIndex": 0,
        "tabName": name,
        "status": status,
        "dom": dom or {},
    }


def _result(base_tab, compare_tab):
    return {
        "reports": [
            {"status": "ok", "tabs": [base_tab]},
            {"status": "ok", "tabs": [compare_tab]},
        ]
    }


def _hierarchy_export_tab(name, relative_path, status="exported", final_level=7):
    tab = _tab(name)
    tab["scenarioExecution"] = {
        "workflowStatus": "completed",
        "workflowPhases": ["hierarchyExpansion"],
        "stateSnapshots": [{
            "state": f"workflow-hierarchy_expansion-{final_level}",
            "visualName": "Sales matrix",
            "dataExport": {
                "status": status,
                "format": "Data with current layout",
                "finalLevel": final_level,
                "fileName": Path(relative_path).name if relative_path else "",
                "relativePath": relative_path,
                "detail": "Final-level current-layout export status.",
            },
        }],
    }
    return tab


def _write_export_workbook(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "Current Layout"
    for row in rows:
        worksheet.append(row)
    workbook.save(path)


def _write_test_png(path):
    def chunk(name, data):
        body = name + data
        return (
            struct.pack(">I", len(data))
            + body
            + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)
        )

    image = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(b"\x00\xff\xff\xff"))
        + chunk(b"IEND", b"")
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(image)


def _dom_with_record(text):
    keys = (
        "visuals",
        "rowHeaders",
        "values",
        "drillDown",
        "drillThrough",
        "drillExpand",
    )
    return {
        **{key: [{"text": text}] for key in keys},
        "visuals": [{
            "className": "visualContainer",
            "visualTitle": "Sample table",
            "visualType": "Table",
        }],
        "filters": [{"role": "combobox", "ariaLabel": "DC_NAME", "text": "All"}],
        "columnHeaders": [{"role": "columnheader", "text": "MASTER_VENDOR"}],
        "columnHeaderScroll": {"complete": True, "mergedHeaderCount": 1},
        "domFeatures": {"grids": [{"role": "grid"}]},
        "page": {"title": "Sample report", "url": "https://example.test/report"},
        "allVisibleElements": [{"text": text}],
    }


class ComparisonReportTests(unittest.TestCase):
    def test_visual_failure_rows_get_explicit_reason_fallbacks(self):
        visual_rows = [
            ["01", "Page", "", "", "Table", "Table", "", "Fail"],
            ["02", "Page", "", "", "Table", "Table", "", "Unable to Verify"],
            ["03", "Page", "", "", "Table", "Table", "Visual error captured.", "Fail"],
        ]

        _ensure_visual_observation_reasons(visual_rows)

        self.assertIn("captured evidence did not include a specific reason", visual_rows[0][6])
        self.assertIn("captured evidence does not state why", visual_rows[1][6])
        self.assertEqual(visual_rows[2][6], "Visual error captured.")

    def test_docx_summary_status_requires_every_filter_and_visual_row_to_pass(self):
        filter_rows = [("F1", "Page", "Initial", "All", "All", "Facility", "", "Pass")]
        visual_rows = [("V1", "Page", "", "", "", "Table", "", "Pass")]
        self.assertEqual(_validation_status(filter_rows, visual_rows), "Pass")
        self.assertEqual(
            _validation_status(filter_rows, visual_rows, "Unable to Verify"),
            "Pass",
        )
        self.assertEqual(_validation_status([], [], "Unable to Verify"), "Unable to Verify")

        visual_rows[0] = (*visual_rows[0][:-1], "Unable to Verify")
        self.assertEqual(_validation_status(filter_rows, visual_rows), "Unable to Verify")
        visual_rows[0] = (*visual_rows[0][:-1], "Fail")
        self.assertEqual(
            _validation_status(filter_rows, visual_rows, "Unable to Verify"),
            "Fail",
        )
        self.assertEqual(_validation_status([], visual_rows), "Fail")

    def test_workbook_overall_status_keeps_structural_coverage_separate(self):
        analysis = {
            "check_results": ["Pass"],
            "visual_rows": [],
            "filter_rows": [],
            "header_scroll_pages": 0,
            "paired_pages": 0,
        }
        summary = {
            row[0]: row[1]
            for row in _summary_rows(
                {"reports": []},
                {
                    "status": "Unable to Verify",
                    "scenario_expectations": [{"status": "Unable to Verify"}],
                },
                analysis,
            )
        }

        self.assertEqual(summary["Overall validation result"], "Pass")
        self.assertEqual(summary["DOM feature-count comparison result"], "Unable to Verify")
        self.assertEqual(summary["Scenario expectation result"], "Unable to Verify")
        self.assertEqual(summary["Pass"], 1)
        self.assertEqual(summary["Unable to Verify"], 0)

    def test_visual_table_keeps_unverified_rows_instead_of_summarizing_pass(self):
        rows = [(
            "V1",
            "Page",
            "",
            "",
            "",
            "Hierarchy row headers",
            "Final row-header capture was unavailable.",
            "Unable to Verify",
        )]

        report_rows = _visual_table_rows(rows)

        self.assertEqual(len(report_rows), 1)
        self.assertEqual(report_rows[0][5], "Unable to Verify")
        self.assertIn("Final row-header capture was unavailable.", report_rows[0][4])

    def test_status_dropdown_always_offers_unverified(self):
        document = Document(DOCX_TEMPLATE_PATH)
        cell = document.tables[3].rows[0].cells[1]

        _set_status_dropdown(cell, "Pass")

        dropdown = cell._tc.xpath(".//w:sdt")[0].find(qn("w:sdtPr")).find(qn("w:dropDownList"))
        self.assertIn(
            "Unable to Verify",
            {
                item.get(qn("w:value"))
                for item in dropdown.findall(qn("w:listItem"))
            },
        )

    def test_docx_populates_dashboard_metadata_fields_from_report_metadata(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            directory = Path(temporary_directory)
            workbook_path = directory / "validation.xlsx"
            workbook = Workbook()
            workbook.active.title = "Filter Validation Log"
            workbook.active.append(["ID", "Page", "Scenario", "Compare", "Base", "Filter", "Observation", "Result"])
            visual_sheet = workbook.create_sheet("Visual & Functional Validation")
            visual_sheet.append(["ID", "Page", "A", "B", "C", "Check", "Observation", "Result"])
            workbook.save(workbook_path)

            result = {
                "savedRun": {"directory": temporary_directory},
                "reportMetadata": {
                    "dashboard_report_name": "Active Items / Active Items GCP",
                    "semantic_model_name": "Wholesale Data Model",
                    "snowflake_workspace_name": "Supply Chain Dashboards",
                    "gcp_workspace_name": "Tredence Supply Chain Dashboards",
                },
            }
            output_path = directory / DOCX_REPORT_FILENAME
            generate_docx_report(result, workbook_path, output_path)
            document = Document(output_path)
            fields = {
                row.cells[0].text.strip().casefold(): row.cells[1].text
                for row in document.tables[0].rows
            }

            self.assertEqual(fields["dashboard / report name"], "Active Items")
            self.assertEqual(
                document.paragraphs[0].text,
                "Active Items",
            )
            self.assertEqual(fields["semantic model name"], "Wholesale Data Model")
            self.assertEqual(
                fields["snowflake workspace name"],
                "Supply Chain Dashboards",
            )
            self.assertEqual(
                fields["gcp workspace name"],
                "Tredence Supply Chain Dashboards",
            )

    def test_docx_keeps_unverified_coverage_visible_when_checks_pass(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            directory = Path(temporary_directory)
            workbook_path = directory / "validation.xlsx"
            workbook = Workbook()
            filter_sheet = workbook.active
            filter_sheet.title = "Filter Validation Log"
            filter_sheet.append(["ID", "Page", "Scenario", "Compare", "Base", "Filter", "Observation", "Result"])
            filter_sheet.append(["F1", "Page", "Initial", "All", "All", "Facility", "", "Pass"])
            visual_sheet = workbook.create_sheet("Visual & Functional Validation")
            visual_sheet.append(["ID", "Page", "A", "B", "C", "Check", "Observation", "Result"])
            visual_sheet.append(["V1", "Page", "", "", "", "Table", "Visuals and headers matched.", "Pass"])
            workbook.save(workbook_path)

            result = {
                "comparison": {"status": "Unable to Verify"},
                "savedRun": {"directory": temporary_directory},
            }
            output_path = directory / DOCX_REPORT_FILENAME
            generate_docx_report(result, workbook_path, output_path)
            document = Document(output_path)
            overall_cell = next(
                row.cells[1]
                for row in document.tables[0].rows
                if row.cells[0].text.strip() == "Overall Status"
            )
            overall_control = overall_cell._tc.xpath(".//w:sdt")[0]
            overall_dropdown = overall_control.find(qn("w:sdtPr")).find(qn("w:dropDownList"))
            self.assertEqual(overall_dropdown.get(qn("w:lastValue")), "Pass")
            self.assertIn(
                "Unable to Verify",
                {
                    item.get(qn("w:value"))
                    for item in overall_dropdown.findall(qn("w:listItem"))
                },
            )
            self.assertEqual(
                "".join(
                    text.text or ""
                    for text in overall_control.find(qn("w:sdtContent")).iter(qn("w:t"))
                ),
                "Pass",
            )
            self.assertIn(
                "Structural comparison coverage remains Unable to Verify.",
                next(p.text for p in document.paragraphs if p.text.startswith("Comments:")),
            )
            direct_text = "".join(
                text.text or ""
                for paragraph in overall_cell._tc.findall(qn("w:p"))
                for run in paragraph.findall(qn("w:r"))
                for text in run.iter(qn("w:t"))
            )
            self.assertEqual(direct_text, "")
            self.assertEqual(document.tables[2].rows[1].cells[3].text, "Facility=ALL;")
            self.assertEqual(
                document.tables[2].rows[1].cells[4].text,
                VISUAL_PASS_EXPECTED_RESULT,
            )
            dropdown = document.tables[3].rows[0].cells[1]._tc.xpath(".//w:sdt")[0]
            dropdown_list = dropdown.find(qn("w:sdtPr")).find(qn("w:dropDownList"))
            self.assertEqual(dropdown_list.get(qn("w:lastValue")), "Pass")
            self.assertEqual(
                "".join(
                    text.text or ""
                    for text in dropdown.find(qn("w:sdtContent")).iter(qn("w:t"))
                ),
                "Pass",
            )

            workbook = load_workbook(workbook_path)
            workbook["Filter Validation Log"].cell(2, 8).value = "Unable to Verify"
            workbook.save(workbook_path)
            generate_docx_report(result, workbook_path, output_path)
            document = Document(output_path)
            overall_cell = next(
                row.cells[1]
                for row in document.tables[0].rows
                if row.cells[0].text.strip() == "Overall Status"
            )
            overall_control = overall_cell._tc.xpath(".//w:sdt")[0]
            overall_dropdown = overall_control.find(qn("w:sdtPr")).find(qn("w:dropDownList"))
            self.assertEqual(overall_dropdown.get(qn("w:lastValue")), "Unable to Verify")
            self.assertEqual(
                "".join(
                    text.text or ""
                    for text in overall_control.find(qn("w:sdtContent")).iter(qn("w:t"))
                ),
                "Unable to Verify",
            )
            direct_text = "".join(
                text.text or ""
                for paragraph in overall_cell._tc.findall(qn("w:p"))
                for run in paragraph.findall(qn("w:r"))
                for text in run.iter(qn("w:t"))
            )
            self.assertEqual(direct_text, "")
            self.assertEqual(
                document.tables[2].rows[1].cells[4].text,
                VISUAL_PASS_EXPECTED_RESULT,
            )
            dropdown = document.tables[3].rows[0].cells[1]._tc.xpath(".//w:sdt")[0]
            dropdown_list = dropdown.find(qn("w:sdtPr")).find(qn("w:dropDownList"))
            self.assertEqual(dropdown_list.get(qn("w:lastValue")), "Unable to Verify")
            self.assertEqual(
                "".join(
                    text.text or ""
                    for text in dropdown.find(qn("w:sdtContent")).iter(qn("w:t"))
                ),
                "Unable to Verify",
            )
    def test_docx_template_footer_contains_both_company_logos(self):
        document = Document(DOCX_TEMPLATE_PATH)
        footer = document.sections[0].footer
        image_references = footer._element.xpath(".//a:blip")

        self.assertEqual(len(image_references), 2)
        for image_reference in image_references:
            relationship_id = image_reference.get(qn("r:embed"))
            self.assertIn(relationship_id, footer.part.rels)
            self.assertEqual(
                footer.part.related_parts[relationship_id].content_type,
                "image/png",
            )

    def test_row_headers_worksheet_includes_hierarchy_and_final_states(self):
        tabs = [_tab("Sample page"), _tab("Sample page")]
        for tab in tabs:
            tab["dom"] = {"rowHeaders": [{"text": "Final capture"}]}
            tab["scenarioExecution"] = {
                "stateSnapshots": [
                    {"state": "initial", "dom": {"rowHeaders": [{"text": "Initial"}]}},
                    {
                        "state": "workflow-hierarchy_expansion-5",
                        "dom": {"rowHeaders": [{"text": "Final expanded level"}]},
                    },
                    {
                        "state": "workflow-final-interaction-state",
                        "dom": {"rowHeaders": [{"text": "Final workflow"}]},
                    },
                ],
            }
        result = _result(*tabs)
        comparison = compare_reports(result)

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, comparison, workbook_path)
            workbook = load_workbook(workbook_path, read_only=True)
            states = [
                row[2]
                for row in workbook["Row Headers"].iter_rows(
                    min_row=2,
                    values_only=True,
                )
            ]
            workbook.close()

        self.assertEqual(
            states,
            [
                "initial",
                "workflow-hierarchy_expansion-5",
                "workflow-final-interaction-state",
                "initial",
                "workflow-hierarchy_expansion-5",
                "workflow-final-interaction-state",
            ],
        )

    def test_watchdog_incomplete_prevents_passing_comparison(self):
        dom = _dom_with_record("captured")
        result = _result(_tab("Sample page", dom=dom), _tab("Sample page", dom=dom))
        result["scenarioWatchdog"] = {"status": "incomplete"}

        comparison = compare_reports(result)

        self.assertEqual(comparison["status"], "Unable to Verify")
        self.assertTrue(any("watchdog" in note.lower() for note in comparison["limitations"]))

    def test_incomplete_playwright_workflow_uses_generic_limitation(self):
        dom = _dom_with_record("captured")
        tabs = [_tab("Sample page", dom=dom), _tab("Sample page", dom=dom)]
        for tab in tabs:
            tab["scenarioExecution"] = {
                "workflowStatus": "incomplete",
                "workflowPhases": ["filterScenarios"],
            }

        comparison = compare_reports(_result(*tabs))

        self.assertEqual(comparison["status"], "Unable to Verify")
        self.assertIn(
            "One or more workflow stages failed, were unsupported, or could not be verified.",
            comparison["limitations"],
        )
        self.assertFalse(any("Midscene" in note for note in comparison["limitations"]))

    def test_generated_run_requires_completed_watchdog(self):
        dom = _dom_with_record("captured")
        result = _result(_tab("Sample page", dom=dom), _tab("Sample page", dom=dom))
        result["scenarioGeneration"] = {"scenarioCount": 2}
        result["scenarioWatchdog"] = {"status": "dom_validated"}

        comparison = compare_reports(result)

        self.assertEqual(comparison["status"], "Unable to Verify")

    def test_incomplete_execution_takes_precedence_over_tab_count_difference(self):
        dom = _dom_with_record("captured")
        result = _result(_tab("Base page", dom=dom), _tab("Compare page", dom=dom))
        result["reports"][1]["tabs"].append(_tab("Extra page", dom=dom))
        result["scenarioGeneration"] = {"scenarioCount": 2}
        result["scenarioWatchdog"] = {"status": "incomplete"}

        comparison = compare_reports(result)

        self.assertEqual(comparison["status"], "Unable to Verify")

    def test_scenario_expectations_are_asserted_and_written_to_workbook(self):
        dom = {
            "visuals": [{
                "visualTitle": "Store Summary",
                "x": 10,
                "y": 20,
                "width": 300,
                "height": 200,
            }],
            "filters": [{"text": "Region"}],
            "columnHeaders": [{"text": "Store"}],
            "rowHeaders": [{"text": "Grand Rapids"}],
            "values": [{"text": "12"}],
            "drillDown": [{"text": "Drill down"}],
            "drillThrough": [{"text": "Drill through"}],
            "drillExpand": [{"text": "Expand"}],
        }
        result = _result(_tab("Sample page", dom=dom), _tab("Sample page", dom=dom))
        expectation = {
            "same_layout": True,
            "same_visual_structure": True,
            "same_interaction_controls": True,
        }
        result["scenarioExpectations"] = [{
            "page": "Sample page",
            "expect": [expectation],
        }]

        comparison = compare_reports(result)

        self.assertEqual(comparison["status"], "Pass")
        self.assertEqual(comparison["scenario_expectations"][0]["status"], "Pass")
        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, comparison, workbook_path)
            workbook = load_workbook(workbook_path, read_only=True)
            sheet = workbook["Scenario Expectations"]
            values = list(sheet.iter_rows(min_row=2, values_only=True))
            workbook.close()
        self.assertEqual(len(values), 3)
        self.assertTrue(all(row[2] == "Pass" for row in values))

    def test_confirmed_layout_mismatch_fails_the_scenario_expectation(self):
        base_dom = {
            "visuals": [{
                "visualTitle": "Store Summary",
                "x": 10,
                "y": 20,
                "width": 300,
                "height": 200,
            }],
        }
        compare_dom = {
            "visuals": [{
                "visualTitle": "Store Summary",
                "x": 10,
                "y": 21,
                "width": 300,
                "height": 200,
            }],
        }
        result = _result(
            _tab("Sample page", dom=base_dom),
            _tab("Sample page", dom=compare_dom),
        )
        result["scenarioExpectations"] = [{
            "page": "Sample page",
            "expect": [{
                "same_layout": True,
                "same_visual_structure": True,
                "same_interaction_controls": True,
            }],
        }]

        comparison = compare_reports(result)

        self.assertEqual(comparison["scenario_expectations"][0]["status"], "Fail")
        self.assertEqual(comparison["status"], "Fail")

    def test_visual_structure_expectation_uses_initial_headers_not_filtered_state(self):
        visual = {"visualTitle": "Store Summary", "visualType": "Table"}
        initial_dom = {
            "visuals": [visual],
            "columnHeaders": [
                {"role": "columnheader", "text": "TY"},
                {"role": "columnheader", "text": "LY"},
            ],
        }
        tabs = [_tab("Report"), _tab("Report")]
        final_headers = (
            [{"role": "columnheader", "text": "TY"}],
            [
                {"role": "columnheader", "text": "TY"},
                {"role": "columnheader", "text": "LY"},
                {"role": "columnheader", "text": "Change"},
            ],
        )
        for tab, final_column_headers in zip(tabs, final_headers):
            tab["dom"] = {
                "visuals": [dict(visual)],
                "columnHeaders": final_column_headers,
                "columnHeaderScroll": {"complete": True},
            }
            tab["scenarioExecution"] = {
                "stateSnapshots": [{"state": "initial", "dom": initial_dom}],
            }

        result = _result(*tabs)
        result["scenarioExpectations"] = [{
            "page": "Report",
            "expect": [{"same_visual_structure": True}],
        }]

        comparison = compare_reports(result)
        header_feature = next(
            feature for feature in comparison["tabs"][0]["features"]
            if feature["feature"] == "columnHeaders"
        )
        structure_check = next(
            check for check in comparison["scenario_expectations"][0]["checks"]
            if check["assertion"] == "same_visual_structure"
        )

        self.assertEqual(
            (header_feature["base_count"], header_feature["compare_count"]),
            (2, 2),
        )
        self.assertEqual(header_feature["result"], "Pass")
        self.assertEqual(structure_check["status"], "Pass")

    def test_unverified_header_count_mismatch_does_not_fail_structure_expectation(self):
        result = _result(
            _tab("Report", dom={"columnHeaders": [{"text": "TY"}, {"text": "LY"}]}),
            _tab("Report", dom={"columnHeaders": [{"text": "TY"}]}),
        )
        result["scenarioExpectations"] = [{
            "page": "Report",
            "expect": [{"same_visual_structure": True}],
        }]

        comparison = compare_reports(result)
        header_feature = next(
            feature for feature in comparison["tabs"][0]["features"]
            if feature["feature"] == "columnHeaders"
        )
        structure_check = next(
            check for check in comparison["scenario_expectations"][0]["checks"]
            if check["assertion"] == "same_visual_structure"
        )

        self.assertEqual(header_feature["result"], "Unable to Verify")
        self.assertEqual(structure_check["status"], "Unable to Verify")
        self.assertEqual(comparison["status"], "Unable to Verify")

    def test_complete_header_count_mismatch_is_a_verified_structure_failure(self):
        result = _result(
            _tab("Report", dom={
                "columnHeaders": [{"text": "TY"}, {"text": "LY"}],
                "columnHeaderScroll": {"complete": True},
            }),
            _tab("Report", dom={
                "columnHeaders": [{"text": "TY"}],
                "columnHeaderScroll": {"complete": True},
            }),
        )
        result["scenarioExpectations"] = [{
            "page": "Report",
            "expect": [{"same_visual_structure": True}],
        }]

        comparison = compare_reports(result)
        header_feature = next(
            feature for feature in comparison["tabs"][0]["features"]
            if feature["feature"] == "columnHeaders"
        )
        structure_check = next(
            check for check in comparison["scenario_expectations"][0]["checks"]
            if check["assertion"] == "same_visual_structure"
        )

        self.assertEqual(header_feature["result"], "Fail")
        self.assertEqual(structure_check["status"], "Fail")
        self.assertEqual(comparison["status"], "Fail")

    def test_requested_row_header_expectation_uses_final_capture_and_fails_closed(self):
        expectation = {
            "same_layout": True,
            "same_visual_structure": True,
            "same_interaction_controls": True,
            "same_row_headers": True,
        }

        def compare_headers(base_headers, compare_headers):
            result = _result(
                _tab("Sample page", dom={"rowHeaders": base_headers}),
                _tab("Sample page", dom={"rowHeaders": compare_headers}),
            )
            result["scenarioExpectations"] = [{
                "page": "Sample page",
                "expect": [expectation],
            }]
            return compare_reports(result)

        matching = compare_headers(
            [{"text": "Department"}, {"text": "Store"}],
            [{"text": "Department"}, {"text": "Store"}],
        )
        self.assertEqual(
            next(
                check["status"]
                for check in matching["scenario_expectations"][0]["checks"]
                if check["assertion"] == "same_row_headers"
            ),
            "Pass",
        )

        different = compare_headers(
            [{"text": "Department"}, {"text": "Store"}],
            [{"text": "Department"}, {"text": "Location"}],
        )
        self.assertEqual(
            next(
                check["status"]
                for check in different["scenario_expectations"][0]["checks"]
                if check["assertion"] == "same_row_headers"
            ),
            "Fail",
        )
        self.assertEqual(different["status"], "Fail")

        missing = compare_headers([], [])
        self.assertEqual(
            next(
                check["status"]
                for check in missing["scenario_expectations"][0]["checks"]
                if check["assertion"] == "same_row_headers"
            ),
            "Unable to Verify",
        )
        self.assertEqual(missing["status"], "Unable to Verify")

    def test_requested_row_header_expectation_checks_hierarchy_expansion_only(self):
        expectation = {
            "same_layout": True,
            "same_visual_structure": True,
            "same_interaction_controls": True,
            "same_row_headers": True,
        }
        base_tab = _tab("Sample page", dom={"rowHeaders": [{"text": "Department"}]})
        compare_tab = _tab("Sample page", dom={"rowHeaders": [{"text": "Department"}]})
        base_tab["scenarioExecution"] = {
            "stateSnapshots": [{
                "state": "workflow-drill_down-1",
                "dom": {"rowHeaders": [{"text": "Department"}, {"text": "Bakery"}]},
            }],
        }
        compare_tab["scenarioExecution"] = {
            "stateSnapshots": [{
                "state": "workflow-drill_down-1",
                "dom": {"rowHeaders": [{"text": "Department"}, {"text": "Deli"}]},
            }],
        }
        result = _result(base_tab, compare_tab)
        result["scenarioExpectations"] = [{
            "page": "Sample page",
            "expect": [expectation],
        }]

        comparison = compare_reports(result)
        row_header_check = next(
            check
            for check in comparison["scenario_expectations"][0]["checks"]
            if check["assertion"] == "same_row_headers"
        )
        self.assertEqual(row_header_check["status"], "Pass")
        self.assertNotIn("Drill-down level 1", row_header_check["detail"])
        self.assertFalse(any(
            "Hierarchy row headers (Drill-down level 1)" == row[4]
            for row in _validation_analysis(result)["visual_rows"]
        ))
        self.assertNotEqual(comparison["status"], "Fail")

    def test_empty_page_captures_cannot_pass_comparison(self):
        result = {
            "reports": [
                {"status": "ok", "tabs": []},
                {"status": "ok", "tabs": []},
            ]
        }

        comparison = compare_reports(result)

        self.assertEqual(comparison["status"], "Unable to Verify")

    def test_docx_orders_sections_and_shows_all_screenshots_paired_by_state(self):
        base_tab = _tab("Sample page")
        compare_tab = _tab("Sample page")
        screenshot_states = [
            ("initial", "initial.png"),
            ("workflow-drill_down-2", "drill-down.png"),
            ("workflow-hierarchy_expansion-5", "hierarchy-expansion.png"),
            ("workflow-final-interaction-state", "final.png"),
        ]
        with tempfile.TemporaryDirectory() as temporary_directory:
            run_directory = Path(temporary_directory)
            for dashboard_index, tab in enumerate((base_tab, compare_tab)):
                snapshots = []
                for state, filename in screenshot_states:
                    relative_path = (
                        f"screenshots/dashboard-{dashboard_index}/tab-0/{filename}"
                    )
                    _write_test_png(run_directory / relative_path)
                    snapshots.append({
                        "state": state,
                        "screenshot": {"path": relative_path},
                    })
                tab["scenarioExecution"] = {
                    "stateSnapshots": snapshots,
                }
            result = _result(base_tab, compare_tab)
            result["savedRun"] = {"directory": temporary_directory}

            write_report_artifacts(result)

            document = Document(run_directory / DOCX_REPORT_FILENAME)
            self.assertEqual(len(document.inline_shapes), 8)
            captions = [
                paragraph.text
                for paragraph in document.paragraphs
                if paragraph.text.startswith((
                    "Source Dashboard (Snowflake)",
                    "Target Dashboard (GCP)",
                ))
            ]
            self.assertEqual(
                captions,
                [
                    "Source Dashboard (Snowflake) — Initial State",
                    "Target Dashboard (GCP) — Initial State",
                    "Source Dashboard (Snowflake) — Drill-down — Level 2",
                    "Target Dashboard (GCP) — Drill-down — Level 2",
                    "Source Dashboard (Snowflake) — Hierarchy Expansion — Level 5",
                    "Target Dashboard (GCP) — Hierarchy Expansion — Level 5",
                    "Source Dashboard (Snowflake) — Final Interaction State",
                    "Target Dashboard (GCP) — Final Interaction State",
                ],
            )
            paragraph_text = [paragraph.text.strip() for paragraph in document.paragraphs]
            section_order = [
                "2. Filter Validation Log",
                "3. Visual & Functional Validation Log",
                "3.1 Page-by-Page Screenshots (Snowflake vs. GCP)",
                "4. Summary & Sign-off",
            ]
            self.assertEqual(
                [paragraph_text.index(section) for section in section_order],
                sorted(paragraph_text.index(section) for section in section_order),
            )
            paragraphs = "\n".join(paragraph_text)
            self.assertIn(
                "The Source Dashboard (Snowflake) was captured in its original state "
                "before applying any filters or interactions.",
                paragraphs,
            )
            self.assertIn(
                "The Compare Dashboard (GCP) was captured in its original state "
                "before applying any filters or interactions.",
                paragraphs,
            )
            self.assertIn(
                "The Source Dashboard (Snowflake) was successfully captured at the "
                "second level of the hierarchy.",
                paragraphs,
            )
            self.assertIn(
                "The Compare Dashboard (GCP) was successfully captured at the "
                "second level of the hierarchy.",
                paragraphs,
            )
            self.assertIn("Stable hierarchy expansion level", paragraphs)
            self.assertIn("Report view after the selected interaction steps completed.", paragraphs)
            self.assertNotIn("Base Dashboard", paragraphs)
            self.assertNotIn("Compare Dashboard (GCP) (GCP)", paragraphs)
            self.assertNotIn("workflow-", paragraphs)
            self.assertNotIn(".png", paragraphs)

    def test_screenshot_drilldown_description_uses_dynamic_ordinal_level(self):
        self.assertEqual(
            _screenshot_state_description(
                "workflow-drill_down-4",
                "Compare Dashboard (GCP)",
            ),
            "The Compare Dashboard (GCP) was successfully captured at the fourth "
            "level of the hierarchy.",
        )

    def test_docx_filter_action_shows_only_base_filter_state(self):
        filter_rows = [
            (
                "F1",
                "Sample page",
                "Initial",
                "GCP facility",
                "Snowflake facility",
                "Facility",
                "",
                "Pass",
            ),
        ]
        initial, changes = _filter_state_data(filter_rows)

        rows = _filter_table_rows(filter_rows, initial, changes)

        self.assertEqual(
            rows[0][2],
            "Facility=Snowflake facility;",
        )

    def test_docx_filter_action_omits_compare_values_when_states_differ(self):
        filter_rows = [
            (
                "F1",
                "Sample page",
                "Initial",
                "GCP facility",
                "Snowflake facility",
                "Facility",
                "The selected filter value matches on both dashboards "
                "(case-sensitive comparison). Visual rendering is assessed "
                "separately in the Visual & Functional Validation Log.",
                "Pass",
            ),
        ]
        initial, changes = _filter_state_data(filter_rows)

        rows = _filter_table_rows(filter_rows, initial, changes)

        self.assertEqual(rows[0][2], "Facility=Snowflake facility;")
        self.assertNotIn("GCP facility", rows[0][2])
        self.assertEqual(rows[0][3:], [
            "The selected filter value matches on both dashboards "
            "(case-sensitive comparison). Visual rendering is assessed "
            "separately in the Visual & Functional Validation Log.",
            "Pass",
        ])

    def test_docx_filter_pass_fallback_keeps_visual_status_separate(self):
        filter_rows = [
            ("01", "Page", "Filter 1", "East", "East", "Region", "Region matched.", "Pass"),
            ("02", "Page", "Filter 1", "Sales", "Sales", "Department", "Department matched.", "Pass"),
        ]
        initial, changes = _filter_state_data(filter_rows)

        rows = _filter_table_rows(filter_rows, initial, changes)

        self.assertEqual(
            rows[0][3],
            "All captured filter selections match on both dashboards. "
            "Visual rendering is assessed separately in the Visual & "
            "Functional Validation Log.",
        )

    def test_visual_report_includes_chart_kpi_and_table_types(self):
        visuals = [
            {
                "visualTitle": "Fill Rate Trend",
                "visualType": "Line Chart",
                "visualTypeEvidence": "accessible label",
            },
            {
                "visualTitle": "Fill Rate",
                "visualType": "KPI",
                "visualTypeEvidence": "data-visual-type",
            },
            {
                "visualTitle": "Weekly Detail",
                "visualType": "Table",
                "visualTypeEvidence": "table/grid semantics",
            },
        ]
        dom_a = {"domFeatures": {"visualContainers": visuals}}
        dom_b = {"domFeatures": {"visualContainers": [dict(item) for item in visuals]}}

        analysis = _validation_analysis(
            _result(
                _tab("Service Levels", dom=dom_a),
                _tab("Service Levels", dom=dom_b),
            )
        )

        inventory_rows = [
            row for row in analysis["visual_rows"]
            if row[5] == "Visual type and presence"
        ]
        self.assertEqual(
            [(row[4], row[3], row[2], row[7]) for row in inventory_rows],
            [
                ("Fill Rate Trend", "Line Chart", "Line Chart", "Pass"),
                ("Fill Rate", "KPI", "KPI", "Pass"),
                ("Weekly Detail", "Table", "Table", "Pass"),
            ],
        )

    def test_visual_type_mismatch_is_reported_for_matching_title(self):
        base_dom = {
            "domFeatures": {
                "visualContainers": [{
                    "visualTitle": "Fill Rate Trend",
                    "visualType": "Line Chart",
                }],
            },
        }
        compare_dom = {
            "domFeatures": {
                "visualContainers": [{
                    "visualTitle": "Fill Rate Trend",
                    "visualType": "Bar Chart",
                }],
            },
        }

        result = _result(
            _tab("Service Levels", dom=base_dom),
            _tab("Service Levels", dom=compare_dom),
        )
        analysis = _validation_analysis(result)

        inventory_row = next(
            row for row in analysis["visual_rows"]
            if row[5] == "Visual type and presence"
        )
        self.assertEqual(inventory_row[2:4], ["Bar Chart", "Line Chart"])
        self.assertEqual(inventory_row[7], "Fail")
        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                excel_row = next(
                    row for row in workbook["Visual & Functional Validation"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                    if row[4] == "Fill Rate Trend"
                )
            finally:
                workbook.close()
        self.assertEqual(excel_row[2:6], (
            "Bar Chart",
            "Line Chart",
            "Fill Rate Trend",
            "Line Chart",
        ))

    def test_table_and_matrix_are_equivalent_and_report_as_table(self):
        base_visual = {
            "visualTitle": "Sales Detail",
            "visualType": "Matrix",
            "containsTreeGrid": True,
            "visualIdentity": "Region|Sales",
            "visualIdentityStable": True,
        }
        compare_visual = {
            **base_visual,
            "visualType": "Table",
            "containsTreeGrid": False,
            "containsGrid": True,
        }
        result = _result(
            _tab(
                "Sales",
                dom={"domFeatures": {"visualContainers": [base_visual]}},
            ),
            _tab(
                "Sales",
                dom={"domFeatures": {"visualContainers": [compare_visual]}},
            ),
        )

        visual_row = next(
            row for row in _validation_analysis(result)["visual_rows"]
            if row[5] == "Visual type and presence"
        )

        self.assertEqual(visual_row[2:4], ["Table", "Table"])
        self.assertEqual(visual_row[7], "Pass")
        self.assertIn("Both dashboards expose a Table visual", visual_row[6])

    def test_unknown_visual_type_is_not_reported_as_table(self):
        visual = {"visualTitle": "Summary", "visualType": "Unidentified"}
        analysis = _validation_analysis(
            _result(
                _tab("Overview", dom={"domFeatures": {"visualContainers": [visual]}}),
                _tab("Overview", dom={"domFeatures": {"visualContainers": [dict(visual)]}}),
            )
        )

        self.assertFalse(any(
            row[5] == "Visual type and presence"
            for row in analysis["visual_rows"]
        ))

    def test_unavailable_or_unidentified_type_pairs_are_omitted(self):
        for base_type, compare_type in (
            ("Unidentified", "Unidentified"),
            ("Not Available", "Unidentified"),
            ("Unidentified", "Not Available"),
            ("undefined", "undefined"),
            ("Not Available", "Not Available"),
            ("Not Available", "Table"),
            ("Line Chart", "Unidentified"),
        ):
            with self.subTest(base_type=base_type, compare_type=compare_type):
                base_visuals = (
                    [{"visualTitle": "Summary", "visualType": base_type}]
                    if base_type != "Not Available"
                    else []
                )
                compare_visuals = (
                    [{"visualTitle": "Summary", "visualType": compare_type}]
                    if compare_type != "Not Available"
                    else []
                )
                analysis = _validation_analysis(
                    _result(
                        _tab(
                            "Overview",
                            dom={"domFeatures": {"visualContainers": base_visuals}},
                        ),
                        _tab(
                            "Overview",
                            dom={"domFeatures": {"visualContainers": compare_visuals}},
                        ),
                    )
                )
                self.assertFalse(any(
                    row[5] == "Visual type and presence"
                    for row in analysis["visual_rows"]
                ))

    def test_live_dom_inventory_omits_search_inputs_but_keeps_other_visuals(self):
        visuals = [
            {
                "visualTitle": "Fill Rate",
                "visualType": "Unidentified",
                "width": 326,
                "height": 138,
                "textWithLineBreaks": (
                    "Fill Rate\n87.1%\n4 Week Avg: 86.2%(+1.11%)"
                ),
            },
            {
                "visualType": "Unidentified",
                "width": 322,
                "height": 108,
                "textWithLineBreaks": "85.0%\nYTD Fill Rate",
            },
            {
                "visualType": "Paragraph / Text Box",
                "visualTypeEvidence": "visible paragraph text",
                "width": 1317,
                "height": 372,
                "textWithLineBreaks": (
                    "Fill Rate\n0%\n50%\n100%\nFiscal Week\n"
                    + "\n".join(f"{week:02d}" for week in range(1, 45))
                    + "\nFill Rate\nVendor Adj Fill Rate"
                ),
            },
            {
                "visualTitle": "Total Totes",
                "visualType": "Table",
                "visualTypeEvidence": "table/grid semantics",
                "containsGrid": True,
                "textWithLineBreaks": "Total Totes\n\n5.09K",
            },
            {
                "visualType": "Table",
                "visualTypeEvidence": "table/grid semantics",
                "containsGrid": True,
                "textWithLineBreaks": "SKUs Needing Photos\n\n192",
            },
            {
                "visualTitle": "Search by Item",
                "visualType": "Unidentified",
                "textWithLineBreaks": "Search by Item",
            },
            {
                "visualType": "Matrix",
                "visualTypeEvidence": "hierarchical grid semantics",
                "containsHierarchicalRows": True,
                "textWithLineBreaks": (
                    "Items that appear on this tab\n"
                    "Lack a unique image in Bynder\n"
                    "Are currently slotted in the Brightpick cell"
                ),
            },
            {
                "visualType": "Matrix",
                "visualTypeEvidence": "hierarchical grid semantics",
                "containsHierarchicalRows": True,
                "textWithLineBreaks": (
                    "Glossary / Mathematical Definitions:\n\n"
                    "Cases per tote (Inline Cap) -\n\n"
                    "Calculated by multiplying the ship unit dimensions by the "
                    "units per case, then dividing a storage tote's capacity by "
                    "that number."
                ),
            },
        ]
        analysis = _validation_analysis(
            _result(
                _tab(
                    "Overview",
                    dom={"domFeatures": {"visualContainers": visuals}},
                ),
                _tab(
                    "Overview",
                    dom={
                        "domFeatures": {
                            "visualContainers": [dict(item) for item in visuals],
                        },
                    },
                ),
            )
        )

        inventory_rows = [
            row for row in analysis["visual_rows"]
            if row[5] == "Visual type and presence"
        ]
        self.assertEqual(
            [(row[4], row[3], row[2]) for row in inventory_rows],
            [
                ("Fill Rate", "KPI Card", "KPI Card"),
                ("YTD Fill Rate", "KPI Card", "KPI Card"),
                ("Total Totes", "KPI Card", "KPI Card"),
                ("SKUs Needing Photos", "KPI Card", "KPI Card"),
                (
                    "Items that appear on this tab",
                    "Paragraph / Text Box",
                    "Paragraph / Text Box",
                ),
                (
                    "Glossary / Mathematical Definitions:",
                    "Paragraph / Text Box",
                    "Paragraph / Text Box",
                ),
            ],
        )
        self.assertTrue(all(row[7] == "Pass" for row in inventory_rows))

    def test_both_untitled_visuals_are_omitted_from_type_checks(self):
        visual = {
            "visualType": "Table",
            "visualTypeEvidence": "table/grid semantics",
            "containsGrid": True,
        }
        analysis = _validation_analysis(
            _result(
                _tab("Overview", dom={"domFeatures": {"visualContainers": [visual]}}),
                _tab("Overview", dom={"domFeatures": {"visualContainers": [dict(visual)]}}),
            )
        )

        inventory_rows = [
            row for row in analysis["visual_rows"]
            if row[5] == "Visual type and presence"
        ]
        self.assertEqual(inventory_rows, [])

    def test_slicer_filter_descriptors_without_combobox_role_are_logged(self):
        base_dom = {
            "filters": [{
                "role": "",
                "className": "slicerContainer",
                "filterName": "Facility Nbr Desc",
                "selection": "All",
                "associatedVisual": "Facility Nbr Desc All",
            }],
        }
        compare_dom = {
            "filters": [{
                "role": "",
                "className": "slicerContainer",
                "filterName": "Facility Nbr Desc",
                "selection": "All",
                "associatedVisual": "Facility Nbr Desc All",
            }],
        }

        result = _result(
            _tab("Sample page", dom=base_dom),
            _tab("Sample page", dom=compare_dom),
        )
        analysis = _validation_analysis(result)

        self.assertEqual(len(analysis["filter_rows"]), 1)
        self.assertEqual(analysis["filter_rows"][0][2:6], [
            "Initial",
            "All",
            "All",
            "Facility Nbr Desc",
        ])
        self.assertEqual(analysis["filter_rows"][0][-1], "Pass")

    def test_slicers_are_excluded_from_visual_log_but_remain_filter_checks(self):
        slicer = {
            "visualTitle": "Facility",
            "visualType": "Slicer / Dropdown",
            "containsSlicer": True,
        }
        filter_descriptor = {
            "role": "",
            "className": "slicerContainer",
            "filterName": "Facility",
            "selection": "All",
        }
        base_dom = {
            "domFeatures": {"visualContainers": [slicer]},
            "filters": [filter_descriptor],
        }
        compare_dom = {
            "domFeatures": {"visualContainers": [dict(slicer)]},
            "filters": [dict(filter_descriptor)],
        }

        result = _result(
            _tab("Sample page", dom=base_dom),
            _tab("Sample page", dom=compare_dom),
        )
        analysis = _validation_analysis(result)

        self.assertFalse(any(
            row[2:6] == [
                "Slicer / Dropdown",
                "Slicer / Dropdown",
                "Facility",
                "Visual type and presence",
            ]
            for row in analysis["visual_rows"]
        ))
        self.assertEqual(len(analysis["filter_rows"]), 1)
        self.assertEqual(analysis["filter_rows"][0][5], "Facility")

    def test_filter_pane_cards_are_compared_using_captured_names_and_values(self):
        base_dom = {
            "filters": [{
                "role": "",
                "className": "filterCard",
                "filterType": "filter-pane",
                "filterName": "Region",
                "selection": "North",
            }],
        }
        compare_dom = {
            "filters": [{
                "role": "",
                "className": "filterCard",
                "filterType": "filter-pane",
                "filterName": "Region",
                "selection": "South",
            }],
        }

        analysis = _validation_analysis(
            _result(
                _tab("Sample page", dom=base_dom),
                _tab("Sample page", dom=compare_dom),
            )
        )

        self.assertEqual(analysis["filter_rows"][0][3:6], [
            "South",
            "North",
            "Region",
        ])
        self.assertEqual(analysis["filter_rows"][0][-1], "Fail")
        self.assertIn("North", analysis["filter_rows"][0][-2])
        self.assertIn("South", analysis["filter_rows"][0][-2])

    def test_matching_initial_filters_are_compared_when_page_capture_is_partial(self):
        base_tab = _tab("Sample page", status="partial", dom={
            "filters": [{
                "role": "combobox",
                "ariaLabel": "Facility",
                "selection": "North",
            }],
        })
        compare_tab = _tab("Sample page", status="partial", dom={
            "filters": [{
                "role": "combobox",
                "ariaLabel": "Facility",
                "selection": "North",
            }],
        })

        analysis = _validation_analysis(_result(base_tab, compare_tab))

        self.assertEqual(len(analysis["filter_rows"]), 1)
        self.assertEqual(analysis["filter_rows"][0][3:5], ["North", "North"])
        self.assertEqual(analysis["filter_rows"][0][-1], "Pass")

    def test_matching_workflow_filters_use_completed_state_evidence_when_page_is_partial(self):
        base_tab = _tab("Sample page", status="partial")
        compare_tab = _tab("Sample page", status="partial")
        for tab in (base_tab, compare_tab):
            tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": [{"name": "Facility", "value": "North"}],
                    "executionStatus": "completed",
                }],
                "stateSnapshots": [{
                    "state": "workflow-filter-1-only",
                    "dom": {
                        "filters": [{
                            "role": "combobox",
                            "ariaLabel": "Facility",
                            "selection": "North",
                        }],
                    },
                }],
            }

        analysis = _validation_analysis(_result(base_tab, compare_tab))
        workflow_row = next(
            row for row in analysis["filter_rows"] if row[2] == "Filter 1"
        )

        self.assertEqual(workflow_row[3:5], ["North", "North"])
        self.assertEqual(workflow_row[-1], "Pass")

    def test_base_usable_compare_no_data_workflow_is_reported_in_visual_log(self):
        for include_snapshots in (False, True):
            base_tab = _tab("Sample page")
            compare_tab = _tab("Sample page")
            for tab, result_status, result_detail in (
                (base_tab, "Pass", ""),
                (compare_tab, "Fail", "Sales visual reports no data."),
            ):
                execution = {
                    "workflowEvidence": [{
                        "scenarioName": "Filter 1 only",
                        "selectedFilters": [{"name": "Region", "value": "East"}],
                        "executionStatus": "completed",
                        "filterResult": {
                            "status": result_status,
                            "detail": result_detail,
                        },
                    }],
                }
                if include_snapshots:
                    execution["stateSnapshots"] = [{
                        "state": "workflow-filter-1-only",
                        "dom": {
                            "filters": [{
                                "role": "combobox",
                                "ariaLabel": "Region",
                                "filterName": "Region",
                                "selection": "East",
                            }],
                        },
                    }]
                tab["scenarioExecution"] = execution

            analysis = _validation_analysis(_result(base_tab, compare_tab))
            workflow_row = next(
                row for row in analysis["filter_rows"] if row[2] == "Filter 1"
            )
            visual_row = next(
                row for row in analysis["visual_rows"]
                if row[5] == "Rendering after Filter 1"
            )

            self.assertEqual(workflow_row[-1], "Pass")
            self.assertEqual(workflow_row[3:5], ["East", "East"])
            self.assertNotIn("Sales visual reports no data", workflow_row[-2])
            self.assertEqual(visual_row[-1], "Unable to Verify")
            self.assertIn("Base Dashboard workflow reported usable data", visual_row[-2])
            self.assertIn("per-visual rendering evidence was not captured", visual_row[-2])
            self.assertIn("Sales visual reports no data", visual_row[-2])

    def test_compare_visual_render_error_is_separate_from_matching_filter_result(self):
        filter_descriptor = {
            "role": "combobox",
            "ariaLabel": "Region",
            "filterName": "Region",
            "selection": "East",
        }
        error_visual = {
            "visualTitle": ". Visual error: Error fetching data for this visual",
            "ariaLabel": ". Visual error: Error fetching data for this visual",
            "visualType": "Unidentified",
            "text": "Error fetching data for this visualSee details",
            "x": 20,
            "y": 30,
            "width": 500,
            "height": 300,
        }
        base_tab = _tab("Sample page")
        compare_tab = _tab("Sample page")
        for tab, result_status, result_detail, visuals in (
            (base_tab, "Pass", "", [{
                "visualTitle": "Sales by Region",
                "visualType": "Bar Chart",
                "textWithLineBreaks": "Sales by Region\nNorth\nSouth",
                "x": 20,
                "y": 30,
                "width": 500,
                "height": 300,
            }]),
            (compare_tab, "Fail", "Error fetching data for this visual", [error_visual]),
        ):
            tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": [{"name": "Region", "value": "East"}],
                    "executionStatus": "completed",
                    "filterResult": {
                        "status": result_status,
                        "detail": result_detail,
                    },
                }],
                "stateSnapshots": [{
                    "state": "workflow-filter-1-only",
                    "dom": {
                        "filters": [dict(filter_descriptor)],
                        "domFeatures": {"visualContainers": visuals},
                    },
                }],
            }

        analysis = _validation_analysis(_result(base_tab, compare_tab))
        filter_row = next(
            row for row in analysis["filter_rows"] if row[2] == "Filter 1"
        )
        visual_row = next(
            row for row in analysis["visual_rows"]
            if row[5] == "Rendering after Filter 1"
        )

        self.assertEqual(filter_row[-1], "Pass")
        self.assertEqual(visual_row[-1], "Fail")
        self.assertEqual(visual_row[4], "Sales by Region")
        self.assertIn("Error fetching data for this visual", visual_row[-2])
        self.assertIn("Visual rendering is assessed separately", filter_row[-2])
        self.assertNotIn("visuals rendered as expected", filter_row[-2])

    def test_filter_visual_rows_include_pass_states_in_capture_order(self):
        steps = [
            (
                "Filter 1 only",
                "workflow-filter-1-only",
                [{"name": "Region", "value": "East"}],
                "Pass",
            ),
            (
                "Filter 2 (cumulative)",
                "workflow-filter-1-plus-filter-2",
                [
                    {"name": "Region", "value": "East"},
                    {"name": "Department", "value": "Sales"},
                ],
                "Pass",
            ),
            (
                "Filter 3 (cumulative)",
                "workflow-filter-plan-step-3",
                [
                    {"name": "Region", "value": "East"},
                    {"name": "Department", "value": "Sales"},
                    {"name": "District", "value": "North"},
                ],
                "Fail",
            ),
        ]
        base_tab = _tab("Sample page")
        compare_tab = _tab("Sample page")
        for dashboard_index, tab in enumerate((base_tab, compare_tab)):
            evidence = []
            snapshots = []
            for scenario, state, selected_filters, result_status in steps:
                status = (
                    "Fail"
                    if dashboard_index == 1 and result_status == "Fail"
                    else "Pass"
                )
                evidence.append({
                    "scenarioName": scenario,
                    "selectedFilters": selected_filters,
                    "executionStatus": "completed",
                    "filterResult": {
                        "status": status,
                        "detail": "Visual reports no data." if status == "Fail" else "",
                    },
                })
                snapshots.append({
                    "state": state,
                    "dom": {
                        "filters": [{
                            "role": "combobox",
                            "ariaLabel": item["name"],
                            "filterName": item["name"],
                            "selection": item["value"],
                        } for item in selected_filters],
                    },
                })
            tab["scenarioExecution"] = {
                "workflowEvidence": evidence,
                "stateSnapshots": snapshots,
            }

        result = _result(base_tab, compare_tab)
        analysis = _validation_analysis(result)
        rendering_rows = [
            row for row in analysis["visual_rows"]
            if row[5].startswith("Rendering after ")
        ]

        self.assertEqual(
            [row[5] for row in rendering_rows],
            [
                "Rendering after Filter 1",
                "Rendering after Filter 2 (cumulative)",
                "Rendering after Filter 3 (cumulative)",
            ],
        )
        self.assertEqual(
            [row[7] for row in rendering_rows],
            ["Unable to Verify", "Unable to Verify", "Unable to Verify"],
        )
        filter1_row = next(
            row for row in analysis["filter_rows"] if row[2] == "Filter 1"
        )
        filter3_row = next(
            row for row in analysis["filter_rows"]
            if row[2] == "Filter 3 (cumulative)"
        )
        self.assertIn("Visual rendering is assessed separately", filter1_row[6])
        self.assertIn("Visual rendering is assessed separately", filter3_row[6])
        self.assertNotIn("visuals rendered as expected", filter3_row[6])

        with tempfile.TemporaryDirectory() as report_directory:
            workbook_path = Path(report_directory) / "report.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(
                workbook_path,
                read_only=True,
                data_only=True,
            )
            try:
                visual_rows = list(
                    workbook["Visual & Functional Validation"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                )
            finally:
                workbook.close()
        filter_visual_rows = [
            row for row in visual_rows
            if str(row[4]).casefold() == "unidentified visual"
        ]
        self.assertEqual(len(filter_visual_rows), 3)
        self.assertTrue(all(row[5] == row[4] for row in filter_visual_rows))
        self.assertEqual(
            [row[7] for row in filter_visual_rows],
            ["Unable to Verify", "Unable to Verify", "Unable to Verify"],
        )
        self.assertFalse(any(
            str(row[5]).startswith("Rendering after Filter")
            for row in filter_visual_rows
        ))

    def test_filter_rendering_uses_headers_for_unstable_table_identity(self):
        selected_filters = [{"name": "Region", "value": "East"}]

        def capture_dom():
            return {
                "filters": [{
                    "role": "combobox",
                    "ariaLabel": "Region",
                    "filterName": "Region",
                    "selection": "East",
                }],
                "domFeatures": {
                    "visualContainers": [{
                        "visualType": "Table",
                        "visualIdentity": "dom-visual-3",
                        "visualIdentityStable": False,
                        "containsTable": True,
                        "x": 20,
                        "y": 30,
                        "width": 500,
                        "height": 300,
                        "textWithLineBreaks": (
                            "Region\nSales\nNorth\n100"
                        ),
                    }],
                },
                "columnHeaders": [
                    {
                        "text": "Region",
                        "associatedVisual": "dom-visual-3",
                    },
                    {
                        "text": "Sales",
                        "associatedVisual": "dom-visual-3",
                    },
                ],
                "values": [{
                    "text": "100",
                    "associatedVisual": "dom-visual-3",
                }],
            }

        tabs = []
        for _ in range(2):
            tab = _tab("Sales")
            tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": selected_filters,
                    "executionStatus": "completed",
                    "filterResult": {"status": "Pass"},
                }],
                "stateSnapshots": [{
                    "state": "workflow-filter-1-only",
                    "dom": capture_dom(),
                }],
            }
            tabs.append(tab)

        result = _result(*tabs)
        analysis = _validation_analysis(result)
        rendering_rows = [
            row for row in analysis["visual_rows"]
            if str(row[5]).startswith("Rendering after ")
        ]
        self.assertEqual(len(rendering_rows), 1)
        self.assertIn("dom-visual-3", rendering_rows[0][4])
        self.assertEqual(rendering_rows[0][7], "Pass")
        self.assertNotIn(
            "table column headers were not captured",
            rendering_rows[0][6].casefold(),
        )

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(
                workbook_path,
                read_only=True,
                data_only=True,
            )
            try:
                excel_visual_rows = list(
                    workbook["Visual & Functional Validation"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                )
            finally:
                workbook.close()
        excel_rendering_rows = [
            row for row in excel_visual_rows
            if (
                "dom-visual-3" in str(row[4])
                and str(row[6]).startswith("Filter 1 filter state")
            )
        ]
        self.assertEqual(len(excel_rendering_rows), 1)
        self.assertEqual(excel_rendering_rows[0][7], "Pass")

    def test_filter_rendering_rows_treat_matrix_and_table_as_same_table_type(self):
        selected_filters = [{"name": "Region", "value": "East"}]

        def capture_dom(matrix_value, metric_value, matrix_type):
            return {
                "filters": [{
                    "role": "combobox",
                    "ariaLabel": "Region",
                    "filterName": "Region",
                    "selection": "East",
                }],
                "domFeatures": {
                    "visualContainers": [
                        {
                            "visualTitle": "Sales Detail",
                            "visualType": matrix_type,
                            "visualIdentity": "Region|Sales",
                            "visualIdentityStable": True,
                            "containsTreeGrid": True,
                            "x": 20,
                            "y": 30,
                            "width": 500,
                            "height": 300,
                            "textWithLineBreaks": (
                                f"Sales Detail\nRegion\nSales\nNorth\n{matrix_value}"
                            ),
                        },
                        {
                            "visualTitle": "Total Sales",
                            "visualType": "KPI Card",
                            "textWithLineBreaks": f"Total Sales\n{metric_value}",
                        },
                        {
                            "visualTitle": "Sales by Region",
                            "visualType": "Bar Chart",
                            "textWithLineBreaks": "Sales by Region\nNorth\nSouth",
                        },
                    ],
                },
                "columnHeaders": [
                    {
                        "text": "Region",
                        "associatedVisual": "Region|Sales",
                    },
                    {
                        "text": "Sales",
                        "associatedVisual": "Region|Sales",
                    },
                ],
                "values": [{
                    "text": str(matrix_value),
                    "associatedVisual": "Region|Sales",
                }],
            }

        tabs = []
        for matrix_value, metric_value, matrix_type in (
            (100, "$100", "Matrix"),
            (999, "$999", "Table"),
        ):
            tab = _tab("Sales")
            tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": selected_filters,
                    "executionStatus": "completed",
                    "filterResult": {"status": "Pass"},
                }],
                "stateSnapshots": [{
                    "state": "workflow-filter-1-only",
                    "dom": capture_dom(matrix_value, metric_value, matrix_type),
                }],
            }
            tabs.append(tab)

        result = _result(*tabs)
        analysis = _validation_analysis(result)
        rendering_rows = [
            row for row in analysis["visual_rows"]
            if str(row[5]).startswith("Rendering after ")
        ]

        self.assertEqual(
            [
                (row[4], row[3], row[2], row[7])
                for row in rendering_rows
            ],
            [
                ("Sales Detail", "Table", "Table", "Pass"),
                ("Total Sales", "KPI Card", "KPI Card", "Pass"),
                ("Sales by Region", "Bar Chart", "Bar Chart", "Pass"),
            ],
        )
        self.assertTrue(all(
            "$100" not in row[6] and "$999" not in row[6]
            and "100" not in row[6] and "999" not in row[6]
            for row in rendering_rows
        ))

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(
                workbook_path,
                read_only=True,
                data_only=True,
            )
            try:
                excel_visual_rows = list(
                    workbook["Visual & Functional Validation"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                )
            finally:
                workbook.close()
        excel_filter_rows = [
            row for row in excel_visual_rows
            if str(row[6] or "").startswith("Filter 1 filter state ")
        ]
        self.assertEqual(len(excel_filter_rows), 3)
        self.assertEqual(
            [(row[4], row[5], row[7]) for row in excel_filter_rows],
            [
                ("Sales Detail", "Table", "Pass"),
                ("Total Sales", "KPI Card", "Pass"),
                ("Sales by Region", "Bar Chart", "Pass"),
            ],
        )
        self.assertFalse(any(
            str(row[5]).startswith("Rendering after ")
            for row in excel_filter_rows
        ))

        initial, changes = _filter_state_data(analysis["filter_rows"])
        docx_rows = _visual_table_rows(
            excel_filter_rows,
            initial=initial,
            changes=changes,
        )
        self.assertEqual(
            [row[2] for row in docx_rows],
            ["Table", "KPI Card", "Bar Chart"],
        )
        self.assertTrue(all("Region=East;" in row[3] for row in docx_rows))
        self.assertTrue(all("Filter 1" not in row[3] for row in docx_rows))
        self.assertEqual(
            docx_rows[0][4],
            "Sales Detail (Table) should render on both dashboards with the same "
            "visible rendering state and without a blank, error, or unresolved "
            "loading condition; underlying data values are not compared.",
        )

    def test_filter_visual_rows_distinguish_no_data_and_rendering_errors(self):
        filter_steps = [
            (
                "Filter 1 only",
                "workflow-filter-1-only",
                [{"name": "Region", "value": "East"}],
            ),
            (
                "Filter 2 (cumulative)",
                "workflow-filter-1-plus-filter-2",
                [
                    {"name": "Region", "value": "East"},
                    {"name": "Department", "value": "Sales"},
                ],
            ),
            (
                "Filter 3 (cumulative)",
                "workflow-filter-plan-step-3",
                [
                    {"name": "Region", "value": "East"},
                    {"name": "Department", "value": "Sales"},
                    {"name": "District", "value": "North"},
                ],
            ),
        ]

        def matrix_dom(value, *, total_only=False, error=False):
            visual = {
                "visualTitle": "Sales Detail",
                "visualType": "Matrix",
                "visualIdentity": "Region|Sales",
                "visualIdentityStable": True,
                "containsTreeGrid": True,
                "x": 20,
                "y": 30,
                "width": 500,
                "height": 300,
                "textWithLineBreaks": (
                    "Error fetching data for this visual\nSee details"
                    if error
                    else "Sales Detail\nRegion\nSales\nTotal"
                    if total_only
                    else f"Sales Detail\nRegion\nSales\nNorth\n{value}"
                ),
            }
            if error:
                visual = {
                    "visualTitle": ". Visual error: Error fetching data for this visual",
                    "visualType": "Unidentified",
                    "textWithLineBreaks": (
                        "Error fetching data for this visual\nSee details"
                    ),
                    "x": 20,
                    "y": 30,
                    "width": 500,
                    "height": 300,
                }
            return {
                "filters": [],
                "domFeatures": {"visualContainers": [visual]},
                "columnHeaders": [
                    {"text": "Region", "associatedVisual": "Region|Sales"},
                    {"text": "Sales", "associatedVisual": "Region|Sales"},
                ],
                "values": [{
                    "text": "" if total_only or error else str(value),
                    "associatedVisual": "Region|Sales",
                }],
            }

        tabs = []
        for dashboard_index in range(2):
            evidence = []
            snapshots = []
            for step_index, (scenario, state, selected_filters) in enumerate(filter_steps):
                is_target_error = dashboard_index == 1 and step_index == 2
                evidence.append({
                    "scenarioName": scenario,
                    "selectedFilters": selected_filters,
                    "executionStatus": "completed",
                    "filterResult": {
                        "status": "Fail" if is_target_error else "Pass",
                        "detail": (
                            "Error fetching data for this visual"
                            if is_target_error else ""
                        ),
                    },
                })
                snapshots.append({
                    "state": state,
                    "dom": {
                        "domFeatures": {},
                        **matrix_dom(
                            100 + dashboard_index,
                            total_only=step_index == 1,
                            error=is_target_error,
                        ),
                    },
                })
            tab = _tab("Sales")
            tab["scenarioExecution"] = {
                "workflowEvidence": evidence,
                "stateSnapshots": snapshots,
            }
            tabs.append(tab)

        analysis = _validation_analysis(_result(*tabs))
        rendering_rows = [
            row for row in analysis["visual_rows"]
            if str(row[5]).startswith("Rendering after ")
        ]

        self.assertEqual(len(rendering_rows), 3)
        self.assertEqual(
            [row[7] for row in rendering_rows],
            ["Pass", "Pass", "Fail"],
        )
        self.assertTrue(all(row[4] == "Sales Detail" for row in rendering_rows))
        self.assertTrue(all(row[2:4] == ["Table", "Table"] for row in rendering_rows))
        self.assertIn(
            "column headers and a total row are visible, with no detail rows",
            rendering_rows[1][6],
        )
        self.assertNotIn("100", rendering_rows[1][6])
        self.assertIn(
            "Error fetching data for this visual",
            rendering_rows[2][6],
        )
        self.assertIn(
            "visual identity and type are carried from a successful capture",
            rendering_rows[2][6],
        )

    def test_filter_rendering_fails_for_type_and_one_sided_no_data_mismatches(self):
        selected_filters = [{"name": "Region", "value": "East"}]
        identity = "sales-detail-id"

        def table_dom(has_data):
            return {
                "domFeatures": {
                    "visualContainers": [{
                        "visualTitle": "Sales Detail",
                        "visualType": "Table",
                        "visualIdentity": identity,
                        "visualIdentityStable": True,
                        "containsTable": True,
                        "textWithLineBreaks": (
                            "Sales Detail\nRegion\nSales\nNorth\n100"
                            if has_data
                            else "Sales Detail\nRegion\nSales\nTotal"
                        ),
                    }],
                },
                "columnHeaders": [
                    {"text": "Region", "associatedVisual": identity},
                    {"text": "Sales", "associatedVisual": identity},
                ],
                "values": [{
                    "text": "100" if has_data else "",
                    "associatedVisual": identity,
                }],
            }

        def kpi_dom():
            return {
                "domFeatures": {
                    "visualContainers": [{
                        "visualTitle": "Sales Detail",
                        "visualType": "KPI Card",
                        "visualIdentity": identity,
                        "visualIdentityStable": True,
                        "textWithLineBreaks": "Sales Detail\n$100",
                    }],
                },
            }

        def tab(dom):
            result_tab = _tab("Sales")
            result_tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": selected_filters,
                    "executionStatus": "completed",
                    "filterResult": {"status": "Pass"},
                }],
                "stateSnapshots": [{
                    "state": "workflow-filter-1-only",
                    "dom": dom,
                }],
            }
            return result_tab

        cases = [
            ("Table vs KPI", table_dom(True), kpi_dom()),
            ("Rows vs no data", table_dom(True), table_dom(False)),
            ("No data vs rows", table_dom(False), table_dom(True)),
        ]
        for label, base_dom, compare_dom in cases:
            with self.subTest(label=label):
                analysis = _validation_analysis(
                    _result(tab(base_dom), tab(compare_dom))
                )
                rendering_rows = [
                    row for row in analysis["visual_rows"]
                    if row[5] == "Rendering after Filter 1"
                ]
                self.assertEqual(len(rendering_rows), 1)
                self.assertEqual(rendering_rows[0][7], "Fail")

    def test_filter_rendering_uses_grid_evidence_to_reclassify_text_container_as_table(self):
        selected_filters = [{"name": "DC_NAME", "value": "BELLEFONTAINE"}]
        identity = "dom-visual-2"
        headers = ["Vendor", "Expired LTMO"]
        text = (
            "Scroll up\nScroll down\nRow Selection\nVendor\nExpired LTMO\n"
            "Select Row\n007306\nSUPPLIES-DELI\nSelect Row\n007922\nSHAMPOO"
        )

        def tab(visual_type, visual_type_evidence, confidence):
            dom = {
                "filters": [{
                    "role": "combobox",
                    "ariaLabel": "DC_NAME",
                    "filterName": "DC_NAME",
                    "selection": "BELLEFONTAINE",
                }],
                "domFeatures": {
                    "visualContainers": [{
                        "visualType": visual_type,
                        "visualTypeEvidence": visual_type_evidence,
                        "visualTypeConfidence": confidence,
                        "visualIdentity": identity,
                        "visualIdentityStable": False,
                        "containsGrid": True,
                        "containsColumnHeaders": True,
                        "containsRowHeaders": True,
                        "columnHeaderCount": len(headers),
                        "x": 362,
                        "y": 135,
                        "width": 759,
                        "height": 386,
                        "textWithLineBreaks": text,
                    }],
                },
                "columnHeaders": [
                    {"text": header, "associatedVisual": identity}
                    for header in headers
                ],
                "values": [],
            }
            result_tab = _tab("Expired LTMO")
            result_tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": selected_filters,
                    "executionStatus": "completed",
                    "filterResult": {"status": "Pass"},
                }],
                "stateSnapshots": [{
                    "state": "workflow-filter-1-only",
                    "dom": dom,
                }],
            }
            return result_tab

        analysis = _validation_analysis(_result(
            tab("Paragraph / Text Box", "visible paragraph text", "medium"),
            tab("Table", "table/grid semantics", "high"),
        ))
        row = next(
            row for row in analysis["visual_rows"]
            if row[5] == "Rendering after Filter 1"
            and row[6].startswith(
                "Filter 1 filter state (DC_NAME=BELLEFONTAINE)"
            )
        )
        self.assertEqual(row[2:4], ["Table", "Table"])
        self.assertIn("Base Dashboard Table", row[6])
        self.assertIn("Compare Dashboard Table", row[6])
        self.assertEqual(row[7], "Pass")

    def test_filter_log_includes_changed_workflow_selections(self):
        base_tab = _tab("Sample page", dom={
            "filters": [
                {"role": "combobox", "ariaLabel": "Facility", "selection": "All"},
                {"role": "combobox", "ariaLabel": "Time Selection", "selection": "All"},
            ],
        })
        compare_tab = _tab("Sample page", dom={
            "filters": [
                {"role": "combobox", "ariaLabel": "Facility", "selection": "All"},
                {"role": "combobox", "ariaLabel": "Time Selection", "selection": "All"},
            ],
        })
        base_tab["scenarioExecution"] = {
            "workflowEvidence": [
                {
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": [{"name": "Facility", "value": "North"}],
                    "executionStatus": "completed",
                },
                {
                    "scenarioName": "Filter 1 plus Filter 2",
                    "selectedFilters": [
                        {"name": "Facility", "value": "North"},
                        {"name": "Time Selection", "value": "FY 2026"},
                    ],
                    "executionStatus": "completed",
                },
            ],
        }
        compare_tab["scenarioExecution"] = {
            "workflowEvidence": [
                {
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": [{"name": "Facility", "value": "North"}],
                    "executionStatus": "completed",
                },
                {
                    "scenarioName": "Filter 1 plus Filter 2",
                    "selectedFilters": [
                        {"name": "Facility", "value": "North"},
                        {"name": "Time Selection", "value": "FY 2025"},
                    ],
                    "executionStatus": "completed",
                },
            ],
        }

        analysis = _validation_analysis(_result(base_tab, compare_tab))

        changed_rows = [
            row for row in analysis["filter_rows"]
            if row[2] in {"Filter 1", "Filter 2 (cumulative)"}
        ]
        self.assertEqual(len(changed_rows), 2)
        facility_row = next(row for row in changed_rows if row[5] == "Facility")
        self.assertEqual(facility_row[3:5], ["North", "North"])
        self.assertEqual(facility_row[-1], "Pass")
        time_row = next(row for row in changed_rows if row[5] == "Time Selection")
        self.assertEqual(time_row[2], "Filter 2 (cumulative)")
        self.assertEqual(time_row[3:5], ["FY 2025", "FY 2026"])
        self.assertEqual(time_row[-1], "Unable to Verify")
        self.assertIn("Filter 1 retained", time_row[-2])

    def test_filter_log_lists_every_filter_in_each_captured_workflow_state(self):
        initial_filters = [
            {"role": "combobox", "ariaLabel": "Time Period", "selection": "All"},
            {"role": "combobox", "ariaLabel": "Relative Time", "selection": "Previous Week"},
            {"role": "combobox", "ariaLabel": "District", "selection": "All"},
            {
                "role": "",
                "filterType": "filter-pane",
                "filterName": "Show/hide filter pane",
                "selection": None,
            },
            {"role": "combobox", "ariaLabel": "Department Group", "selection": "All"},
        ]
        filter_1 = [
            {**initial_filters[0], "selection": "Week Ending 09/25/2032"},
            *initial_filters[1:],
        ]
        filter_2 = [
            *filter_1[:4],
            {**initial_filters[4], "selection": "MISC TRANSACTION"},
        ]
        workflow_evidence = [
            {
                "scenarioName": "Filter 1 only",
                "selectedFilters": [
                    {"name": "Show/hide filter pane", "value": "Not Available"},
                    {"name": "Time Period", "value": "Week Ending 09/25/2032"},
                ],
                "executionStatus": "completed",
            },
            {
                "scenarioName": "Filter 1 plus Filter 2",
                "selectedFilters": [
                    {"name": "Show/hide filter pane", "value": "Not Available"},
                    {"name": "Time Period", "value": "Week Ending 09/25/2032"},
                    {"name": "Department Group", "value": "MISC TRANSACTION"},
                ],
                "executionStatus": "completed",
            },
        ]
        tabs = [_tab("Sample page"), _tab("Sample page")]
        for tab in tabs:
            tab["dom"] = {"filters": initial_filters}
            tab["scenarioExecution"] = {
                "stateSnapshots": [
                    {"state": "initial", "dom": {"filters": initial_filters}},
                    {"state": "workflow-filter-1-only", "dom": {"filters": filter_1}},
                    {
                        "state": "workflow-filter-1-plus-filter-2",
                        "dom": {"filters": filter_2},
                    },
                ],
                "workflowEvidence": workflow_evidence,
            }

        result = _result(*tabs)
        analysis = _validation_analysis(result)
        rows = analysis["filter_rows"]
        self.assertEqual(len(rows), 12)
        self.assertFalse(any(row[5] == "Show/hide filter pane" for row in rows))

        filter_1_rows = [row for row in rows if row[2] == "Filter 1"]
        self.assertEqual([row[5] for row in filter_1_rows], [
            "Time Period",
            "Relative Time",
            "District",
            "Department Group",
        ])
        self.assertEqual(
            next(row for row in filter_1_rows if row[5] == "Relative Time")[3:5],
            ["Previous Week", "Previous Week"],
        )
        filter_2_rows = [row for row in rows if row[2] == "Filter 2 (cumulative)"]
        self.assertEqual(len(filter_2_rows), 4)
        self.assertEqual(
            next(row for row in filter_2_rows if row[5] == "Time Period")[3:5],
            ["Week Ending 09/25/2032", "Week Ending 09/25/2032"],
        )
        self.assertEqual(
            next(row for row in filter_2_rows if row[5] == "Department Group")[3:5],
            ["MISC TRANSACTION", "MISC TRANSACTION"],
        )

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                sheet_rows = list(
                    workbook["Filter Validation Log"].iter_rows(values_only=True)
                )
            finally:
                workbook.close()
        self.assertEqual(sheet_rows[0][2:6], (
            "Workflow Scenario",
            "Compare Dashboard",
            "Base Dashboard",
            "Filter Name",
        ))
        self.assertEqual(len(sheet_rows) - 1, 12)

    def test_filter2_failure_is_logged_with_its_attempted_value(self):
        base_tab = _tab("Sample page")
        compare_tab = _tab("Sample page")
        base_tab["scenarioExecution"] = {
            "workflowEvidence": [{
                "scenarioName": "Filter 1 plus Filter 2",
                "selectedFilters": [
                    {"name": "Facility", "value": "North"},
                    {"name": "Time Selection", "value": "FY 2026"},
                ],
                "executionStatus": "completed",
            }],
        }
        compare_tab["scenarioExecution"] = {
            "workflowEvidence": [{
                "scenarioName": "Filter 1 plus Filter 2",
                "selectedFilters": [
                    {"name": "Facility", "value": "North"},
                    {"name": "Time Selection", "value": "FY 2025"},
                ],
                "executionStatus": "failed",
                "detail": "The selected option was blocked by the dropdown loader.",
            }],
        }

        analysis = _validation_analysis(_result(base_tab, compare_tab))

        self.assertEqual(len(analysis["filter_rows"]), 1)
        filter2_row = analysis["filter_rows"][0]
        self.assertEqual(filter2_row[2], "Filter 2 (cumulative)")
        self.assertEqual(filter2_row[3:6], [
            "FY 2025",
            "FY 2026",
            "Time Selection",
        ])
        self.assertEqual(filter2_row[-1], "Unable to Verify")
        self.assertIn("dropdown loader", filter2_row[-2])

    def test_filter_log_includes_all_ordered_cumulative_plan_snapshots(self):
        filter_states = [
            [
                {"role": "combobox", "ariaLabel": "Relative Time", "selection": "Last 4 weeks"},
                {"role": "combobox", "ariaLabel": "Customer Type", "selection": "All"},
                {"role": "combobox", "ariaLabel": "Representative Type", "selection": "All"},
            ],
            [
                {"role": "combobox", "ariaLabel": "Relative Time", "selection": "Last 4 weeks"},
                {"role": "combobox", "ariaLabel": "Customer Type", "selection": "W-INDEPENDENT"},
                {"role": "combobox", "ariaLabel": "Representative Type", "selection": "All"},
            ],
            [
                {"role": "combobox", "ariaLabel": "Relative Time", "selection": "Last 4 weeks"},
                {"role": "combobox", "ariaLabel": "Customer Type", "selection": "W-INDEPENDENT"},
                {"role": "combobox", "ariaLabel": "Representative Type", "selection": "ACCOUNT MANAGER"},
            ],
            [
                {"role": "combobox", "ariaLabel": "Relative Time", "selection": "Last 4 weeks"},
                {"role": "combobox", "ariaLabel": "Customer Type", "selection": "W-INDEPENDENT"},
                {"role": "combobox", "ariaLabel": "Representative Type", "selection": "ACCOUNT MANAGER"},
                {"role": "combobox", "ariaLabel": "Retail Representative", "selection": "BRIAN PEDERSON"},
            ],
        ]
        scenarios = [
            ("Filter 1 only", [{"name": "Relative Time", "value": "Last 4 weeks"}]),
            (
                "Filter 2 (cumulative)",
                [
                    {"name": "Relative Time", "value": "Last 4 weeks"},
                    {"name": "Customer Type", "value": "W-INDEPENDENT"},
                ],
            ),
            (
                "Filter 3 (cumulative)",
                [
                    {"name": "Relative Time", "value": "Last 4 weeks"},
                    {"name": "Customer Type", "value": "W-INDEPENDENT"},
                    {"name": "Representative Type", "value": "ACCOUNT MANAGER"},
                ],
            ),
            (
                "Filter 4 (cumulative)",
                [
                    {"name": "Relative Time", "value": "Last 4 weeks"},
                    {"name": "Customer Type", "value": "W-INDEPENDENT"},
                    {"name": "Representative Type", "value": "ACCOUNT MANAGER"},
                    {"name": "Retail Representative", "value": "BRIAN PEDERSON"},
                ],
            ),
        ]
        tabs = [_tab("Retention"), _tab("Retention")]
        for tab in tabs:
            tab["dom"] = {"filters": [
                {"role": "combobox", "ariaLabel": item["ariaLabel"], "selection": "All"}
                for item in filter_states[0]
            ]}
            tab["scenarioExecution"] = {
                "workflowEvidence": [
                    {
                        "scenarioName": scenario,
                        "selectedFilters": selected,
                        "executionStatus": "completed",
                    }
                    for scenario, selected in scenarios
                ],
                "stateSnapshots": [
                    {
                        "state": f"workflow-filter-plan-step-{step_number}",
                        "dom": {"filters": filters},
                    }
                    for step_number, filters in enumerate(filter_states, start=1)
                ],
            }

        analysis = _validation_analysis(_result(*tabs))
        cumulative_rows = [
            row for row in analysis["filter_rows"]
            if row[2] in {
                "Filter 1",
                "Filter 2 (cumulative)",
                "Filter 3 (cumulative)",
                "Filter 4 (cumulative)",
            }
        ]

        self.assertEqual(len(cumulative_rows), 13)
        self.assertEqual(
            {row[2] for row in cumulative_rows},
            {
                "Filter 1",
                "Filter 2 (cumulative)",
                "Filter 3 (cumulative)",
                "Filter 4 (cumulative)",
            },
        )
        self.assertTrue(all(row[-1] == "Pass" for row in cumulative_rows))
        step_3_rows = [row for row in cumulative_rows if row[2] == "Filter 3 (cumulative)"]
        self.assertEqual({row[5] for row in step_3_rows}, {
            "Relative Time",
            "Customer Type",
            "Representative Type",
        })
        step_4_rows = [row for row in cumulative_rows if row[2] == "Filter 4 (cumulative)"]
        self.assertEqual({row[5] for row in step_4_rows}, {
            "Relative Time",
            "Customer Type",
            "Representative Type",
            "Retail Representative",
        })

    def test_filter_plan_fallback_checks_previous_cumulative_selections(self):
        selections = [
            {
                "scenarioName": "Filter 4 (cumulative)",
                "selectedFilters": [
                    {"name": "Relative Time", "value": "Last 4 weeks"},
                    {"name": "Customer Type", "value": "W-INDEPENDENT"},
                    {"name": "Representative Type", "value": "ACCOUNT MANAGER"},
                    {"name": "Retail Representative", "value": "BRIAN PEDERSON"},
                ],
                "executionStatus": "completed",
            },
        ]
        base_tab = _tab("Retention")
        compare_tab = _tab("Retention")
        base_tab["scenarioExecution"] = {"workflowEvidence": selections}
        compare_tab["scenarioExecution"] = {
            "workflowEvidence": [{
                **selections[0],
                "selectedFilters": [
                    {"name": "Relative Time", "value": "Last 4 weeks"},
                    {"name": "Customer Type", "value": "W-CHAIN"},
                    {"name": "Representative Type", "value": "ACCOUNT MANAGER"},
                    {"name": "Retail Representative", "value": "BRIAN PEDERSON"},
                ],
            }],
        }
        compare_tab["scenarioExecution"]["workflowEvidence"][0]["selectedFilters"][1][
            "value"
        ] = "W-CHAIN"

        analysis = _validation_analysis(_result(base_tab, compare_tab))

        self.assertEqual(len(analysis["filter_rows"]), 1)
        row = analysis["filter_rows"][0]
        self.assertEqual(row[2], "Filter 4 (cumulative)")
        self.assertEqual(row[5], "Retail Representative")
        self.assertEqual(row[-1], "Unable to Verify")
        self.assertIn("Prior cumulative selections", row[-2])

    def test_filter_log_omits_empty_no_controls_placeholder(self):
        result = _result(
            _tab("Sample page", dom={"filters": []}),
            _tab("Sample page", dom={"filters": []}),
        )
        result["requirements"] = ["filters"]
        analysis = _validation_analysis(result)

        self.assertEqual(analysis["filter_rows"], [])

    def test_filter_rows_unavailable_on_both_dashboards_are_omitted(self):
        tabs = [_tab("Sample page"), _tab("Sample page")]
        for tab in tabs:
            tab["dom"] = {
                "filters": [{
                    "role": "combobox",
                    "ariaLabel": "Unreadable filter",
                    "selection": None,
                }],
            }
            tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": [{
                        "name": "Unreadable filter",
                        "value": None,
                    }],
                    "executionStatus": "completed",
                }],
            }

        analysis = _validation_analysis(_result(*tabs))

        self.assertEqual(analysis["filter_rows"], [])

    def test_empty_feature_counts_are_not_a_pass(self):
        comparison = compare_reports(
            _result(_tab("Top Excess Items"), _tab("Top Excess Items"))
        )

        self.assertEqual(comparison["status"], "Unable to Verify")
        self.assertTrue(
            all(
                feature["result"] == "Unable to Verify"
                for feature in comparison["tabs"][0]["features"]
            )
        )

    def test_tab_capture_error_prevents_overall_pass(self):
        base = _tab("IO Excess by Item", dom={"visuals": [{"id": "base"}]})
        compare = _tab("IO Excess by Item", status="error")

        comparison = compare_reports(_result(base, compare))

        self.assertEqual(comparison["status"], "Unable to Verify")
        self.assertTrue(
            all(
                feature["result"] == "Unable to Verify"
                for feature in comparison["tabs"][0]["features"]
            )
        )

    def test_requested_initial_screenshots_report_tab_coverage(self):
        dom = _dom_with_record("captured")
        reports = []
        for dashboard_index in range(2):
            tabs = []
            for tab_index in range(5):
                tab = _tab(f"Page {tab_index + 1}", dom=dom)
                tab["tabIndex"] = tab_index
                tab["artifacts"] = {"screenshots": {"enabled": True}}
                if tab_index == 0:
                    tab["scenarioExecution"] = {
                        "stateSnapshots": [{
                            "state": "initial",
                            "screenshot": {
                                "path": (
                                    f"screenshots/dashboard-{dashboard_index}/"
                                    f"tab-{tab_index}/initial.png"
                                ),
                            },
                        }],
                    }
                tabs.append(tab)
            reports.append({"status": "ok", "tabs": tabs})
        reports[0]["tabs"][1]["status"] = "partial"
        reports[0]["tabs"][1]["scenarioPlanStatus"] = "missing"
        result = {"reports": reports}

        comparison = compare_reports(result)

        self.assertEqual(comparison["status"], "Unable to Verify")
        self.assertEqual(len(comparison["screenshots"]), 2)
        self.assertEqual(len(comparison["screenshot_coverage"]), 10)
        self.assertEqual(
            sum(item["captured"] for item in comparison["screenshot_coverage"]),
            2,
        )
        self.assertTrue(any("Dashboard 1 / Page 2" in limitation
                            for limitation in comparison["limitations"]))

        with tempfile.TemporaryDirectory() as temporary_directory:
            result["comparison"] = comparison
            result["savedRun"] = {"directory": temporary_directory}
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, comparison, workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                summary_rows = list(
                    workbook["Visual Differences Summary"].iter_rows(values_only=True)
                )
                screenshot_rows = list(
                    workbook["Screenshot Evidence"].iter_rows(values_only=True)
                )
            finally:
                workbook.close()

        self.assertIn(
            ("Initial tab screenshot coverage", "Dashboard A: 1/5 tabs; Dashboard B: 1/5 tabs"),
            summary_rows,
        )
        self.assertEqual(
            sum(
                row[1] == "Page 2" and "not captured" in str(row[4]).lower()
                for row in screenshot_rows
            ),
            2,
        )

    def test_successful_nonempty_equal_counts_pass(self):
        keys = (
            "visuals",
            "filters",
            "columnHeaders",
            "rowHeaders",
            "values",
            "drillDown",
            "drillThrough",
            "drillExpand",
        )
        dom = {
            key: [{"text": key}] if key == "rowHeaders" else [{"id": key}]
            for key in keys
        }

        comparison = compare_reports(
            _result(_tab("Top Excess Items", dom=dom), _tab("Top Excess Items", dom=dom))
        )

        self.assertEqual(comparison["status"], "Pass")
        self.assertTrue(
            all(feature["result"] == "Pass" for feature in comparison["tabs"][0]["features"])
        )

    def test_visual_header_log_deduplicates_repeated_column_headers(self):
        headers = ["TY", "LY", "Change"] * 4
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        base_dom["columnHeaders"] = [
            {"role": "columnheader", "text": header} for header in headers
        ]
        compare_dom["columnHeaders"] = [
            {"role": "columnheader", "text": header} for header in headers
        ]

        def header_row():
            analysis = _validation_analysis(
                _result(
                    _tab("Sample page", dom=base_dom),
                    _tab("Sample page", dom=compare_dom),
                )
            )
            return next(
                row for row in analysis["visual_rows"]
                if row[4] == "Table column headers"
            )

        row = header_row()
        self.assertEqual(row[2:6], [
            "Table",
            "Table",
            "Table column headers",
            "Table",
        ])
        self.assertIn("3 unique headers: TY; LY; Change", row[6])
        self.assertEqual(row[7], "Pass")

        compare_dom["columnHeaders"].pop()
        row = header_row()
        self.assertEqual(row[2:4], ["Table", "Table"])
        self.assertEqual(row[7], "Pass")

        compare_dom["columnHeaders"] = [
            item for item in compare_dom["columnHeaders"] if item["text"] != "Change"
        ]
        row = header_row()
        self.assertEqual(row[2:4], ["Table", "Table"])
        self.assertIn("Base-only header: 'Change'", row[6])
        self.assertEqual(row[7], "Fail")

    def test_grouped_table_headers_are_included_and_compared(self):
        def grouped_dom(period_label="Period"):
            headers = [
                {"text": "TY", "x": 610, "width": 64},
                {"text": "LY", "x": 675, "width": 64},
                {"text": "Change", "x": 738, "width": 74},
                {"text": "TY", "x": 812, "width": 79},
                {"text": "LY", "x": 892, "width": 66},
                {"text": "Change", "x": 957, "width": 74},
                {"text": "TY", "x": 1032, "width": 84},
                {"text": "LY", "x": 1115, "width": 65},
                {"text": "Change", "x": 1181, "width": 81},
                {"text": "TY", "x": 1261, "width": 79},
                {"text": "LY", "x": 1341, "width": 65},
                {"text": "Change", "x": 1406, "width": 70},
            ]
            headers = [
                {
                    "role": "columnheader",
                    "y": 284,
                    "height": 19,
                    **header,
                }
                for header in headers
            ]
            groups = [
                ("Sales", 468, 135, 51),
                ("Week", 602, 221, 29),
                (period_label, 822, 227, 30),
                ("Quarter", 1049, 213, 30),
                ("Year", 1255, 232, 30),
            ]
            return {
                "columnHeaders": headers,
                "visuals": [
                    {
                        "role": "img",
                        "className": "visualContainer noVisualTitle",
                        "text": label,
                        "x": left,
                        "y": 252,
                        "width": width,
                        "height": height,
                    }
                    for label, left, width, height in groups
                ] + [{
                    "role": "img",
                    "className": "visualContainer noVisualTitle",
                    "text": "Unrelated chart label",
                    "x": 20,
                    "y": 100,
                    "width": 120,
                    "height": 25,
                }],
                "columnHeaderScroll": {"complete": True},
            }

        base_dom = grouped_dom()
        compare_dom = grouped_dom()
        analysis = _validation_analysis(
            _result(
                _tab("Sample page", dom=base_dom),
                _tab("Sample page", dom=compare_dom),
            )
        )
        row = next(
            item for item in analysis["visual_rows"]
            if item[4] == "Table column headers"
        )
        self.assertEqual(row[7], "Pass")
        self.assertIn(
            "grouped headers: Sales | Week > TY; LY; Change | "
            "Period > TY; LY; Change | Quarter > TY; LY; Change | "
            "Year > TY; LY; Change",
            row[6],
        )
        self.assertNotIn("Unrelated chart label", row[6])

        compare_dom = grouped_dom(period_label="Period Changed")
        analysis = _validation_analysis(
            _result(
                _tab("Sample page", dom=base_dom),
                _tab("Sample page", dom=compare_dom),
            )
        )
        row = next(
            item for item in analysis["visual_rows"]
            if item[4] == "Table column headers"
        )
        self.assertEqual(row[7], "Fail")
        self.assertIn("grouped header labels", row[6])

    def test_one_sided_grouped_header_evidence_is_unverified(self):
        base_dom = {
            "columnHeaders": [
                {
                    "role": "columnheader",
                    "text": label,
                    "x": x,
                    "y": 284,
                    "width": 64,
                    "height": 19,
                }
                for label, x in (("TY", 610), ("LY", 675), ("Change", 740))
            ],
            "visuals": [
                {
                    "role": "img",
                    "className": "visualContainer noVisualTitle",
                    "text": label,
                    "x": x,
                    "y": 252,
                    "width": 220,
                    "height": 30,
                }
                for label, x in (("Week", 600), ("Period", 820))
            ],
            "columnHeaderScroll": {"complete": True},
        }
        compare_dom = {
            "columnHeaders": list(base_dom["columnHeaders"]),
            "columnHeaderScroll": {"complete": True},
        }
        analysis = _validation_analysis(
            _result(
                _tab("Sample page", dom=base_dom),
                _tab("Sample page", dom=compare_dom),
            )
        )
        row = next(
            item for item in analysis["visual_rows"]
            if item[4] == "Table column headers"
        )
        self.assertEqual(row[7], "Unable to Verify")
        self.assertIn("grouped-header evidence was captured on only one dashboard", row[6])

    def test_column_header_row_uses_table_as_visual_check(self):
        table_visual = {
            "visualType": "Unidentified",
            "containsTable": True,
            "containsGrid": True,
        }
        dom = {
            "visuals": [table_visual],
            "columnHeaders": [{"role": "columnheader", "text": "TY"}],
            "columnHeaderScroll": {"complete": True},
        }
        result = _result(
            _tab("Sample page", dom=dom),
            _tab("Sample page", dom={
                "visuals": [dict(table_visual)],
                "columnHeaders": [{"role": "columnheader", "text": "TY"}],
                "columnHeaderScroll": {"complete": True},
            }),
        )
        analysis = _validation_analysis(result)
        header_row = next(
            row for row in analysis["visual_rows"]
            if row[4] == "Table column headers"
        )

        self.assertEqual(header_row[2:6], [
            "Table",
            "Table",
            "Table column headers",
            "Table",
        ])
        self.assertIn("1 unique headers: TY", header_row[6])
        self.assertEqual(header_row[7], "Pass")
        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                excel_header_row = next(
                    row for row in workbook["Visual & Functional Validation"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                    if row[4] == "Table column headers"
                )
            finally:
                workbook.close()
        self.assertEqual(excel_header_row[2:6], (
            "Table",
            "Table",
            "Table column headers",
            "Table",
        ))

    def test_docx_visual_check_contains_only_the_visual_check_label(self):
        rows = [(
            "01",
            "Report",
            "Table",
            "Table",
            "Table column headers",
            "Table",
            "Headers match.",
            "Pass",
        )]

        docx_rows = _visual_table_rows(rows)

        self.assertEqual(docx_rows[0][2], "Table")
        self.assertEqual(docx_rows[0][3], "Initial state")
        expected_result = (
            "All captured table column headers should match in spelling and "
            "display order across both dashboards."
        )
        self.assertEqual(docx_rows[0][4], expected_result)

        passed_docx_rows = _visual_table_rows(rows)
        self.assertEqual(passed_docx_rows[0][4], expected_result)

    def test_docx_visual_fail_and_unverified_rows_include_reason_when_missing(self):
        visual_rows = [
            ("01", "Report", "Table", "Table", "Table", "Table", "", "Fail"),
            ("02", "Report", "Table", "Table", "Table", "Table", "", "Unable to Verify"),
        ]

        rows = _visual_table_rows(visual_rows)

        self.assertIn("captured evidence did not include a specific reason", rows[0][4])
        self.assertIn("captured evidence does not state why", rows[1][4])

    def test_docx_visual_action_uses_initial_filter_validation_state(self):
        filter_rows = [
            ("01", "Report", "Initial", "ALL", "ALL", "Time Period", "", "Pass"),
            ("02", "Report", "Initial", "Current Week", "Previous Week", "Relative Time", "", "Pass"),
            ("03", "Report", "Initial", "ALL", "ALL", "District", "", "Pass"),
            ("04", "Report", "Initial", "ALL", "ALL", "Store Hierarchy", "", "Pass"),
            ("05", "Report", "Initial", "ALL", "ALL", "Comp Status", "", "Pass"),
            ("06", "Report", "Initial", "ALL", "ALL", "Department Group", "", "Pass"),
            ("07", "Report", "Initial", "ALL", "ALL", "Store Type", "", "Pass"),
            ("08", "Report", "Initial", "Active", "Not Available", "Target-only filter", "", "Unable to Verify"),
        ]
        visual_rows = [(
            "01", "Report", "Table", "Table", "Service Levels", "Table",
            "Headers match.", "Pass",
        )]
        initial, changes = _filter_state_data(filter_rows)

        docx_rows = _visual_table_rows(
            visual_rows,
            initial=initial,
            changes=changes,
        )

        self.assertEqual(
            docx_rows[0][3],
            "Time Period=ALL;\n"
            "Relative Time=Previous Week;\n"
            "District=ALL;\n"
            "Store Hierarchy=ALL;\n"
            "Comp Status=ALL;\n"
            "Department Group=ALL;\n"
            "Store Type=ALL;",
        )
        self.assertNotIn("Target-only filter", docx_rows[0][3])
        self.assertNotIn("Active", docx_rows[0][3])

    def test_docx_filtered_visual_rendering_row_uses_cumulative_filter_state(self):
        filter_rows = [
            ("01", "Report", "Initial", "ALL", "ALL", "Time Period", "", "Pass"),
            ("02", "Report", "Filter 1", "DISTRICT MANAGER", "DISTRICT MANAGER", "Retail Representative Type", "", "Pass"),
            ("03", "Report", "Filter 2 (cumulative)", "LAURA PEARSON", "LAURA PEARSON", "Retail Representative", "", "Pass"),
            ("04", "Report", "Filter 3 (cumulative)", "UNITED WHOLESALE GROCERS", "UNITED WHOLESALE GROCERS", "Facility Segment", "", "Pass"),
        ]
        visual_rows = [
            (
                "01",
                "Report",
                "Unidentified",
                "Not Available",
                "Unidentified visual",
                "Unidentified visual",
                "Filter 3 (cumulative) filter state (Facility Segment=UNITED WHOLESALE "
                "GROCERS; Retail Representative Type=DISTRICT MANAGER; "
                "Retail Representative=LAURA PEARSON): Source Dashboard (Snowflake) "
                "rendered usable data. Target Dashboard (GCP): Unidentified visual "
                "displays an error: Error fetching data for this visual.",
                "Fail",
            ),
            (
                "02",
                "Report",
                "Unidentified",
                "Not Available",
                "Unidentified visual",
                "Unidentified visual",
                "Filter 3 (cumulative) applied the captured filter state on both "
                "dashboards; Target Dashboard (GCP) is still loading.",
                "Unable to Verify",
            ),
        ]
        initial, changes = _filter_state_data(filter_rows)

        docx_rows = _visual_table_rows(
            visual_rows,
            initial=initial,
            changes=changes,
        )

        self.assertEqual(docx_rows[0][2], "Unidentified visual")
        self.assertIn("Time Period=ALL;", docx_rows[0][3])
        self.assertIn("Retail Representative Type=DISTRICT MANAGER;", docx_rows[0][3])
        self.assertIn("Retail Representative=LAURA PEARSON;", docx_rows[0][3])
        self.assertIn("Facility Segment=UNITED WHOLESALE GROCERS;", docx_rows[0][3])
        self.assertNotIn("Filter 3", docx_rows[0][3])
        self.assertNotEqual(docx_rows[0][3], "Initial state")
        self.assertEqual(docx_rows[0][-1], "Fail")
        self.assertEqual(
            docx_rows[0][4],
            "Source Dashboard (Snowflake) rendered usable data. Target Dashboard "
            "(GCP): Unidentified visual displays an error: Error fetching data "
            "for this visual.",
        )
        self.assertNotIn("Facility Segment=", docx_rows[0][4])
        self.assertNotIn("Filter 3", docx_rows[0][4])
        self.assertEqual(
            docx_rows[1][4],
            "Target Dashboard (GCP) is still loading.",
        )
        self.assertNotIn("Filter 3", docx_rows[1][4])

    def test_docx_pass_expected_results_are_specific_to_check_and_level(self):
        filter_rows = [
            ("01", "Report", "Initial", "ALL", "ALL", "Time Period", "", "Pass"),
            ("02", "Report", "Filter 3 (cumulative)", "2021", "2021", "Time Period", "", "Pass"),
        ]
        visual_rows = [
            (
                "01", "Report", "Table", "Table", "Table column headers", "Table",
                "Observed headers match.", "Pass",
            ),
            (
                "02", "Report", "Table", "Table",
                "Table column headers (Drill-down level 2)", "Table",
                "Observed headers match.", "Pass",
            ),
            (
                "03", "Report", "Table", "Table",
                "Table column headers (Hierarchy expansion level 5)", "Table",
                "Observed headers match.", "Pass",
            ),
            (
                "04", "Report", "Table", "Table", "Sales Detail",
                "Rendering after Filter 3 (cumulative)", "Both dashboards rendered.", "Pass",
            ),
            (
                "05", "Report", "Bar Chart", "Bar Chart", "Sales by Category",
                "Visual type and presence", "Both visuals are present.", "Pass",
            ),
        ]
        initial, changes = _filter_state_data(filter_rows)

        docx_rows = _visual_table_rows(
            visual_rows,
            initial=initial,
            changes=changes,
        )
        expected_results = [
            "All captured table column headers should match in spelling and "
            "display order across both dashboards.",
            "All captured table column headers at drill-down level 2 should match "
            "in spelling and display order across both dashboards.",
            "All captured table column headers at hierarchy expansion level 5 "
            "should match in spelling and display order across both dashboards.",
            "Sales Detail (Table) should render on both dashboards with the same "
            "visible rendering state and without a blank, error, or unresolved "
            "loading condition; underlying data values are not compared.",
            "The corresponding visual should be present on both dashboards "
            "with the same detected visual type.",
        ]

        self.assertEqual([row[4] for row in docx_rows], expected_results)
        self.assertEqual(len(set(expected_results)), len(expected_results))
        self.assertEqual(docx_rows[3][3], "Time Period=2021;")
        self.assertNotIn("Filter 3", docx_rows[3][3])

    def test_docx_logs_remove_exact_duplicate_rows_only(self):
        filter_rows = [
            ("01", "Report", "Initial", "All", "All", "Department", "Matched.", "Pass"),
            ("02", "Report", "Initial", "All", "All", "Department", "Matched.", "Pass"),
            ("03", "Report", "Initial", "All", "All", "District", "Matched.", "Pass"),
        ]
        visual_rows = [
            ("01", "Report", "Table", "Table", "Table column headers", "Table", "Matched.", "Pass"),
            ("02", "Report", "Table", "Table", "Table column headers", "Table", "Matched.", "Pass"),
        ]

        initial, changes = _filter_state_data(filter_rows)
        filter_docx_rows = _filter_table_rows(filter_rows, initial, changes)
        visual_docx_rows = _visual_table_rows(visual_rows)

        self.assertEqual(len(filter_docx_rows), 1)
        self.assertIn("Department=ALL;", filter_docx_rows[0][2])
        self.assertIn("District=ALL;", filter_docx_rows[0][2])
        self.assertEqual(len(visual_docx_rows), 1)

    def test_docx_visual_log_preserves_all_checks_in_input_order(self):
        visual_rows = [
            ("01", "Report", "Table", "Table", "Headers match.", "Table", "Matched.", "Pass"),
            ("02", "Report", "Table", "Table", "Rows match.", "Table", "Rows differ.", "Fail"),
            ("03", "Report", "Table", "Table", "Formatting matches.", "Formatting", "Matched.", "Pass"),
        ]

        report_rows = _visual_table_rows(visual_rows)

        self.assertEqual(len(report_rows), 3)
        self.assertEqual([row[0] for row in report_rows], ["01", "02", "03"])
        self.assertEqual([row[5] for row in report_rows], ["Pass", "Fail", "Pass"])
        self.assertEqual(report_rows[1][4], "Rows differ.")

        passed_rows = _visual_table_rows([visual_rows[0], visual_rows[2]])

        self.assertEqual(len(passed_rows), 2)
        self.assertEqual(passed_rows[0][4], VISUAL_PASS_EXPECTED_RESULT)
        self.assertEqual(passed_rows[1][4], VISUAL_PASS_EXPECTED_RESULT)
        self.assertEqual(
            VISUAL_PASS_EXPECTED_RESULT,
            "The visual should render and function correctly with consistent titles, "
            "labels, and formatting across both dashboards.",
        )
        self.assertEqual([row[5] for row in passed_rows], ["Pass", "Pass"])

    def test_docx_hierarchy_export_pass_is_concise_and_failure_keeps_evidence(self):
        expected = (
            "Exported hierarchy row-header paths should match in content "
            "and row order across both dashboards."
        )
        matching_detail = (
            "Compared 3 Base and 3 Compare exported hierarchy row-header paths in "
            "order. Row-header comparison result: Match. This is an exported "
            "hierarchy data check, not a screenshot-based visual assessment; see "
            "the Hierarchy Export Row Headers worksheet for the comparison."
        )
        differing_detail = (
            "Compared 3 Base and 3 Compare exported hierarchy row-header paths in "
            "order. 1 row position differs. Row-header comparison result: "
            "Different. This is an exported hierarchy data check, not a "
            "screenshot-based visual assessment; see the Hierarchy Export Row "
            "Headers worksheet for the comparison."
        )
        visual_rows = [
            (
                "01", "Report", "Table", "Table",
                "Hierarchy row-header export comparison (level 5)", "Table",
                matching_detail, "Pass",
            ),
            (
                "02", "Report", "Table", "Table",
                "Hierarchy row-header export comparison (level 5)", "Table",
                differing_detail, "Fail",
            ),
        ]

        rows = _visual_table_rows(visual_rows)

        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][2], "Table")
        self.assertEqual(rows[0][3], "Data with current layout export (level 5)")
        self.assertEqual(rows[0][4], expected)
        self.assertNotIn("Compared 3 Base and 3 Compare", rows[0][4])
        self.assertEqual(rows[0][5], "Pass")
        self.assertEqual(
            rows[1][4],
            f"Expected: {expected}\nObserved: {differing_detail}",
        )
        self.assertEqual(rows[1][5], "Fail")

    def test_docx_keeps_hierarchy_export_evidence_in_separate_row(self):
        filter_rows = [
            ("01", "Report", "Initial", "ALL", "ALL", "Time Period", "", "Pass"),
            ("02", "Report", "Initial", "ALL", "ALL", "Relative Time", "", "Pass"),
            ("03", "Report", "Initial", "ALL", "ALL", "Customer Type", "", "Pass"),
            ("04", "Report", "Initial", "ALL", "ALL", "Retail Representative Type", "", "Pass"),
            ("05", "Report", "Initial", "ALL", "ALL", "Retail Representative", "", "Pass"),
            ("06", "Report", "Initial", "ALL", "ALL", "Facility Segment", "", "Pass"),
        ]
        visual_rows = [(
            "01", "Report", "Table", "Table", "Table column headers", "Table",
            "Captured table headers match.", "Pass",
        )]
        visual_rows.extend([
            (
                f"{level + 1:02d}", "Report", "Table", "Table",
                f"Table column headers (Drill-down level {level})",
                "Table", "Drill-down headers match.", "Pass",
            )
            for level in range(1, 6)
        ])
        visual_rows.append((
            "07", "Report", "Table", "Table",
            "Table column headers (Hierarchy expansion level 5)", "Table",
            "Column headers after hierarchy expansion refresh match.",
            "Pass",
        ))
        visual_rows.append((
            "08", "Report", "Table", "Table",
            "Hierarchy row-header export comparison (level 5)", "Table",
            "Compared 150002 Base and 150002 Compare exported hierarchy row-header "
            "paths in order. 147746 row position(s) differ; 7 Base-only and "
            "7 Compare-only path occurrence(s). Export row-header comparison "
            "result: Different. This is an exported hierarchy data check, not a "
            "screenshot-based visual assessment; see the Hierarchy Export Row "
            "Headers worksheet.",
            "Fail",
        ))
        initial, changes = _filter_state_data(filter_rows)

        rows = _visual_table_rows(
            visual_rows,
            initial=initial,
            changes=changes,
        )

        self.assertEqual(rows[6][0], "07")
        self.assertEqual(rows[6][2], "Table")
        self.assertTrue(rows[6][3].startswith("Hierarchy Expansion - Level 5\n"))
        for filter_name in (
            "Time Period=ALL;",
            "Relative Time=ALL;",
            "Customer Type=ALL;",
            "Retail Representative Type=ALL;",
            "Retail Representative=ALL;",
            "Facility Segment=ALL;",
        ):
            self.assertIn(filter_name, rows[6][3])
        self.assertIn("column headers at hierarchy expansion level 5", rows[6][4])
        self.assertNotIn("Hierarchy Export Row Headers", rows[6][4])
        self.assertEqual(rows[6][5], "Pass")

        self.assertEqual(rows[7][0], "08")
        self.assertEqual(rows[7][2], "Table")
        self.assertEqual(rows[7][3], "Data with current layout export (level 5)")
        self.assertIn("147746 row position(s) differ", rows[7][4])
        self.assertIn(
            "Expected: Exported hierarchy row-header paths should match",
            rows[7][4],
        )
        self.assertIn(
            "not a screenshot-based visual assessment",
            rows[7][4],
        )
        self.assertEqual(rows[7][5], "Fail")
        self.assertEqual(len(rows), 8)

    def test_docx_visual_actions_identify_drilldown_and_hierarchy_capture_states(self):
        filter_rows = [
            ("01", "Report", "Initial", "ALL", "ALL", "Time Period", "", "Pass"),
        ]
        visual_rows = [
            (
                "01", "Report", "Table", "Table",
                "Table column headers (Drill-down level 1)", "Table", "Matched.", "Pass",
            ),
            (
                "02", "Report", "Table", "Table",
                "Table column headers (Hierarchy expansion level 5)", "Table", "Matched.", "Pass",
            ),
        ]
        initial, changes = _filter_state_data(filter_rows)

        report_rows = _visual_table_rows(
            visual_rows,
            initial=initial,
            changes=changes,
        )

        self.assertTrue(report_rows[0][3].startswith("Drill-down - Level 1\n"))
        self.assertTrue(report_rows[1][3].startswith("Hierarchy Expansion - Level 5\n"))

    def test_docx_filter_action_shows_full_state_for_each_filter_row(self):
        filter_rows = [
            ("01", "Report", "Initial", "ALL", "ALL", "Time Period", "Matched.", "Pass"),
            ("02", "Report", "Initial", "Previous Week", "Previous Week", "Relative Time", "Matched.", "Pass"),
            ("03", "Report", "Initial", "ALL", "ALL", "District", "Matched.", "Pass"),
        ]
        initial, changes = _filter_state_data(filter_rows)

        docx_rows = _filter_table_rows(filter_rows, initial, changes)
        expected_action = (
            "Time Period=ALL;\n"
            "Relative Time=Previous Week;\n"
            "District=ALL;"
        )

        self.assertEqual(len(docx_rows), 1)
        self.assertEqual(docx_rows[0][2], expected_action)

    def test_docx_filter_groups_slicer_rows_by_captured_scenario(self):
        filter_rows = [
            ("01", "Report", "Initial", "ALL", "ALL", "Department", "Same state.", "Pass"),
            ("08", "Report", "Initial", "ALL", "ALL", "District", "Different result.", "Fail"),
            ("15", "Report", "Initial", "ALL", "ALL", "Region", "Same state.", "Pass"),
        ]
        initial, changes = _filter_state_data(filter_rows)

        docx_rows = _filter_table_rows(filter_rows, initial, changes)

        self.assertEqual(len(docx_rows), 1)
        self.assertEqual(docx_rows[0][3], "Different result.")
        self.assertEqual(docx_rows[0][4], "Fail")
        self.assertEqual(docx_rows[0][0], "01")

    def test_docx_cumulative_filter_state_creates_one_row_per_capture(self):
        selected_filters = [
            ("Time Period", "ALL"),
            ("Relative Time", "ALL"),
            ("Customer Type", "ALL"),
            ("Retail Representative Type", "DISTRICT MANAGER"),
            ("Retail Representative", "LAURA PEARSON"),
            ("Facility Segment", "UNITED WHOLESALE GROCERS"),
        ]
        detail = (
            "Base Dashboard rendered usable data, while Compare Dashboard did not. "
            "Compare Dashboard: Error fetching data for this visual."
        )
        filter_rows = [
            (
                f"{index:02d}",
                "Report",
                "Filter 3 (cumulative)",
                value,
                value,
                name,
                f"Filter 3 (cumulative) applied '{value}' on both dashboards; {detail}",
                "Fail",
            )
            for index, (name, value) in enumerate(selected_filters, start=1)
        ]
        initial, changes = _filter_state_data(filter_rows)

        docx_rows = _filter_table_rows(filter_rows, initial, changes)

        self.assertEqual(len(docx_rows), 1)
        self.assertEqual(docx_rows[0][1], "Report")
        self.assertIn("Facility Segment=UNITED WHOLESALE GROCERS;", docx_rows[0][2])
        self.assertIn(
            "Filter 3 (cumulative) applied the captured filter state on both dashboards;",
            docx_rows[0][3],
        )
        self.assertEqual(docx_rows[0][3].count("Base Dashboard rendered usable data"), 1)
        self.assertEqual(docx_rows[0][4], "Fail")

    def test_header_check_name_is_separate_from_table_check(self):
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        for dom in (base_dom, compare_dom):
            dom["visuals"] = [{
                "visualTitle": "Sales by Category",
                "visualType": "Unidentified",
                "containsTable": False,
                "containsGrid": False,
                "containsTreeGrid": False,
                "containsSlicer": False,
            }]
            dom["columnHeaders"] = [{
                "role": "columnheader",
                "text": "Category",
                "associatedVisual": "Sales by Category",
            }]

        def analysis_rows():
            return _validation_analysis(
                _result(
                    _tab("Sample page", dom=base_dom),
                    _tab("Sample page", dom=compare_dom),
                )
            )["visual_rows"]

        rows = analysis_rows()
        visual_row = next(row for row in rows if row[5] == "Visual type and presence")
        header_row = next(row for row in rows if row[4] == "Table column headers")
        self.assertEqual(visual_row[2:4], ["Table", "Table"])
        self.assertEqual(header_row[4:6], ["Table column headers", "Table"])

        for dom in (base_dom, compare_dom):
            dom["visuals"][0]["containsHierarchicalRows"] = True
            dom["rowHeaders"] = [{
                "role": "rowheader",
                "text": "Department",
                "associatedVisual": "Sales by Category",
            }]
        rows = analysis_rows()
        visual_row = next(row for row in rows if row[5] == "Visual type and presence")
        header_row = next(row for row in rows if row[4] == "Table column headers")
        self.assertEqual(visual_row[2:4], ["Table", "Table"])
        self.assertEqual(header_row[4:6], ["Table column headers", "Table"])

    def test_requested_row_headers_are_compared_as_separate_data_evidence(self):
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        base_dom["rowHeaders"] = [
            {"role": "rowheader", "text": "Department"},
            {"role": "rowheader", "text": "Category"},
        ]
        compare_dom["rowHeaders"] = [
            {"role": "rowheader", "text": "Department"},
            {"role": "rowheader", "text": "Category"},
        ]

        result = _result(
            _tab("Sample page", dom=base_dom),
            _tab("Sample page", dom=compare_dom),
        )
        result["requirements"] = ["rowHeaders"]
        analysis = _validation_analysis(result)
        comparison = compare_reports(result)

        self.assertFalse(any(
            "row header" in str(row[4]).casefold()
            for row in analysis["visual_rows"]
        ))
        comparison_row = next(
            row for row in comparison["row_header_comparisons"]
            if row["capture_state"] == "final capture"
        )
        self.assertEqual(comparison_row["data_comparison"], "Match")
        self.assertEqual(comparison_row["base_row_headers"], ["Department", "Category"])

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, comparison, workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                excel_row = next(
                    row for row in workbook["Hierarchy Row Header Comparison"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                    if row[1] == "final capture"
                )
            finally:
                workbook.close()
        self.assertEqual(excel_row[12], "Match")
        self.assertIn("Department", excel_row[10])

    def test_final_current_layout_exports_are_compared_and_archived_separately(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            run_directory = Path(temporary_directory)
            base_relative = (
                "screenshots/dashboard-0/tab-0/hierarchy-final-current-layout.xlsx"
            )
            compare_relative = (
                "screenshots/dashboard-1/tab-0/hierarchy-final-current-layout.xlsx"
            )
            export_rows = [
                ["Department", "Count"],
                ["North", 2],
                ["South", 1],
            ]
            _write_export_workbook(run_directory / base_relative, export_rows)
            _write_export_workbook(run_directory / compare_relative, export_rows)
            result = _result(
                _hierarchy_export_tab("Hierarchy page", base_relative),
                _hierarchy_export_tab("Hierarchy page", compare_relative),
            )
            result["savedRun"] = {
                "runId": "2026-11-24T05-35-25-343Z",
                "directory": str(run_directory),
                "files": [],
            }

            comparison = compare_reports(result)
            export_comparison = comparison["hierarchy_export_comparisons"][0]
            self.assertEqual(export_comparison["data_comparison"], "Match")
            self.assertEqual(export_comparison["base_final_level"], 7)
            self.assertEqual(export_comparison["compare_final_level"], 7)
            self.assertEqual(export_comparison["base_rows"], 3)
            self.assertEqual(export_comparison["base_columns"], 2)

            result = write_report_artifacts(result)
            self.assertIn("hierarchy_data_exports.zip", result["savedRun"]["files"])
            with ZipFile(run_directory / "hierarchy_data_exports.zip") as archive:
                self.assertEqual(
                    set(archive.namelist()),
                    {base_relative, compare_relative},
                )

            workbook = load_workbook(
                run_directory / "visual_differences_report.xlsx",
                read_only=True,
                data_only=True,
            )
            try:
                export_row = next(
                    workbook["Hierarchy Export Comparison"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                )
            finally:
                workbook.close()
            self.assertEqual(export_row[2], 7)
            self.assertEqual(export_row[3], 7)
            self.assertEqual(export_row[17], "Match")

    def test_exported_hierarchy_row_headers_are_compared_separately_from_measures(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            run_directory = Path(temporary_directory)
            base_relative = "screenshots/dashboard-0/tab-0/hierarchy.xlsx"
            compare_relative = "screenshots/dashboard-1/tab-0/hierarchy.xlsx"
            _write_export_workbook(
                run_directory / base_relative,
                [
                    ["Customer", "Customer Nbr", "Bill To City", "Credit Amt", "Units"],
                    ["Acme", 100, "Seattle", 10, 2],
                    ["Acme", 100, "Tacoma", 5, 1],
                    ["Total", None, None, 15, 3],
                ],
            )
            _write_export_workbook(
                run_directory / compare_relative,
                [
                    ["Customer", "Customer Nbr", "Bill To City", "Credit Amt", "Units"],
                    ["Acme", 100, "Seattle", 11, 2],
                    ["Acme", 100, "Tacoma", 7, 1],
                    ["Total", None, None, 18, 3],
                ],
            )
            result = _result(
                _hierarchy_export_tab("Hierarchy page", base_relative),
                _hierarchy_export_tab("Hierarchy page", compare_relative),
            )
            result["savedRun"] = {"directory": str(run_directory)}

            comparison = compare_reports(result)
            export_comparison = comparison["hierarchy_export_comparisons"][0]
            row_header_comparison = export_comparison["row_header_comparison"]
            self.assertEqual(export_comparison["data_comparison"], "Different")
            self.assertEqual(row_header_comparison["data_comparison"], "Match")
            self.assertEqual(
                row_header_comparison["base_fields"],
                ["Customer", "Customer Nbr", "Bill To City"],
            )
            self.assertEqual(row_header_comparison["base_path_count"], 3)
            self.assertEqual(row_header_comparison["base_only_path_count"], 0)
            self.assertEqual(row_header_comparison["compare_only_path_count"], 0)
            self.assertTrue(row_header_comparison["row_order_matches"])

            with tempfile.TemporaryDirectory() as report_directory:
                workbook_path = Path(report_directory) / "report.xlsx"
                _write_xlsx(result, comparison, workbook_path)
                workbook = load_workbook(
                    workbook_path,
                    read_only=True,
                    data_only=True,
                )
                try:
                    row_header_row = next(
                        workbook["Hierarchy Export Row Headers"].iter_rows(
                            min_row=2,
                            values_only=True,
                        )
                    )
                    visual_export_rows = [
                        row
                        for row in workbook["Visual & Functional Validation"].iter_rows(
                            min_row=2,
                            values_only=True,
                        )
                        if str(row[4]).startswith(
                            "Hierarchy row-header export comparison"
                        )
                    ]
                finally:
                    workbook.close()
            self.assertEqual(row_header_row[7], "Customer; Customer Nbr; Bill To City")
            self.assertEqual(row_header_row[9], 3)
            self.assertEqual(row_header_row[15], "Match")
            self.assertIn("Seattle", row_header_row[16])
            self.assertEqual(len(visual_export_rows), 1)
            self.assertEqual(visual_export_rows[0][2], "Table")
            self.assertEqual(visual_export_rows[0][3], "Table")
            self.assertEqual(
                visual_export_rows[0][4],
                "Hierarchy row-header export comparison (level 7)",
            )
            self.assertEqual(visual_export_rows[0][5], "Table")
            self.assertEqual(visual_export_rows[0][7], "Pass")
            self.assertEqual(
                row_header_comparison["data_comparison"],
                "Match",
            )
            self.assertIn("row-header comparison result: Match", visual_export_rows[0][6])
            self.assertIn(
                "not a screenshot-based visual assessment",
                visual_export_rows[0][6],
            )

    def test_hierarchy_export_evidence_is_inserted_after_final_expansion_row(self):
        visual_rows = [[
            "01", "Report", "Table", "Table", "Table column headers",
            "Table", "Captured table headers match.", "Pass",
        ]]
        visual_rows.extend([
            [
                f"{level + 1:02d}", "Report", "Table", "Table",
                f"Table column headers (Drill-down level {level})",
                "Table", "Drill-down headers match.", "Pass",
            ]
            for level in range(1, 6)
        ])
        visual_rows.append([
            "07", "Report", "Table", "Table",
            "Table column headers (Hierarchy expansion level 5)",
            "Table", "Column headers after hierarchy expansion refresh match.",
            "Pass",
        ])
        visual_rows.append([
            "08", "Report", "Table", "Table",
            "Sales Detail", "Rendering after Filter 1",
            "Both dashboards rendered usable data.", "Pass",
        ])
        export_rows = [[
            "99", "Report", "Table", "Table",
            "Hierarchy row-header export comparison (level 5)", "Table",
            "Compared 150002 Base and 150002 Compare exported hierarchy row-header "
            "paths in order. 147746 row position(s) differ; 7 Base-only and "
            "7 Compare-only path occurrence(s). Export row-header comparison "
            "result: Different. This is an exported hierarchy data check, not a "
            "screenshot-based visual assessment.",
            "Fail",
        ]]

        rows = _insert_hierarchy_export_observations(visual_rows, export_rows)

        self.assertEqual(len(rows), len(visual_rows) + 1)
        self.assertEqual(rows[6][0], "07")
        self.assertEqual(
            rows[6][4],
            "Table column headers (Hierarchy expansion level 5)",
        )
        self.assertEqual(rows[6][7], "Pass")
        self.assertNotIn("Hierarchy export row-header data evidence:", rows[6][6])
        self.assertEqual(rows[7][0], "08")
        self.assertEqual(
            rows[7][2:6],
            [
                "Table",
                "Table",
                "Hierarchy row-header export comparison (level 5)",
                "Table",
            ],
        )
        self.assertIn("147746 row position(s) differ", rows[7][6])
        self.assertEqual(rows[7][7], "Fail")
        self.assertEqual(rows[8][0], "09")
        self.assertTrue(rows[8][5].startswith("Rendering after "))

    def test_exported_hierarchy_row_header_differences_are_case_sensitive(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            run_directory = Path(temporary_directory)
            base_relative = "screenshots/dashboard-0/tab-0/hierarchy.xlsx"
            compare_relative = "screenshots/dashboard-1/tab-0/hierarchy.xlsx"
            _write_export_workbook(
                run_directory / base_relative,
                [["Customer", "City", "Sales"], ["Acme", "Seattle", 10]],
            )
            _write_export_workbook(
                run_directory / compare_relative,
                [["Customer", "City", "Sales"], ["Acme", "seattle", 10]],
            )
            result = _result(
                _hierarchy_export_tab("Hierarchy page", base_relative),
                _hierarchy_export_tab("Hierarchy page", compare_relative),
            )
            result["savedRun"] = {"directory": str(run_directory)}

            report_comparison = compare_reports(result)
            comparison = report_comparison["hierarchy_export_comparisons"][0]
            row_header_comparison = comparison["row_header_comparison"]
            baseline_analysis = _validation_analysis(result)
            baseline_results = baseline_analysis["check_results"]
            baseline_visual_failures = sum(
                row[7] == "Fail" for row in baseline_analysis["visual_rows"]
            )
            self.assertEqual(row_header_comparison["data_comparison"], "Different")
            self.assertEqual(row_header_comparison["different_row_positions"], 1)
            self.assertEqual(row_header_comparison["base_only_path_count"], 1)
            self.assertEqual(row_header_comparison["compare_only_path_count"], 1)
            self.assertFalse(row_header_comparison["row_order_matches"])
            self.assertIn("Seattle", row_header_comparison["difference_examples"][0])
            self.assertIn("seattle", row_header_comparison["difference_examples"][0])

            with tempfile.TemporaryDirectory() as report_directory:
                workbook_path = Path(report_directory) / "report.xlsx"
                _write_xlsx(result, report_comparison, workbook_path)
                workbook = load_workbook(
                    workbook_path,
                    read_only=True,
                    data_only=True,
                )
                try:
                    visual_export_rows = [
                        row for row in workbook["Visual & Functional Validation"].iter_rows(
                            min_row=2,
                            values_only=True,
                        )
                        if str(row[4]).startswith(
                            "Hierarchy row-header export comparison"
                        )
                    ]
                    hierarchy_row_header_rows = list(
                        workbook["Hierarchy Export Row Headers"].iter_rows(
                            min_row=2,
                            values_only=True,
                        )
                    )
                    summary = {
                        row[0]: row[1]
                        for row in workbook["Visual Differences Summary"].iter_rows(
                            min_row=2,
                            values_only=True,
                        )
                    }
                finally:
                    workbook.close()
            self.assertEqual(len(visual_export_rows), 1)
            self.assertEqual(visual_export_rows[0][2], "Table")
            self.assertEqual(visual_export_rows[0][3], "Table")
            self.assertEqual(
                visual_export_rows[0][4],
                "Hierarchy row-header export comparison (level 7)",
            )
            self.assertEqual(visual_export_rows[0][5], "Table")
            self.assertEqual(visual_export_rows[0][7], "Fail")
            self.assertIn(
                "row-header comparison result: Different",
                visual_export_rows[0][6],
            )
            self.assertIn(
                "not a screenshot-based visual assessment",
                visual_export_rows[0][6],
            )
            self.assertTrue(any(
                row[15] == "Different"
                and row_header_comparison["detail"] in row[19]
                for row in hierarchy_row_header_rows
            ))
            self.assertEqual(
                summary["Total filter, visual, and export checks"],
                len(baseline_results) + 1,
            )
            self.assertEqual(summary["Pass"], baseline_results.count("Pass"))
            self.assertEqual(
                summary["Unable to Verify"],
                baseline_results.count("Unable to Verify"),
            )
            self.assertEqual(
                summary["Fail"],
                baseline_results.count("Fail") + 1,
            )
            self.assertEqual(
                summary["Confirmed visual mismatches"],
                baseline_visual_failures,
            )
            self.assertEqual(summary["Overall validation result"], "Fail")

    def test_exported_hierarchy_row_headers_are_unverified_without_label_evidence(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            run_directory = Path(temporary_directory)
            base_relative = "screenshots/dashboard-0/tab-0/hierarchy.xlsx"
            compare_relative = "screenshots/dashboard-1/tab-0/hierarchy.xlsx"
            rows = [["Code", "Amount"], [100, 25], [200, 50]]
            _write_export_workbook(run_directory / base_relative, rows)
            _write_export_workbook(run_directory / compare_relative, rows)
            result = _result(
                _hierarchy_export_tab("Hierarchy page", base_relative),
                _hierarchy_export_tab("Hierarchy page", compare_relative),
            )
            result["savedRun"] = {"directory": str(run_directory)}

            comparison = compare_reports(result)["hierarchy_export_comparisons"][0]

            self.assertEqual(
                comparison["row_header_comparison"]["data_comparison"],
                "Unable to Verify",
            )
            self.assertIn(
                "No nonnumeric row-label values",
                comparison["row_header_comparison"]["detail"],
            )

    def test_hierarchy_export_row_is_skipped_when_a_dashboard_has_no_final_level(self):
        def no_level_tab():
            tab = _tab("LTMO")
            tab["scenarioExecution"] = {
                "workflowPhases": ["hierarchyExpansion"],
                "stateSnapshots": [],
            }
            return tab

        both_unavailable = _result(no_level_tab(), no_level_tab())
        comparison = compare_reports(both_unavailable)
        self.assertEqual(comparison["hierarchy_export_comparisons"], [])

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(both_unavailable, comparison, workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                visual_rows = list(
                    workbook["Visual & Functional Validation"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                )
            finally:
                workbook.close()
        self.assertFalse(any(
            str(row[4] or "").startswith(
                "Hierarchy row-header export comparison"
            )
            for row in visual_rows
        ))

        one_unavailable = _result(
            no_level_tab(),
            _hierarchy_export_tab("LTMO", None, final_level=5),
        )
        self.assertEqual(
            compare_reports(one_unavailable)["hierarchy_export_comparisons"],
            [],
        )

    def test_current_layout_export_differences_remain_separate_from_visual_status(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            run_directory = Path(temporary_directory)
            base_relative = "screenshots/dashboard-0/tab-0/current-layout.xlsx"
            compare_relative = "screenshots/dashboard-1/tab-0/current-layout.xlsx"
            _write_export_workbook(
                run_directory / base_relative,
                [["Department", "Count"], ["North", 2]],
            )
            _write_export_workbook(
                run_directory / compare_relative,
                [["Department", "Count"], ["North", 3]],
            )
            result = _result(
                _hierarchy_export_tab("Hierarchy page", base_relative),
                _hierarchy_export_tab("Hierarchy page", compare_relative),
            )
            result["savedRun"] = {"directory": str(run_directory)}

            comparison = compare_reports(result)
            export_comparison = comparison["hierarchy_export_comparisons"][0]
            self.assertEqual(export_comparison["data_comparison"], "Different")
            self.assertEqual(export_comparison["different_cells"], 1)
            self.assertEqual(
                export_comparison["difference_locations"],
                ["Current Layout!B2"],
            )
            self.assertEqual(
                comparison["status"],
                compare_reports(_result(_tab("Hierarchy page"), _tab("Hierarchy page")))["status"],
            )

            result["reports"][1]["tabs"][0]["scenarioExecution"]["stateSnapshots"][0][
                "dataExport"
            ]["status"] = "unavailable"
            unavailable = compare_reports(result)["hierarchy_export_comparisons"][0]
            self.assertEqual(unavailable["data_comparison"], "Unable to Verify")

            result["reports"][1]["tabs"][0]["scenarioExecution"]["stateSnapshots"][0][
                "dataExport"
            ]["status"] = "exported"
            result["reports"][1]["tabs"][0]["scenarioExecution"]["stateSnapshots"][0][
                "dataExport"
            ]["finalLevel"] = 8
            result["reports"][1]["tabs"][0]["scenarioExecution"]["stateSnapshots"][0][
                "state"
            ] = "workflow-hierarchy_expansion-8"
            misaligned = compare_reports(result)["hierarchy_export_comparisons"][0]
            self.assertEqual(misaligned["data_comparison"], "Unable to Verify")
            self.assertEqual(misaligned["base_final_level"], 7)
            self.assertEqual(misaligned["compare_final_level"], 8)
            self.assertEqual(
                misaligned["row_header_comparison"]["data_comparison"],
                "Unable to Verify",
            )

    def test_dashboard_text_comparison_is_case_sensitive(self):
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        base_dom["columnHeaders"] = [{"role": "columnheader", "text": "Customer Name"}]
        compare_dom["columnHeaders"] = [{"role": "columnheader", "text": "customer name"}]
        base_dom["rowHeaders"] = [{"role": "rowheader", "text": "North Region"}]
        compare_dom["rowHeaders"] = [{"role": "rowheader", "text": "north region"}]
        base_dom["filters"] = [{
            "role": "",
            "className": "slicerContainer",
            "filterName": "Region",
            "selection": "North",
        }]
        compare_dom["filters"] = [{
            "role": "",
            "className": "slicerContainer",
            "filterName": "Region",
            "selection": "north",
        }]

        result = _result(
            _tab("Sample page", dom=base_dom),
            _tab("Sample page", dom=compare_dom),
        )
        result["requirements"] = ["rowHeaders", "filters"]
        analysis = _validation_analysis(result)

        header_row = next(
            row for row in analysis["visual_rows"]
            if row[4] == "Table column headers"
        )
        filter_row = next(row for row in analysis["filter_rows"] if row[2] == "Initial")
        self.assertEqual(header_row[7], "Fail")
        self.assertEqual(filter_row[7], "Fail")
        self.assertEqual(
            compare_reports(result)["row_header_comparisons"][0]["data_comparison"],
            "Different",
        )

    def test_initial_filter_name_case_difference_fails(self):
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        base_dom["filters"] = [{
            "role": "",
            "className": "slicerContainer",
            "filterName": "Region",
            "selection": "North",
        }]
        compare_dom["filters"] = [{
            "role": "",
            "className": "slicerContainer",
            "filterName": "region",
            "selection": "North",
        }]

        analysis = _validation_analysis(
            _result(
                _tab("Sample page", dom=base_dom),
                _tab("Sample page", dom=compare_dom),
            )
        )

        self.assertEqual(len(analysis["filter_rows"]), 1)
        self.assertEqual(analysis["filter_rows"][0][-1], "Fail")
        self.assertIn("Filter names differ", analysis["filter_rows"][0][-2])

    def test_workflow_filter_value_case_difference_fails(self):
        base_tab = _tab("Sample page")
        compare_tab = _tab("Sample page")
        for tab, selection in ((base_tab, "North"), (compare_tab, "north")):
            tab["scenarioExecution"] = {
                "workflowEvidence": [{
                    "scenarioName": "Filter 1 only",
                    "selectedFilters": [{"name": "Facility", "value": "North"}],
                    "executionStatus": "completed",
                }],
                "stateSnapshots": [{
                    "state": "workflow-filter-1-only",
                    "dom": {
                        "filters": [{
                            "role": "combobox",
                            "ariaLabel": "Facility",
                            "filterName": "Facility",
                            "selection": selection,
                        }],
                    },
                }],
            }

        analysis = _validation_analysis(_result(base_tab, compare_tab))
        workflow_row = next(
            row for row in analysis["filter_rows"] if row[2] == "Filter 1"
        )

        self.assertEqual(workflow_row[-1], "Fail")

    def test_row_header_feature_counts_use_final_workflow_state(self):
        row_headers = [
            {"role": "rowheader", "text": ""},
            {"role": "rowheader", "text": "IPLH - Core Store"},
        ]
        tabs = [_tab("Report"), _tab("Report")]
        for tab in tabs:
            tab["dom"] = {"rowHeaders": row_headers}
            tab["scenarioExecution"] = {
                "stateSnapshots": [
                    {"state": "initial", "dom": {}},
                    {
                        "state": "workflow-final-interaction-state",
                        "dom": {"rowHeaders": row_headers},
                    },
                ],
            }

        comparison = compare_reports(_result(*tabs))
        row_header_feature = next(
            feature
            for feature in comparison["tabs"][0]["features"]
            if feature["feature"] == "rowHeaders"
        )

        self.assertEqual(row_header_feature["base_count"], 1)
        self.assertEqual(row_header_feature["compare_count"], 1)
        self.assertEqual(row_header_feature["result"], "Pass")

    def test_matching_headers_pass_when_horizontal_scroll_capture_is_incomplete(self):
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        base_dom["columnHeaderScroll"]["complete"] = False
        compare_dom["columnHeaderScroll"]["complete"] = False

        analysis = _validation_analysis(
            _result(_tab("Sample page", dom=base_dom), _tab("Sample page", dom=compare_dom))
        )

        header_rows = [
            row for row in analysis["visual_rows"]
            if row[4] == "Table column headers"
        ]
        self.assertEqual(len(header_rows), 1)
        self.assertEqual(header_rows[0][7], "Pass")
        self.assertIn("Base Dashboard end:", header_rows[0][6])
        self.assertIn("Compare Dashboard end:", header_rows[0][6])
        self.assertIn("Full horizontal scroll", header_rows[0][6])
        self.assertIn("result applies to the captured headers", header_rows[0][6])

    def test_partial_page_capture_reports_concise_header_mismatch_from_complete_evidence(self):
        base_headers = [
            "Row Selection",
            "MASTER_VENDOR",
            "PRODUCT_GRP",
            "PROD_GROUP_DESC",
            "PRODUCT_SUB_GRP",
            "PROD_SUBGROUP_DESC",
            "BRAND",
            "SN_PVTLBL",
            "UNIQUE ID",
            "UNIQUE ID2",
            "DC",
            "STOCK_DC",
            "DC_NAME",
            "WHOLESALE_DEPT_ID",
            "WHOLESALE_DEPT_DESC",
            "WAREHOUSE_CODE",
            "CATEGORY_MANAGER",
            "BUYER",
            "BUYER_NBR",
            "VENDOR_NAME",
            "MASTER_PACK",
            "STORE_PACK_CASE",
            "RETAIL_PACK",
            "ITEM_SIZE",
            "ITEM_SIZE_UOM",
            "ITEM_NBR",
            "DESCRIPTION",
            "UPC_CASE",
            "UPC_UNIT",
            "PURCH_STATUS",
            "BILLING_STATUS",
            "AVAILABILITY_CODE",
            "Availibility Description",
            "RE_AVAILABITY_DATE",
            "LIST_COST",
            "TOTAL_ON_HAND",
            "ON_ORDER_TOTAL",
            "Inbound Outs By UPC",
            "Total On Hand By UPC",
            "RESERVE_COMMITTED",
            "RESERVE_UNCOMMITTED",
            "STORAGE_COMMITTED",
            "STORAGE_UNCOMMITTED",
            "CASES_PER_WEEK",
            "ORDER_POINT",
            "VENDOR_TIE",
            "VENDOR_TIER",
            "WHSE_TIE",
            "WHSE_TIER",
            "OrderRestrict",
            "ORDER_RESTRICT_QTY",
            "LAST_RECEIVED_DATE",
            "LAST_SHIPPED_DT",
            "LTMO FLG",
        ]
        compare_headers = [
            "Row Selection",
            "MASTER_VENDOR",
            "PRODUCT_GRP",
            "PROD_GROUP_DESC",
            "PRODUCT_SUB_GRP",
            "PROD_SUBGROUP_DESC",
            "BRAND",
            "SN_PvtLbl",
            "UNIQUE_ID",
            "UNIQUE_ID2",
            "DC",
            "Stock_DC",
            "DC_NAME",
            "WHOLESALE_DEPT_ID",
            "WHOLESALE_DEPT_DESC",
            "WAREHOUSE_CODE",
            "CATEGORY_MANAGER",
            "Buyer",
            "BUYER_NBR",
            "VENDOR_NAME",
            "MASTER_PACK",
            "STORE_PACK_CASE",
            "RETAIL_PACK",
            "ITEM_SIZE",
            "ITEM_SIZE_UOM",
            "ITEM_NBR",
            "Description",
            "UPC_CASE",
            "UPC_UNIT",
            "PURCH_STATUS",
            "BILLING_STATUS",
            "AVAILABILITY_CODE",
            "Availibility_Description",
            "RE_AVAILABITY_DATE",
            "LIST_COST",
            "TOTAL_ON_HAND",
            "ON_ORDER_TOTAL",
            "Inbound Outs By UPC",
            "RESERVE_COMMITTED",
            "RESERVE_UNCOMMITTED",
            "STORAGE_COMMITTED",
            "STORAGE_UNCOMMITTED",
            "CASES_PER_WEEK",
            "ORDER_POINT",
            "VENDOR_TIE",
            "VENDOR_TIER",
            "WHSE_TIE",
            "WHSE_TIER",
            "OrderRestrict",
            "ORDER_RESTRICT_QTY",
            "LAST_RECEIVED_DATE",
            "LAST_SHIPPED_DT",
            "LTMO FLG",
            "Total On Hand By UPC",
        ]
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        base_dom["columnHeaders"] = [
            {"role": "columnheader", "text": header}
            for header in base_headers
        ]
        compare_dom["columnHeaders"] = [
            {"role": "columnheader", "text": header}
            for header in compare_headers
        ]
        base_dom["columnHeaderScroll"] = {"complete": True}
        compare_dom["columnHeaderScroll"] = {"complete": True}
        result = _result(
            _tab("Sample page", status="partial", dom=base_dom),
            _tab("Sample page", status="partial", dom=compare_dom),
        )

        analysis = _validation_analysis(result)
        header_row = next(
            row for row in analysis["visual_rows"]
            if row[4] == "Table column headers"
        )

        self.assertEqual(header_row[7], "Fail")
        self.assertIn("7 header labels differ in case or separator formatting", header_row[6])
        self.assertIn(
            "Base 'SN_PVTLBL' vs Compare 'SN_PvtLbl'",
            header_row[6],
        )
        self.assertIn(
            "Base 'UNIQUE ID' vs Compare 'UNIQUE_ID'",
            header_row[6],
        )
        self.assertIn(
            "Column order differs: Base 'Total On Hand By UPC' is column 39, "
            "while Compare places it at column 54",
            header_row[6],
        )
        self.assertIn("; 5 more)", header_row[6])
        self.assertNotIn("MASTER_VENDOR", header_row[6])
        self.assertNotIn("Header comparison failed because", header_row[6])

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                excel_header_row = next(
                    row for row in workbook["Visual & Functional Validation"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                    if row[4] == "Table column headers"
                )
            finally:
                workbook.close()

        self.assertEqual(excel_header_row[6], header_row[6])
        self.assertEqual(excel_header_row[7], "Fail")

    def test_header_mismatch_is_unverified_when_horizontal_scroll_is_incomplete(self):
        base_dom = _dom_with_record("base")
        compare_dom = _dom_with_record("compare")
        base_dom["columnHeaders"] = [
            {"role": "columnheader", "text": "Customer"}
        ]
        compare_dom["columnHeaders"] = [
            {"role": "columnheader", "text": "Customer"},
            {"role": "columnheader", "text": "Region"},
        ]
        base_dom["columnHeaderScroll"] = {"complete": True}
        compare_dom["columnHeaderScroll"] = {"complete": False}

        analysis = _validation_analysis(
            _result(
                _tab("Sample page", dom=base_dom),
                _tab("Sample page", dom=compare_dom),
            )
        )
        header_row = next(
            row for row in analysis["visual_rows"]
            if row[4] == "Table column headers"
        )

        self.assertEqual(header_row[7], "Unable to Verify")
        self.assertIn(
            "complete horizontal-scroll evidence is missing on Compare Dashboard",
            header_row[6],
        )
        self.assertNotIn("Region", header_row[6])

    def test_final_capture_headers_are_used_instead_of_initial_snapshot(self):
        initial_headers = [
            "Row Selection",
            "Facility Nbr Desc",
            "Purchase Status",
            "Item Nbr",
            "Item Nbr HS",
            "Item",
            "UPC Case",
            "UPC Unit",
            "MDSE Dept",
            "MDSE Dept Group",
            "MDSE Group",
        ]
        final_headers = [
            *initial_headers,
            "MDSE Category",
            "Master Vendor",
            "Last Received Date",
            "Last Shipped Date",
            "Cases per week",
            "Inventory Total",
            "Reserve Committed",
            "Weeks of Supply",
            "On Order Total",
        ]
        tabs = [_tab("Sample page"), _tab("Sample page")]
        for tab in tabs:
            tab["dom"] = {
                "columnHeaders": [
                    {"role": "columnheader", "ariaColIndex": str(index), "text": value}
                    for index, value in enumerate(final_headers, start=1)
                ],
                "columnHeaderScroll": {"complete": True, "mergedHeaderCount": 20},
            }
            tab["scenarioExecution"] = {
                "stateSnapshots": [{
                    "state": "initial",
                    "dom": {
                        "columnHeaders": [
                            {"role": "columnheader", "text": value}
                            for value in initial_headers
                        ],
                    },
                }],
            }

        analysis = _validation_analysis(_result(*tabs))
        header_row = next(
            row for row in analysis["visual_rows"]
            if row[4] == "Table column headers"
        )

        self.assertEqual(header_row[2:6], [
            "Table",
            "Table",
            "Table column headers",
            "Table",
        ])
        self.assertEqual(header_row[7], "Pass")
        self.assertIn("20 unique headers", header_row[6])
        self.assertIn("On Order Total", header_row[6])
        self.assertNotIn("Full horizontal scroll", header_row[6])

    def test_final_capture_header_difference_is_not_hidden_by_initial_match(self):
        initial_headers = ["TY", "LY", "Change", "Row Selection"]
        tabs = [_tab("Sample page"), _tab("Sample page")]
        for tab, final_headers in zip(
            tabs,
            (
                initial_headers,
                ["TY", "LY", "Change", "Different Header"],
            ),
        ):
            tab["dom"] = {
                "columnHeaders": [
                    {"role": "columnheader", "text": value}
                    for value in final_headers
                ],
                "columnHeaderScroll": {"complete": True},
            }
            tab["scenarioExecution"] = {
                "stateSnapshots": [{
                    "state": "initial",
                    "dom": {
                        "columnHeaders": [
                            {"role": "columnheader", "text": value}
                            for value in initial_headers
                        ],
                    },
                }],
            }

        analysis = _validation_analysis(_result(*tabs))
        header_row = next(
            row for row in analysis["visual_rows"]
            if row[4] == "Table column headers"
        )

        self.assertEqual(header_row[7], "Fail")
        self.assertIn("Different Header", header_row[6])

    def test_matching_captured_hierarchy_headers_pass_with_partial_workflow(self):
        matching_row_headers = ["Department", "Category"]
        matching_column_headers = ["Revenue", "Units"]
        tabs = [_tab("Hierarchy page", status="partial"), _tab("Hierarchy page", status="partial")]
        for tab in tabs:
            tab["dom"] = {
                "columnHeaders": [
                    {"role": "columnheader", "text": value}
                    for value in matching_column_headers
                ],
                "rowHeaders": matching_row_headers,
                "columnHeaderScroll": {"complete": False},
            }
            tab["scenarioExecution"] = {
                "stateSnapshots": [
                    {
                        "state": "initial",
                        "dom": {
                            "columnHeaders": [
                                {"role": "columnheader", "text": value}
                                for value in matching_column_headers
                            ],
                            "columnHeaderScroll": {"complete": False},
                        },
                    },
                    {
                        "state": "workflow-hierarchy_expansion-1",
                        "dom": {
                            "rowHeaders": matching_row_headers,
                            "columnHeaders": [
                                {"role": "columnheader", "text": value}
                                for value in matching_column_headers
                            ],
                        },
                    },
                    {
                        "state": "workflow-final-interaction-state",
                        "dom": {"rowHeaders": matching_row_headers},
                    },
                ],
            }

        analysis = _validation_analysis(_result(*tabs))
        rows_by_check = {row[4]: row for row in analysis["visual_rows"]}

        self.assertEqual(rows_by_check["Table column headers"][7], "Pass")
        self.assertEqual(
            rows_by_check["Table column headers (Hierarchy expansion level 1)"][7],
            "Pass",
        )
        self.assertFalse(any(
            "row header" in str(row[4]).casefold()
            for row in analysis["visual_rows"]
        ))
        expansion_comparison = next(
            row for row in compare_reports(_result(*tabs))["row_header_comparisons"]
            if row["capture_state"] == "workflow-hierarchy_expansion-1"
        )
        self.assertEqual(expansion_comparison["data_comparison"], "Match")

    def test_final_expansion_row_headers_are_compared_separately(self):
        base_tab = _tab("Hierarchy page")
        compare_tab = _tab("Hierarchy page")
        base_tab["scenarioExecution"] = {
            "stateSnapshots": [
                {
                    "state": "workflow-hierarchy_expansion-2",
                    "visualName": "Sales matrix",
                    "screenshot": {"path": "base-level-2.png"},
                    "dom": {"rowHeaders": ["Department"]},
                },
                {
                    "state": "workflow-final-interaction-state",
                    "dom": {"rowHeaders": ["Department", "Category"]},
                },
            ],
        }
        compare_tab["scenarioExecution"] = {
            "stateSnapshots": [
                {
                    "state": "workflow-hierarchy_expansion-2",
                    "visualName": "Sales matrix",
                    "screenshot": {"path": "compare-level-2.png"},
                    "dom": {"rowHeaders": ["Department", "Category"]},
                },
                {
                    "state": "workflow-final-interaction-state",
                    "dom": {"rowHeaders": ["Department", "Category"]},
                },
            ],
        }

        result = _result(base_tab, compare_tab)
        comparison = compare_reports(result)
        by_state = {
            row["capture_state"]: row["data_comparison"]
            for row in comparison["row_header_comparisons"]
        }
        self.assertEqual(by_state["workflow-hierarchy_expansion-2"], "Different")
        self.assertEqual(by_state["workflow-final-interaction-state"], "Match")
        self.assertFalse(any(
            "row header" in str(row[4]).casefold()
            for row in _validation_analysis(result)["visual_rows"]
        ))

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "report.xlsx"
            _write_xlsx(result, comparison, workbook_path)
            workbook = load_workbook(workbook_path, read_only=True, data_only=True)
            try:
                expansion_rows = {
                    row[1]: row
                    for row in workbook["Hierarchy Row Header Comparison"].iter_rows(
                        min_row=2,
                        values_only=True,
                    )
                    if row[2] == "Hierarchy expansion"
                }
            finally:
                workbook.close()
        self.assertEqual(
            set(expansion_rows),
            {"workflow-hierarchy_expansion-2"},
        )
        self.assertEqual(expansion_rows["workflow-hierarchy_expansion-2"][3], 2)
        self.assertEqual(expansion_rows["workflow-hierarchy_expansion-2"][12], "Different")
        self.assertEqual(expansion_rows["workflow-hierarchy_expansion-2"][10], "Department")
        self.assertEqual(expansion_rows["workflow-hierarchy_expansion-2"][4], "Sales matrix")
        self.assertEqual(
            expansion_rows["workflow-hierarchy_expansion-2"][14],
            "compare-level-2.png",
        )

    def test_row_header_check_is_skipped_when_labels_are_empty_on_both_dashboards(self):
        base_tab = _tab("Hierarchy page")
        compare_tab = _tab("Hierarchy page")
        for tab in (base_tab, compare_tab):
            tab["scenarioExecution"] = {
                "stateSnapshots": [{
                    "state": "workflow-final-interaction-state",
                    "dom": {"rowHeaders": []},
                }],
            }

        analysis = _validation_analysis(_result(base_tab, compare_tab))

        self.assertFalse(any(
            row[4] == "Hierarchy row headers"
            for row in analysis["visual_rows"]
        ))

    def test_empty_final_row_headers_fall_back_to_initial_discovery(self):
        base_tab = _tab("Hierarchy page")
        compare_tab = _tab("Hierarchy page")
        for tab in (base_tab, compare_tab):
            tab["dom"] = {"rowHeaders": []}
            tab["scenarioExecution"] = {
                "stateSnapshots": [
                    {
                        "state": "initial",
                        "dom": {"rowHeaders": ["Customer", "Customer Nbr"]},
                    },
                    {
                        "state": "workflow-final-interaction-state",
                        "dom": {"rowHeaders": []},
                    },
                ],
            }

        result = _result(base_tab, compare_tab)
        comparison_by_state = {
            row["capture_state"]: row["data_comparison"]
            for row in compare_reports(result)["row_header_comparisons"]
        }
        self.assertEqual(comparison_by_state["initial"], "Match")
        self.assertEqual(
            comparison_by_state["workflow-final-interaction-state"],
            "Unable to Verify",
        )
        self.assertFalse(any(
            "row header" in str(row[4]).casefold()
            for row in _validation_analysis(result)["visual_rows"]
        ))

    def test_initial_discovery_headers_are_exported_with_screenshot_state(self):
        tabs = [_tab("Hierarchy page"), _tab("Hierarchy page")]
        screenshot_paths = [
            f"screenshots/dashboard-{index}/tab-0/state-000-initial-discovery.png"
            for index in range(2)
        ]
        for tab, screenshot_path in zip(tabs, screenshot_paths):
            tab["scenarioExecution"] = {
                "stateSnapshots": [{
                    "state": "initial",
                    "action": "initial_discovery",
                    "stepIndex": -1,
                    "screenshot": {"path": screenshot_path},
                    "dom": {
                        "columnHeaders": [{
                            "role": "columnheader",
                            "text": "Initial Customer",
                        }],
                        "rowHeaders": [{
                            "role": "rowheader",
                            "text": "Initial Row Label",
                        }],
                    },
                }],
            }

        result = _result(*tabs)
        result["requirements"] = ["columnHeaders", "rowHeaders"]

        with tempfile.TemporaryDirectory() as temporary_directory:
            workbook_path = Path(temporary_directory) / "headers.xlsx"
            _write_xlsx(result, compare_reports(result), workbook_path)
            workbook = load_workbook(workbook_path, read_only=True)
            try:
                for sheet_name, expected_header in (
                    ("Column Headers", "Initial Customer"),
                    ("Row Headers", "Initial Row Label"),
                ):
                    rows = list(workbook[sheet_name].iter_rows(values_only=True))
                    self.assertTrue(any(
                        row[2] == "initial" and expected_header in row
                        for row in rows[1:]
                    ))

                snapshot_rows = list(
                    workbook["State Snapshots"].iter_rows(values_only=True)
                )
                snapshot_columns = snapshot_rows[0]
                for dashboard_index, screenshot_path in enumerate(screenshot_paths):
                    dashboard_name = f"Dashboard {'A' if dashboard_index == 0 else 'B'}"
                    snapshot = next(
                        row for row in snapshot_rows[1:]
                        if row[0] == dashboard_name and row[3] == "initial"
                    )
                    self.assertEqual(
                        snapshot[snapshot_columns.index("columnHeaders")],
                        1,
                    )
                    self.assertEqual(
                        snapshot[snapshot_columns.index("rowHeaders")],
                        1,
                    )
                    self.assertEqual(
                        snapshot[snapshot_columns.index("Screenshot Path")],
                        screenshot_path,
                    )
            finally:
                workbook.close()

    def test_final_workflow_row_header_mismatch_is_reported_as_data(self):
        base_tab = _tab("Hierarchy page")
        compare_tab = _tab("Hierarchy page")
        base_tab["scenarioExecution"] = {
            "stateSnapshots": [{
                "state": "workflow-final-interaction-state",
                "dom": {"rowHeaders": ["Department", "Category"]},
            }],
        }
        compare_tab["scenarioExecution"] = {
            "stateSnapshots": [{
                "state": "workflow-final-interaction-state",
                "dom": {"rowHeaders": ["Department", "Product"]},
            }],
        }

        comparison = compare_reports(_result(base_tab, compare_tab))
        final_comparison = next(
            row for row in comparison["row_header_comparisons"]
            if row["capture_state"] == "workflow-final-interaction-state"
        )
        self.assertEqual(final_comparison["data_comparison"], "Different")
        self.assertEqual(
            final_comparison["base_row_headers"],
            ["Department", "Category"],
        )
        self.assertEqual(
            final_comparison["compare_row_headers"],
            ["Department", "Product"],
        )

    def test_writes_validation_logs_and_preserves_captured_text_as_text(self):
        dom_a = _dom_with_record("=Exact displayed value")
        dom_b = _dom_with_record("=Exact displayed value")
        dom_a["columnHeaders"].append({"role": "columnheader", "text": "UNIQUE ID"})
        dom_b["columnHeaders"].append({"role": "columnheader", "text": "UNIQUE_ID"})
        dom_b["filters"][0]["text"] = "GRAND RAPIDS"
        dom_a["slicerOptionScroll"] = {
            "complete": True,
            "note": "Captured options while scrolling.",
            "slicers": [{
                "name": "Facility Nbr Desc",
                "complete": True,
                "options": [
                    {"text": "1 - GRAND RAPIDS", "selected": False},
                    {"text": "2 - SIOUX FALLS", "selected": False},
                ],
                "scrollViews": [{
                    "direction": "Scroll down",
                    "index": 1,
                    "scrollTop": 48,
                    "options": [{"text": "2 - SIOUX FALLS", "selected": False}],
                }],
            }],
        }
        result = _result(
            _tab("Sample page", dom=dom_a),
            _tab("Sample page", dom=dom_b),
        )
        result["requirements"] = ["filterOptions"]
        result["scenarioGeneration"] = {
            "provider": "Vertex AI via Google ADK",
            "model": "gemini-3.8-flash",
            "source": "generator/adk_vertex_live_dom",
        }
        result["reports"][0]["tabs"][0]["scenarioExecution"] = {
            "workflowEvidence": [{
                "scenarioId": "filter-001",
                "scenarioName": "Filter 1 only",
                "dashboardName": "Dashboard A",
                "pageName": "Sample page",
                "visualName": "Facility",
                "action": "Apply Facility",
                "selectedFilters": [{"name": "Facility", "value": "Grand Rapids"}],
                "screenshotPath": "screenshots/dashboard-0/tab-0/filter-001.png",
                "executionStatus": "completed",
                "detail": "Selected value verified.",
            }],
        }
        with tempfile.TemporaryDirectory() as temporary_directory:
            result["savedRun"] = {
                "directory": temporary_directory,
                "runId": "test-run",
            }

            write_report_artifacts(result)

            docx_path = Path(temporary_directory) / DOCX_REPORT_FILENAME
            self.assertTrue(docx_path.is_file())
            self.assertIn(DOCX_REPORT_FILENAME, result["savedRun"]["files"])
            document = Document(docx_path)
            self.assertEqual(len(document.tables[1].columns), 5)
            self.assertEqual(len(document.tables[2].columns), 6)
            footer_images = document.sections[0].footer._element.xpath(".//a:blip")
            self.assertEqual(len(footer_images), 2)
            for image in footer_images:
                relationship_id = image.get(qn("r:embed"))
                self.assertIn(relationship_id, document.sections[0].footer.part.rels)

            workbook_path = Path(temporary_directory) / "visual_differences_report.xlsx"
            self.assertTrue(workbook_path.is_file())
            workbook = load_workbook(workbook_path, read_only=True, data_only=False)
            try:
                self.assertIn("Visual Differences Summary", workbook.sheetnames)
                self.assertIn("Dashboard - Page Validation", workbook.sheetnames)
                self.assertIn("Filter Validation Log", workbook.sheetnames)
                self.assertIn("Visual & Functional Validation", workbook.sheetnames)
                self.assertIn("Tab Validation", workbook.sheetnames)
                self.assertIn("Values", workbook.sheetnames)
                self.assertIn("All DOM Elements", workbook.sheetnames)
                self.assertIn("Screenshot Evidence", workbook.sheetnames)
                self.assertIn("Scenario Evidence", workbook.sheetnames)
                self.assertIn("Scenario Generation", workbook.sheetnames)
                self.assertIn("Header Scroll Evidence", workbook.sheetnames)
                self.assertIn("Slicer Options", workbook.sheetnames)
                values = list(workbook["Values"].iter_rows(values_only=False))
                self.assertEqual(values[1][7].value, "=Exact displayed value")
                self.assertEqual(values[1][7].data_type, "s")
                summary_values = list(
                    workbook["Visual Differences Summary"].iter_rows(values_only=True)
                )
                self.assertIn(
                    ("Total filter, visual, and export checks", 5),
                    summary_values,
                )
                self.assertIn(("Pass", 1), summary_values)
                self.assertIn(("Fail", 2), summary_values)
                self.assertIn(("Unable to Verify", 2), summary_values)
                self.assertIn(("Scenario generator model", "gemini-3.8-flash"), summary_values)
                generation_rows = list(
                    workbook["Scenario Generation"].iter_rows(values_only=True)
                )
                self.assertIn(
                    ("Generator", "Provider", "Vertex AI via Google ADK", None, None),
                    generation_rows,
                )
                filter_rows = list(
                    workbook["Filter Validation Log"].iter_rows(values_only=True)
                )
                self.assertEqual(filter_rows[1][3:5], ("GRAND RAPIDS", "All"))
                self.assertEqual(filter_rows[1][-1], "Fail")
                workflow_filter_row = next(
                    row for row in filter_rows[1:]
                    if row[2] == "Filter 1"
                )
                self.assertEqual(workflow_filter_row[3:5], ("Not Available", "Grand Rapids"))
                self.assertEqual(workflow_filter_row[-1], "Unable to Verify")
                scenario_evidence = list(
                    workbook["Scenario Evidence"].iter_rows(values_only=True)
                )
                self.assertEqual(scenario_evidence[1][0:4], (
                    "filter-001",
                    "Filter 1 only",
                    "Dashboard A",
                    "Sample page",
                ))
                self.assertIn("Grand Rapids", scenario_evidence[1][6])
                slicer_rows = list(
                    workbook["Slicer Options"].iter_rows(values_only=True)
                )
                self.assertEqual(slicer_rows[1][2:6], (
                    "Facility Nbr Desc",
                    "Merged options",
                    None,
                    "1 - GRAND RAPIDS | 2 - SIOUX FALLS",
                ))
                self.assertEqual(slicer_rows[2][3], "Scroll down #1")
                visual_rows = list(
                    workbook["Visual & Functional Validation"].iter_rows(values_only=True)
                )
                expected_filter_captures = {
                    (
                        str(row[1] or "Not Available"),
                        str(row[2] or "Initial").casefold(),
                    )
                    for row in filter_rows[1:]
                    if len(row) >= 8
                    and any(value is not None and str(value).strip() for value in row)
                }
                self.assertEqual(
                    len(document.tables[1].rows) - 1,
                    len(expected_filter_captures),
                )
                self.assertEqual(len(document.tables[2].rows) - 1, 3)
                first_filter_action = document.tables[1].rows[1].cells[2].text
                self.assertIn("DC_NAME=ALL;", first_filter_action)
                self.assertNotIn("GRAND RAPIDS", first_filter_action)
                self.assertEqual(visual_rows[2][7], "Fail")
                self.assertIn("UNIQUE_ID", visual_rows[2][6])
                limitation_rows = list(
                    workbook["Screenshot Evidence"].iter_rows(values_only=True)
                )
                self.assertTrue(
                    any(
                        "No screenshots were captured" in str(row[-1])
                        for row in limitation_rows
                    )
                )
            finally:
                workbook.close()


if __name__ == "__main__":
    unittest.main()
