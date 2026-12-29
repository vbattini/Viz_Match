import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from pydantic import ValidationError
import yaml

from api import (
    ExtractionRequest,
    FilterPlanScreenshotRequest,
    ReportLinkCatchRequest,
    ScenarioGenerationRequest,
    _forward_extraction,
    _forward_report_links,
    extract_filter_plan_screenshot,
    _load_scenario,
    _scenario_from_request,
    _wait_for_node_worker,
    extract,
    catch_report_links,
    generate_scenario,
    get_run_artifact,
    list_runs,
    scenario,
)
from docx_report import DOCX_REPORT_FILENAME
from report import HIERARCHY_EXPORTS_ARCHIVE_FILENAME


class FilterPlanScreenshotEndpointTests(unittest.IsolatedAsyncioTestCase):
    def make_request(self, image_bytes, mime_type="image/png"):
        return FilterPlanScreenshotRequest(
            mimeType=mime_type,
            imageBase64=base64.b64encode(image_bytes).decode("ascii"),
        )

    async def test_valid_screenshot_is_sent_to_the_filter_reader(self):
        image_bytes = b"\x89PNG\r\n\x1a\nimage"
        request = self.make_request(image_bytes)
        expected = {
            "filters": [{"name": "Relative Time", "value": "Last 4 weeks"}],
            "ignoredAggregateCount": 1,
        }
        with patch(
            "api.extract_filter_plan_from_image",
            new=AsyncMock(return_value=expected),
        ) as extract:
            result = await extract_filter_plan_screenshot(request)

        self.assertEqual(result, expected)
        extract.assert_awaited_once_with(image_bytes, "image/png")

    async def test_invalid_base64_and_mime_mismatch_are_rejected(self):
        invalid_base64 = FilterPlanScreenshotRequest(
            mimeType="image/png",
            imageBase64="not-base64",
        )
        with self.assertRaises(HTTPException) as invalid_base64_error:
            await extract_filter_plan_screenshot(invalid_base64)
        self.assertEqual(invalid_base64_error.exception.status_code, 422)

        mismatched_image = self.make_request(b"not an image")
        with self.assertRaises(HTTPException) as mime_error:
            await extract_filter_plan_screenshot(mismatched_image)
        self.assertEqual(mime_error.exception.status_code, 415)


class ReportLinkCatchEndpointTests(unittest.IsolatedAsyncioTestCase):
    def make_request(self, **overrides):
        payload = {
            "workspace_name": " Supply Chain Dashboards ",
            "semantic_model_name": " Inventory Insights ",
            "report_name": " LTMO ",
        }
        payload.update(overrides)
        return ReportLinkCatchRequest(**payload)

    def test_request_trims_required_names_and_rejects_empty_or_extra_values(self):
        request = self.make_request()
        self.assertEqual(
            request.model_dump(),
            {
                "workspace_name": "Supply Chain Dashboards",
                "semantic_model_name": "Inventory Insights",
                "report_name": "LTMO",
            },
        )
        with self.assertRaises(ValidationError):
            self.make_request(report_name="   ")
        with self.assertRaises(ValidationError):
            self.make_request(extra_url="https://app.powerbi.com/guessed")

    def test_semantic_model_is_optional_for_link_lookup(self):
        request = ReportLinkCatchRequest(
            workspace_name="Supply Chain Dashboards",
            report_name="LTMO",
        )
        self.assertEqual(request.semantic_model_name, "")

    async def test_endpoint_forwards_only_the_three_report_identity_inputs(self):
        request = self.make_request()
        expected = {
            "status": "PASS",
            "source_report_url": "https://app.powerbi.com/groups/source/reports/report-a",
            "target_report_url": "https://app.powerbi.com/groups/target/reports/report-b",
        }
        with patch("api._forward_report_links", return_value=expected) as forward:
            result = await catch_report_links(request)

        self.assertEqual(result, expected)
        forward.assert_called_once_with({
            "workspace_name": "Supply Chain Dashboards",
            "semantic_model_name": "Inventory Insights",
            "report_name": "LTMO",
        })

    def test_worker_connection_reset_returns_service_unavailable(self):
        with patch(
            "api.urllib.request.urlopen",
            side_effect=ConnectionResetError("connection reset"),
        ):
            with self.assertRaises(HTTPException) as raised:
                _forward_report_links({"workspace_name": "Supply Chain Dashboards"})

        self.assertEqual(raised.exception.status_code, 503)


class ExtractionRequestTests(unittest.IsolatedAsyncioTestCase):
    def make_request(self, workflow_phases=None, **options):
        payload = {
            "urlA": "https://app.powerbi.com/reports/base",
            "urlB": "https://app.powerbi.com/reports/compare",
            "requirements": ["dom"],
        }
        if workflow_phases is not None:
            payload["workflowPhases"] = workflow_phases
        payload.update(options)
        return ExtractionRequest(**payload)

    async def test_worker_startup_wait_allows_delayed_readiness(self):
        readiness = iter([False, False, True])
        monotonic = iter([0, 20, 40, 40])

        async def no_wait(_seconds):
            return None

        with (
            patch("api.time.monotonic", side_effect=lambda: next(monotonic)),
            patch("api._node_is_ready", side_effect=lambda: next(readiness)),
            patch("api.asyncio.sleep", side_effect=no_wait),
        ):
            await _wait_for_node_worker()

    async def test_empty_optional_phase_selection_reaches_playwright_worker(self):
        request = self.make_request(
            [],
            scenarioDiscovery=True,
            fullScenarioWorkflow=True,
            tabParallelism=2,
        )
        with (
            patch("api._forward_extraction", return_value={"reports": []}) as forward,
            patch("api.write_report_artifacts") as write_artifacts,
        ):
            result = await extract(request)

        forwarded_payload = forward.call_args.args[0]
        self.assertEqual(forwarded_payload["workflowPhases"], [])
        self.assertTrue(forwarded_payload["scenarioDiscovery"])
        self.assertTrue(forwarded_payload["fullScenarioWorkflow"])
        self.assertEqual(forwarded_payload["tabParallelism"], 2)
        self.assertEqual(result, {"reports": []})
        write_artifacts.assert_not_called()

    async def test_regular_extraction_writes_report_artifacts(self):
        request = self.make_request()
        extraction_result = {"savedRun": {"directory": "output/runs/test"}}
        with (
            patch("api._forward_extraction", return_value=extraction_result),
            patch("api.write_report_artifacts", side_effect=lambda result: result) as write_artifacts,
        ):
            result = await extract(request)

        write_artifacts.assert_called_once_with(extraction_result)
        self.assertEqual(result, extraction_result)

    async def test_report_metadata_is_kept_for_docx_but_not_forwarded_to_worker(self):
        metadata = {
            "dashboard_report_name": "Active Items / Active Items GCP",
            "semantic_model_name": "Wholesale Data Model",
            "snowflake_workspace_name": "Supply Chain Dashboards",
            "gcp_workspace_name": "Tredence Supply Chain Dashboards",
        }
        request = self.make_request(reportMetadata=metadata)
        extraction_result = {"savedRun": {"directory": "output/runs/test"}}
        expected_result = {
            **extraction_result,
            "reportMetadata": metadata,
        }
        with (
            patch("api._forward_extraction", return_value=extraction_result) as forward,
            patch("api.write_report_artifacts", side_effect=lambda result: result) as write_artifacts,
        ):
            result = await extract(request)

        self.assertNotIn("reportMetadata", forward.call_args.args[0])
        self.assertEqual(result, expected_result)
        write_artifacts.assert_called_once_with(expected_result)

    async def test_docx_metadata_can_omit_semantic_model(self):
        metadata = {
            "dashboard_report_name": "Active Items / Active Items GCP",
            "snowflake_workspace_name": "Supply Chain Dashboards",
            "gcp_workspace_name": "Tredence Supply Chain Dashboards",
        }
        request = self.make_request(reportMetadata=metadata)
        extraction_result = {"savedRun": {"directory": "output/runs/test"}}
        with (
            patch("api._forward_extraction", return_value=extraction_result),
            patch("api.write_report_artifacts", side_effect=lambda result: result),
        ):
            result = await extract(request)

        self.assertEqual(
            result["reportMetadata"],
            {
                **metadata,
                "semantic_model_name": "",
            },
        )

    def test_selected_phases_are_deduplicated_and_unknown_phases_rejected(self):
        request = self.make_request(["drillDown", "drillDown", "filterScenarios"])
        self.assertEqual(
            request.workflowPhases,
            ["drillDown", "filterScenarios"],
        )
        with self.assertRaises(ValidationError):
            self.make_request(["unsupportedPhase"])

    def test_ordered_filter_plan_enables_cumulative_filter_workflow(self):
        steps = [
            {"name": "Relative Time", "value": "Last 4 weeks"},
            {"name": "Customer Type", "value": "W-INDEPENDENT"},
            {"name": "Representative Type", "value": "ACCOUNT MANAGER"},
            {"name": "Retail Representative", "value": "BRIAN PEDERSON"},
        ]
        request = self.make_request(
            filterPlan=steps,
            workflowPhases=["drillDown"],
        )

        self.assertFalse(request.useMidscene)
        self.assertTrue(request.fullScenarioWorkflow)
        self.assertIn("filters", request.requirements)
        self.assertEqual(
            request.workflowPhases,
            ["drillDown", "filterScenarios"],
        )
        self.assertEqual(
            [step.model_dump() for step in request.filterPlan],
            steps,
        )
        midscene_request = self.make_request(
            filterPlan=steps,
            useMidscene=True,
        )
        self.assertTrue(midscene_request.useMidscene)

    def test_filter_scenario_phase_includes_filter_capture_without_plan(self):
        request = self.make_request(
            ["filterScenarios"],
            requirements=["dom"],
        )

        self.assertIn("filters", request.requirements)

    def test_filter_plan_rejects_duplicate_slicers_and_aggregate_values(self):
        with self.assertRaises(ValidationError):
            self.make_request(filterPlan=[
                {"name": "Region", "value": "East"},
                {"name": " Region ", "value": "West"},
            ])
        with self.assertRaises(ValidationError):
            self.make_request(filterPlan=[
                {"name": "Region", "value": "All"},
            ])
        with self.assertRaises(ValidationError):
            self.make_request(filterPlan=[
                {"name": "Region", "value": "( Blank )"},
            ])

    async def test_scenario_endpoint_returns_loaded_requirements(self):
        request = self.make_request(requirements=["dom", "columnHeaders"])
        with patch("api._load_scenario", return_value=request):
            payload = await scenario()

        self.assertEqual(payload["requirements"], ["dom", "columnHeaders"])

    def test_request_scenario_starts_with_ordered_discovery_contract(self):
        request = self.make_request(
            requirements=["dom", "visuals", "filters"],
            other="",
        )

        scenario = yaml.safe_load(_scenario_from_request(request))["scenarios"][0]
        actions = [step["action"] for step in scenario["steps"]]

        self.assertEqual(
            actions[:5],
            [
                "open_dashboard",
                "wait_for_render",
                "clear_slicer_selections",
                "initial_discovery",
                "extract_dom",
            ],
        )
        self.assertEqual(actions.count("extract_dom"), 1)
        self.assertNotIn("apply_custom_requirements", actions)

    def test_scenario_file_keeps_each_page_plan_separate(self):
        steps = [
            {"action": "open_dashboard", "target": "report_url"},
            {"action": "wait_for_render", "target": "report_page"},
            {"action": "clear_slicer_selections", "target": "all_slicers"},
            {"action": "initial_discovery", "target": "report_page"},
            {"action": "extract_dom", "target": "report_page"},
            {"action": "extract_visuals", "target": "all_visible_visuals"},
        ]
        config = {
            "dashboards": [
                {"name": "Dashboard A", "url": "https://app.powerbi.com/reports/a"},
                {"name": "Dashboard B", "url": "https://app.powerbi.com/reports/b"},
            ],
            "scenarios": [
                {"id": "page_a", "page": "Page A", "steps": steps},
                {"id": "page_b", "page": "Page B", "steps": steps},
            ],
        }

        with tempfile.TemporaryDirectory() as temporary_directory:
            scenario_path = Path(temporary_directory) / "scenario.yml"
            scenario_path.write_text(yaml.safe_dump(config), encoding="utf-8")
            with patch("api.SCENARIO_PATH", scenario_path):
                request = _load_scenario()

        self.assertIsNone(request.scenarioSteps)
        self.assertEqual(
            [plan["page"] for plan in request.scenarioPlans],
            ["Page A", "Page B"],
        )
        self.assertEqual(
            [plan["steps"] for plan in request.scenarioPlans],
            [steps, steps],
        )

    def test_scenario_file_preserves_skipped_requirement_metadata(self):
        config = {
            "requirements": ["dom", "visuals"],
            "skipped_requirements": {
                "rowHeaders": "No shared table or matrix target was found.",
            },
            "dashboards": [
                {"name": "Dashboard A", "url": "https://app.powerbi.com/reports/a"},
                {"name": "Dashboard B", "url": "https://app.powerbi.com/reports/b"},
            ],
            "scenarios": [{
                "id": "report",
                "page": "Report",
                "steps": [
                    {"action": "open_dashboard", "target": "report_url"},
                    {"action": "wait_for_render", "target": "report_page"},
                    {"action": "clear_slicer_selections", "target": "all_slicers"},
                    {"action": "initial_discovery", "target": "report_page"},
                    {"action": "extract_dom", "target": "report_page"},
                    {"action": "extract_visuals", "target": "all_visible_visuals"},
                ],
            }],
        }
        with tempfile.TemporaryDirectory() as temporary_directory:
            scenario_path = Path(temporary_directory) / "scenario.yml"
            scenario_path.write_text(yaml.safe_dump(config), encoding="utf-8")
            with patch("api.SCENARIO_PATH", scenario_path):
                request = _load_scenario()

        self.assertEqual(
            request.skippedRequirements,
            {"rowHeaders": "No shared table or matrix target was found."},
        )
        self.assertIn("skippedRequirements", request.model_dump(mode="json"))

    def test_scenario_file_preserves_custom_row_header_requirement_and_assertion(self):
        steps = [
            {"action": "open_dashboard", "target": "report_url", "ai_hint": "Open the report."},
            {"action": "wait_for_render", "target": "report_page", "ai_hint": "Wait for visuals."},
            {"action": "clear_slicer_selections", "target": "all_slicers", "ai_hint": "Clear selected slicers."},
            {"action": "initial_discovery", "target": "report_page", "ai_hint": "Inspect the page."},
            {"action": "extract_dom", "target": "report_page", "ai_hint": "Capture DOM."},
            {
                "action": "execute_qa_workflow",
                "target": "report_page",
                "ai_hint": "Capture and compare final row headers.",
            },
        ]
        expectation = {
            "same_layout": True,
            "same_visual_structure": True,
            "same_interaction_controls": True,
            "same_row_headers": True,
        }
        config = {
            "requirements": ["dom", "visuals"],
            "other": "please extract and compare row headers as well",
            "dashboards": [
                {"name": "Dashboard A", "url": "https://app.powerbi.com/reports/a"},
                {"name": "Dashboard B", "url": "https://app.powerbi.com/reports/b"},
            ],
            "scenarios": [{
                "id": "report",
                "page": "Report",
                "steps": steps,
                "expect": [expectation],
            }],
        }
        with tempfile.TemporaryDirectory() as temporary_directory:
            scenario_path = Path(temporary_directory) / "scenario.yml"
            scenario_path.write_text(yaml.safe_dump(config), encoding="utf-8")
            with patch("api.SCENARIO_PATH", scenario_path):
                request = _load_scenario()

        self.assertIn("rowHeaders", request.requirements)
        self.assertIn("please extract and compare row headers", request.other)
        self.assertEqual(request.scenarioPlans[0]["expect"], [expectation])

    def test_worker_connection_reset_returns_service_unavailable(self):
        with patch("api.urllib.request.urlopen", side_effect=ConnectionResetError("connection reset")):
            with self.assertRaises(HTTPException) as raised:
                _forward_extraction({"urlA": "https://app.powerbi.com/a"})

        self.assertEqual(raised.exception.status_code, 503)

    async def test_docx_artifact_endpoint_serves_word_document(self):
        run_id = "2026-11-24T05-35-25-343Z"
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory) / "integration"
            artifact = (
                root.parent
                / "output"
                / "runs"
                / run_id
                / DOCX_REPORT_FILENAME
            )
            artifact.parent.mkdir(parents=True)
            artifact.write_bytes(b"docx")
            with patch("api.ROOT", root):
                response = await get_run_artifact(run_id, DOCX_REPORT_FILENAME)

        self.assertEqual(
            response.media_type,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )
        self.assertEqual(response.filename, DOCX_REPORT_FILENAME)
        self.assertEqual(Path(response.path), artifact)

    async def test_hierarchy_export_artifact_endpoint_serves_zip_archive(self):
        run_id = "2026-11-24T05-35-25-343Z"
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory) / "integration"
            artifact = (
                root.parent
                / "output"
                / "runs"
                / run_id
                / HIERARCHY_EXPORTS_ARCHIVE_FILENAME
            )
            artifact.parent.mkdir(parents=True)
            artifact.write_bytes(b"zip")
            with patch("api.ROOT", root):
                response = await get_run_artifact(
                    run_id,
                    HIERARCHY_EXPORTS_ARCHIVE_FILENAME,
                )

        self.assertEqual(response.media_type, "application/zip")
        self.assertEqual(response.filename, HIERARCHY_EXPORTS_ARCHIVE_FILENAME)
        self.assertEqual(Path(response.path), artifact)

class RunHistoryTests(unittest.TestCase):
    def test_run_history_is_empty_when_no_runs_have_been_saved(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            with patch("api.ROOT", Path(temporary_directory) / "integration"):
                history = list_runs()

        self.assertEqual(history, {"runs": [], "totalCount": 0})

    def test_run_history_returns_safe_summaries_and_marks_incomplete_runs(self):
        completed_run_id = "2026-11-24T05-35-25-343Z"
        incomplete_run_id = "2026-11-23T05-35-25-343Z"
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory) / "integration"
            runs_directory = root.parent / "output" / "runs"
            completed_directory = runs_directory / completed_run_id
            incomplete_directory = runs_directory / incomplete_run_id
            completed_directory.mkdir(parents=True)
            incomplete_directory.mkdir()
            (completed_directory / "extraction_result.json").write_text(
                "Large extraction snapshots are not history metadata.",
                encoding="utf-8",
            )
            (completed_directory / "request.json").write_text(
                json.dumps({
                    "scenarioGeneration": {
                        "scenarioWatchdog": {"status": "validated"},
                    },
                    "dashboard_a": "https://app.powerbi.com/private-source",
                    "dashboard_b": "https://app.powerbi.com/private-target",
                }),
                encoding="utf-8",
            )
            (completed_directory / "comparison.json").write_text(
                json.dumps({
                    "status": "Pass",
                    "tab_count_a": 2,
                    "tab_count_b": 3,
                    "dashboard_a": "https://app.powerbi.com/private-source",
                }),
                encoding="utf-8",
            )
            (completed_directory / "scenario_generation.yml").write_text(
                "scenarios: []\n",
                encoding="utf-8",
            )
            (completed_directory / "visual_differences_report.xlsx").write_bytes(b"xlsx")
            with patch("api.ROOT", root):
                history = list_runs()

        self.assertEqual(history["totalCount"], 2)
        self.assertEqual(history["runs"][0], {
            "runId": completed_run_id,
            "status": "Pass",
            "scenarioStatus": "validated",
            "basePageCount": 2,
            "comparePageCount": 3,
            "artifacts": [
                "scenario_generation.yml",
                "comparison.json",
                "visual_differences_report.xlsx",
            ],
        })
        self.assertEqual(history["runs"][1]["status"], "Incomplete")
        serialized_history = json.dumps(history)
        self.assertNotIn("private-source", serialized_history)
        self.assertNotIn("private-target", serialized_history)

    def test_run_history_limits_results_to_the_most_recent_fifty(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory) / "integration"
            runs_directory = root.parent / "output" / "runs"
            for millisecond in range(51):
                run_id = f"2026-11-24T05-35-25-{millisecond:03d}Z"
                (runs_directory / run_id).mkdir(parents=True, exist_ok=True)
            with patch("api.ROOT", root):
                history = list_runs()

        self.assertEqual(history["totalCount"], 51)
        self.assertEqual(len(history["runs"]), 50)
        self.assertEqual(history["runs"][0]["runId"], "2026-11-24T05-35-25-050Z")
        self.assertEqual(history["runs"][-1]["runId"], "2026-11-24T05-35-25-001Z")

    def test_scenario_yaml_artifact_endpoint_serves_saved_scenario(self):
        run_id = "2026-11-24T05-35-25-343Z"
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory) / "integration"
            artifact = (
                root.parent
                / "output"
                / "runs"
                / run_id
                / "scenario_generation.yml"
            )
            artifact.parent.mkdir(parents=True)
            artifact.write_text("scenarios: []\n", encoding="utf-8")
            with patch("api.ROOT", root):
                response_coroutine = get_run_artifact(run_id, "scenario_generation.yml")
                try:
                    response_coroutine.send(None)
                except StopIteration as completed:
                    response = completed.value
                else:
                    self.fail("The artifact endpoint unexpectedly awaited.")

        self.assertEqual(response.media_type, "text/yaml")
        self.assertEqual(response.filename, "scenario_generation.yml")
        self.assertEqual(Path(response.path), artifact)


class ScenarioGenerationRequestTests(unittest.IsolatedAsyncioTestCase):
    def test_filter_plan_adds_filter_requirement_and_phase(self):
        request = ScenarioGenerationRequest(
            urlA="https://app.powerbi.com/reports/base",
            urlB="https://app.powerbi.com/reports/compare",
            extraction={},
            filterPlan=[{"name": "Facility", "value": "01 - Grand Rapids"}],
        )
        self.assertIn("filters", request.requirements)
        self.assertEqual(request.workflowPhases, ["filterScenarios"])

    def test_filter_scenario_phase_adds_filter_requirement_without_plan(self):
        request = ScenarioGenerationRequest(
            urlA="https://app.powerbi.com/reports/base",
            urlB="https://app.powerbi.com/reports/compare",
            extraction={},
            requirements=["dom"],
            workflowPhases=["filterScenarios"],
        )

        self.assertIn("filters", request.requirements)

    def test_workflow_phases_are_validated_and_deduplicated(self):
        request = ScenarioGenerationRequest(
            urlA="https://app.powerbi.com/reports/base",
            urlB="https://app.powerbi.com/reports/compare",
            extraction={},
            requirements=["dom"],
            useMidscene=True,
            workflowPhases=["filterScenarios", "filterScenarios", "drillDown"],
        )
        self.assertEqual(request.workflowPhases, ["filterScenarios", "drillDown"])
        with self.assertRaises(ValidationError):
            ScenarioGenerationRequest(
                urlA="https://app.powerbi.com/reports/base",
                urlB="https://app.powerbi.com/reports/compare",
                extraction={},
                workflowPhases=["unsupportedPhase"],
            )

    async def test_generation_returns_effective_requirements_and_skipped_checks(self):
        config = {
            "requirements": ["dom", "visuals"],
            "skipped_requirements": {
                "columnHeaders": "No shared table/matrix visual.",
                "rowHeaders": "No shared table/matrix visual.",
                "values": "No shared table/matrix visual.",
            },
            "dashboards": [
                {"name": "Dashboard A", "url": "https://app.powerbi.com/reports/a"},
                {"name": "Dashboard B", "url": "https://app.powerbi.com/reports/b"},
            ],
            "scenarios": [{
                "page": "Report",
                "steps": [],
                "expect": [],
            }],
        }
        request = ScenarioGenerationRequest(
            urlA="https://app.powerbi.com/reports/a",
            urlB="https://app.powerbi.com/reports/b",
            extraction={},
            requirements=["dom", "visuals", "columnHeaders", "rowHeaders", "values"],
        )
        with tempfile.TemporaryDirectory() as temporary_directory:
            with (
                patch("api.ROOT", Path(temporary_directory) / "integration"),
                patch(
                    "api.generate_scenario_yaml",
                    return_value=(yaml.safe_dump(config), "test-model", [], 0),
                ),
            ):
                response = await generate_scenario(request)

        self.assertEqual(response["requirements"], ["dom", "visuals"])
        self.assertEqual(
            response["skippedRequirements"],
            config["skipped_requirements"],
        )

    async def test_generation_passes_ordered_filter_plan_to_scenario_builder(self):
        config = {
            "requirements": ["dom", "filters", "visuals"],
            "dashboards": [
                {"name": "Dashboard A", "url": "https://app.powerbi.com/reports/a"},
                {"name": "Dashboard B", "url": "https://app.powerbi.com/reports/b"},
            ],
            "scenarios": [{
                "page": "Report",
                "steps": [],
                "expect": [],
            }],
        }
        filter_plan = [{"name": "Facility", "value": "01 - Grand Rapids"}]
        request = ScenarioGenerationRequest(
            urlA="https://app.powerbi.com/reports/a",
            urlB="https://app.powerbi.com/reports/b",
            extraction={},
            requirements=["dom"],
            filterPlan=filter_plan,
        )
        with tempfile.TemporaryDirectory() as temporary_directory:
            with (
                patch("api.ROOT", Path(temporary_directory) / "integration"),
                patch(
                    "api.generate_scenario_yaml",
                    return_value=(yaml.safe_dump(config), "test-model", [], 0),
                ) as generator,
            ):
                await generate_scenario(request)

        self.assertEqual(
            generator.await_args.args[-1],
            filter_plan,
        )


if __name__ == "__main__":
    unittest.main()
