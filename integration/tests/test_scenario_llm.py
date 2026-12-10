import json
import unittest

from pydantic import ValidationError

from scenario_llm import (
    GeneratedScenario,
    ScenarioExpectation,
    FilterPlanImageError,
    ScenarioGenerationError,
    ScenarioPlan,
    ScenarioPlanValidationError,
    ScenarioStep,
    SCENARIO_CONTRACT,
    _add_custom_report_scroll_step,
    _add_filter_plan_workflow_step,
    _apply_workflow_ai_hint,
    _generate_with_bounded_repair,
    _fill_missing_target_ids,
    _normalize_filter_only_candidate,
    _has_common_table_target,
    include_custom_requirements,
    _prompt,
    _resolve_workflow_requirements,
    _validate_extraction_dom,
    _validate_plan_requirements,
    _validate_target_identities,
    _visual_target_inventory,
    parse_screenshot_filter_plan,
    summarize_inventory,
)


class ScreenshotFilterPlanParsingTests(unittest.TestCase):
    def test_keeps_specific_selections_in_order_and_ignores_all_or_blank(self):
        result = parse_screenshot_filter_plan(json.dumps({
            "filters": [
                {"name": "Time Period", "value": "All"},
                {"name": "Relative Time", "value": "Last 4 weeks"},
                {"name": "Customer Type", "value": "W-INDEPENDENT"},
                {"name": "Facility Segment", "value": "(Blank)"},
            ],
        }))

        self.assertEqual(
            result["filters"],
            [
                {"name": "Relative Time", "value": "Last 4 weeks"},
                {"name": "Customer Type", "value": "W-INDEPENDENT"},
            ],
        )
        self.assertEqual(result["ignoredAggregateCount"], 2)

    def test_rejects_duplicate_slicers_and_plans_without_specific_values(self):
        with self.assertRaises(FilterPlanImageError):
            parse_screenshot_filter_plan(json.dumps({
                "filters": [
                    {"name": "Region", "value": "East"},
                    {"name": " region ", "value": "West"},
                ],
            }))
        with self.assertRaises(FilterPlanImageError):
            parse_screenshot_filter_plan(json.dumps({
                "filters": [{"name": "Region", "value": "All"}],
            }))


class ScenarioInventoryTests(unittest.TestCase):
    def test_common_table_target_requires_a_shared_table_identity(self):
        inventory = [{
            "dashboard_a": {"visual_targets": [{
                "identifiers": ["Table A"],
                "type": "Table",
            }]},
            "dashboard_b": {"visual_targets": [{
                "identifiers": ["Table B"],
                "type": "Table",
            }]},
        }]
        self.assertFalse(_has_common_table_target(inventory))

        inventory[0]["dashboard_b"]["visual_targets"][0]["identifiers"] = ["Table A"]
        self.assertTrue(_has_common_table_target(inventory))

    def test_image_visual_is_not_a_common_table_target(self):
        inventory = [{
            "dashboard_a": {"visual_targets": [{
                "identifiers": ["Image"],
                "type": "Unidentified",
            }]},
            "dashboard_b": {"visual_targets": [{
                "identifiers": ["Image"],
                "type": "Unidentified",
            }]},
        }]
        self.assertFalse(_has_common_table_target(inventory))

    def test_inventory_does_not_promote_ordinal_dom_ids_to_visual_targets(self):
        targets = _visual_target_inventory([{
            "associatedVisual": "dom-visual-3",
            "visualType": "Table",
            "containsGrid": True,
        }])
        self.assertEqual(targets, [])

        titled = _visual_target_inventory([{
            "associatedVisual": "dom-visual-3",
            "visualTitle": "Activity by Period",
            "visualType": "Matrix",
            "containsGrid": True,
            "containsDrillDownControls": True,
            "containsDrillUpControls": True,
            "containsHierarchyControls": True,
        }])
        self.assertEqual(titled[0]["identifiers"], ["Activity by Period"])
        self.assertTrue(titled[0]["containsDrillDownControls"])
        self.assertTrue(titled[0]["containsDrillUpControls"])
        self.assertTrue(titled[0]["containsHierarchyControls"])

    def test_inventory_marks_duplicate_visual_titles_as_ambiguous(self):
        targets = _visual_target_inventory([
            {
                "visualIdentity": "Activity by Period",
                "visualIdentityStable": True,
                "visualIdentitySource": "aria-label",
                "visualTitle": "Activity by Period",
                "visualType": "Matrix",
            },
            {
                "visualIdentity": "Activity by Period",
                "visualIdentityStable": True,
                "visualIdentitySource": "aria-label",
                "visualTitle": "Activity by Period",
                "visualType": "Matrix",
            },
        ])

        self.assertEqual(len(targets), 2)
        self.assertTrue(all(target["ambiguousIdentity"] for target in targets))
        self.assertTrue(all(not target["identityStable"] for target in targets))
        self.assertTrue(all(not target["actionableIdentifiers"] for target in targets))

    def test_scenario_step_actions_and_targets_use_the_shared_contract(self):
        self.assertEqual(
            ScenarioStep(
                action="drill_down",
                target="data_point_or_hierarchy",
                target_id="visual-17",
                ai_hint="Drill the identified visual.",
            ).target,
            "data_point_or_hierarchy",
        )
        self.assertEqual(SCENARIO_CONTRACT["limits"]["maxSteps"], 32)
        with self.assertRaisesRegex(ValidationError, "not allowed for action"):
            ScenarioStep(
                action="drill_down",
                target="report_page",
                ai_hint="Drill the identified visual.",
            )
        with self.assertRaisesRegex(ValidationError, "Unsupported scenario action"):
            ScenarioStep(
                action="arbitrary_browser_action",
                target="report_page",
                ai_hint="Attempt an unregistered action.",
            )

    def test_generated_scenario_requires_discovery_steps_in_order(self):
        steps = [
            ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open the report."),
            ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Inspect the page."),
            ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for visuals."),
            ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
            ScenarioStep(action="extract_dom", target="report_page", ai_hint="Capture the DOM."),
        ]
        with self.assertRaisesRegex(ValidationError, "required ordered discovery steps"):
            GeneratedScenario(
                id="invalid_order",
                page="Report",
                visual="all_visible_visuals",
                steps=steps,
                expect=[ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )],
            )

    def test_initial_dom_validation_requires_both_dashboard_structures(self):
        extraction = {
            "reports": [
                {
                    "tabs": [{
                        "tabName": "Report",
                        "dom": {
                            "page": {"url": "https://app.powerbi.com/a"},
                            "domFeatures": {"visualContainers": []},
                            "visuals": [],
                        },
                    }],
                },
                {
                    "tabs": [{
                        "tabName": "Report",
                        "dom": {
                            "page": {"url": "https://app.powerbi.com/b"},
                            "domFeatures": {"visualContainers": []},
                            "visuals": [],
                        },
                    }],
                },
            ],
        }

        _validate_extraction_dom(extraction, ["dom", "visuals", "values"])

        extraction["reports"][1]["tabs"][0]["dom"].pop("visuals")
        with self.assertRaisesRegex(ValueError, "dashboard_b page 'Report'.*visuals"):
            _validate_extraction_dom(extraction, ["dom", "visuals"])

    def test_initial_dom_validation_rejects_missing_dashboard_or_dom(self):
        with self.assertRaisesRegex(ValueError, "both dashboards"):
            _validate_extraction_dom({"reports": [{"tabs": []}]}, ["dom"])

        extraction = {
            "reports": [
                {"tabs": [{"tabName": "Report", "dom": None}]},
                {"tabs": [{"tabName": "Report", "dom": {}}]},
            ],
        }
        with self.assertRaisesRegex(ValueError, "no DOM snapshot"):
            _validate_extraction_dom(extraction, ["dom"])

    def test_initial_dom_validation_accepts_nonempty_drill_control_labels(self):
        def report(side):
            return {
                "tabs": [{
                    "tabName": "Last Week Service Levels",
                    "dom": {
                        "page": {"url": f"https://app.powerbi.com/{side}"},
                        "domFeatures": {"visualContainers": [{}]},
                        "visuals": [{}],
                        "drillDown": ["Go to the next level"],
                        "drillThrough": ["Drill through"],
                        "drillExpand": [
                            "Expand all down one level",
                            "Expand to lowest level",
                        ],
                    },
                }],
            }

        extraction = {"reports": [report("a"), report("b")]}
        _validate_extraction_dom(
            extraction,
            ["drillDown", "drillThrough", "drillExpand"],
        )

        for current_report in extraction["reports"]:
            current_report["tabs"][0]["dom"]["drillExpand"][1] = " "
        with self.assertRaisesRegex(ValueError, r"malformed DOM record at 'drillExpand\[1\]"):
            _validate_extraction_dom(
                extraction,
                ["drillDown", "drillThrough", "drillExpand"],
            )

    def test_inventory_summary_excludes_table_values_and_row_text(self):
        extraction = {
            "pages": {
                "Example Page": {
                    "dashboard_a": {
                        "tab_name": "Example Page",
                        "dom": {
                            "page": {"title": "Example Page - Report"},
                            "domFeatures": {
                                "buttons": [{"ariaLabel": "Reset filters"}],
                                "visualContainers": [{"text": "Cell secret 812"}],
                            },
                            "visuals": [{"title": "Inventory table", "text": "Cell secret 812"}],
                            "filters": [{"ariaLabel": "Facility", "text": "Facility selected value"}],
                            "slicerOptionScroll": {
                                "slicers": [{
                                    "name": "Facility",
                                    "options": [
                                        {"text": "Grand Rapids", "selected": False},
                                        {"text": "Sioux Falls", "selected": False},
                                    ],
                                }],
                            },
                            "columnHeaders": [{"text": "Item"}, {"text": "On Hand $"}],
                            "rowHeaders": [{"text": "Private row label"}],
                            "values": [{"text": "Sensitive amount 812"}],
                        },
                    },
                    "dashboard_b": {
                        "tab_name": "Example Page",
                        "dom": {
                            "page": {"title": "Example Page - Report"},
                            "domFeatures": {"buttons": [], "visualContainers": []},
                            "visuals": [],
                            "filters": [],
                            "columnHeaders": [],
                            "rowHeaders": [],
                            "values": [{"text": "Sensitive amount 812"}],
                        },
                    },
                },
            },
        }

        summary = summarize_inventory(extraction)
        serialized = json.dumps(summary)

        self.assertEqual(summary[0]["dashboard_a"]["column_headers"], ["Item", "On Hand $"])
        self.assertEqual(summary[0]["dashboard_a"]["row_header_count"], 1)
        self.assertIn("Reset filters", serialized)
        self.assertIn("Inventory table", serialized)
        self.assertIn("Grand Rapids", serialized)
        self.assertNotIn("Cell secret 812", serialized)
        self.assertNotIn("Private row label", serialized)
        self.assertNotIn("Sensitive amount 812", serialized)
        self.assertNotIn("selected value", serialized)

    def test_values_action_must_match_selected_requirements(self):
        baseline_steps = [
            ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open both reports."),
            ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for rendering."),
            ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
            ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Discover the page."),
            ScenarioStep(action="extract_dom", target="report_page", ai_hint="Inspect the DOM."),
        ]
        scenario = GeneratedScenario(
            id="dom_inventory",
            page="Example Page",
            visual="all_visible_visuals",
            steps=baseline_steps,
            expect=[
                ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )
            ],
        )
        plan = ScenarioPlan(scenarios=[scenario])

        _validate_plan_requirements(plan, ["dom"])
        with self.assertRaisesRegex(ScenarioGenerationError, "missing selected actions: extract_values"):
            _validate_plan_requirements(plan, ["dom", "values"])

        scenario.steps.append(
            ScenarioStep(
                action="extract_values",
                target="table_or_matrix",
                target_id="visual-table",
                ai_hint="Extract table values only because Values is selected.",
            )
        )
        _validate_plan_requirements(plan, ["dom", "values"])
        with self.assertRaisesRegex(ScenarioGenerationError, "actions for unselected requirements: extract_values"):
            _validate_plan_requirements(plan, ["dom"])

    def test_filter_workflow_expands_generator_requirements_from_shared_contract(self):
        self.assertEqual(
            _resolve_workflow_requirements(
                ["dom", "filters"],
                ["filterScenarios"],
                workflow_enabled=True,
            ),
            ["dom", "filters", "visuals", "filterOptions"],
        )
        self.assertEqual(
            _resolve_workflow_requirements(
                ["dom", "filters"],
                ["filterScenarios"],
                workflow_enabled=False,
            ),
            ["dom", "filters"],
        )

    def test_explicit_filter_plan_uses_targeted_playwright_workflow(self):
        requirements = _resolve_workflow_requirements(
            ["dom", "filters"],
            ["filterScenarios"],
            workflow_enabled=True,
            filter_plan_provided=True,
        )
        self.assertEqual(requirements, ["dom", "filters", "visuals"])

        scenario = GeneratedScenario(
            id="filter_plan",
            page="Example Page",
            visual="all_visible_visuals",
            steps=[
                ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open both reports."),
                ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for rendering."),
                ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
                ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Discover the page."),
                ScenarioStep(action="extract_dom", target="report_page", ai_hint="Inspect the DOM."),
            ],
            expect=[
                ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )
            ],
        )
        plan = ScenarioPlan(scenarios=[scenario])
        _add_filter_plan_workflow_step(plan)

        actions = [step.action for step in scenario.steps]
        self.assertEqual(actions[-1], "execute_qa_workflow")
        _validate_plan_requirements(
            plan,
            requirements,
            filter_plan_workflow=True,
            filter_only_workflow=True,
        )

    def test_random_filter_phase_uses_targeted_playwright_workflow_without_midscene(self):
        requirements = _resolve_workflow_requirements(
            ["dom", "filters"],
            ["filterScenarios"],
            workflow_enabled=True,
        )
        scenario = GeneratedScenario(
            id="random_filter",
            page="Example Page",
            visual="all_visible_visuals",
            steps=[
                ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open both reports."),
                ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for rendering."),
                ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
                ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Discover the page."),
                ScenarioStep(action="extract_dom", target="report_page", ai_hint="Inspect the DOM."),
            ],
            expect=[
                ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )
            ],
        )
        plan = ScenarioPlan(scenarios=[scenario])
        _add_filter_plan_workflow_step(plan, filter_plan_provided=False)
        _apply_workflow_ai_hint(
            plan,
            use_midscene=False,
            workflow_phases=["filterScenarios"],
        )
        _validate_plan_requirements(
            plan,
            requirements,
            filter_plan_workflow=True,
            filter_only_workflow=True,
        )

        actions = [step.action for step in scenario.steps]
        self.assertEqual(actions[-1], "execute_qa_workflow")
        self.assertEqual(actions.count("execute_qa_workflow"), 1)
        self.assertIn("random cumulative filter scenarios", scenario.steps[-1].ai_hint)
        prompt = _prompt(
            [],
            requirements,
            "",
            workflow_phases=["filterScenarios"],
            filter_plan_workflow=True,
        )
        self.assertIn("floor(n / 2) + 1", prompt)
        self.assertIn("paired Playwright coordinator", prompt)
        self.assertIn("exactly one execute_qa_workflow", prompt)
        self.assertIn("do not add separate action steps for selected DOM requirements", prompt)

    def test_filter_only_candidate_removes_unrequested_feature_actions_before_validation(self):
        requirements = [
            "dom",
            "allReportFeatures",
            "drillThrough",
            "drillExpand",
            "columnHeaders",
            "rowHeaders",
            "values",
            "visuals",
            "filters",
            "filterOptions",
        ]
        candidate = {
            "scenarios": [{
                "id": "random_filter",
                "page": "Report",
                "visual": "all_visible_visuals",
                "steps": [
                    {"action": "open_dashboard", "target": "report_url", "ai_hint": "Open both reports."},
                    {"action": "wait_for_render", "target": "report_page", "ai_hint": "Wait for rendering."},
                    {"action": "clear_slicer_selections", "target": "all_slicers", "ai_hint": "Clear selected slicers."},
                    {"action": "initial_discovery", "target": "report_page", "ai_hint": "Discover the page."},
                    {"action": "extract_dom", "target": "report_page", "ai_hint": "Inspect the DOM."},
                    {"action": "find_drillable_visual", "target": "visual_container", "ai_hint": "Find a drillable visual."},
                    {"action": "drill_down", "target": "visual_container", "ai_hint": "Drill down one level."},
                    {"action": "expand_hierarchy", "target": "visual_container", "ai_hint": "Expand one level."},
                    {"action": "extract_filter_options", "target": "report_page", "ai_hint": "Capture filter options."},
                ],
                "expect": [{
                    "same_layout": True,
                    "same_visual_structure": True,
                    "same_interaction_controls": True,
                    "same_row_headers": True,
                }],
            }],
        }

        _normalize_filter_only_candidate(candidate)
        plan = ScenarioPlan.model_validate(candidate)
        _add_filter_plan_workflow_step(plan, filter_plan_provided=False)
        _validate_plan_requirements(
            plan,
            requirements,
            filter_plan_workflow=True,
            filter_only_workflow=True,
        )

        self.assertEqual(
            [step.action for step in plan.scenarios[0].steps],
            [
                "open_dashboard",
                "wait_for_render",
                "clear_slicer_selections",
                "initial_discovery",
                "extract_dom",
                "execute_qa_workflow",
            ],
        )

    def test_vertical_report_scroll_other_requirement_is_added_to_each_scenario(self):
        other = (
            "Report has one page with vertical scroll. Please scroll, take a screenshot, "
            "and get the DOM features."
        )
        scenario = GeneratedScenario(
            id="report_page",
            page="Example Page",
            visual="all_visible_visuals",
            steps=[
                ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open the report."),
                ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for visuals."),
                ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
                ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Inspect the page."),
                ScenarioStep(action="extract_dom", target="report_page", ai_hint="Capture DOM features."),
            ],
            expect=[
                ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )
            ],
        )
        plan = ScenarioPlan(scenarios=[scenario])

        _add_custom_report_scroll_step(plan, other)
        actions = [step.action for step in scenario.steps]

        self.assertEqual(actions[5], "scroll_report_page")
        self.assertIn("screenshot", scenario.steps[5].ai_hint)
        self.assertIn("DOM features", scenario.steps[5].ai_hint)
        _validate_plan_requirements(plan, ["dom"], other=other)
        self.assertIn("scroll_report_page", _prompt([], ["dom"], other))

    def test_prompt_identifies_visual_before_interpreting_headers(self):
        prompt = _prompt([], ["columnHeaders", "rowHeaders"], "")

        self.assertIn("Visual-first rule", prompt)
        self.assertIn("associated with a visual indicate a table-like visual", prompt)
        self.assertIn("never as the visual's name", prompt)
        self.assertIn("same_row_headers", prompt)
        self.assertIn("Row headers are explicitly requested", prompt)
        self.assertIn("Allowed targets by action", prompt)

    def test_custom_other_row_header_request_becomes_a_deterministic_requirement(self):
        self.assertEqual(
            include_custom_requirements(
                ["dom", "visuals"],
                "please extract and compare row headers as well",
            ),
            ["dom", "visuals", "rowHeaders"],
        )

    def test_row_header_requirement_requires_explicit_scenario_expectation(self):
        steps = [
            ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open the report."),
            ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for visuals."),
            ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
            ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Inspect the page."),
            ScenarioStep(action="extract_dom", target="report_page", ai_hint="Capture the DOM."),
            ScenarioStep(
                action="execute_qa_workflow",
                target="report_page",
                ai_hint="Capture final row headers and compare them.",
            ),
        ]
        scenario = GeneratedScenario(
            id="report",
            page="Report",
            visual="all_visible_visuals",
            steps=steps,
            expect=[ScenarioExpectation(
                same_layout=True,
                same_visual_structure=True,
                same_interaction_controls=True,
            )],
        )
        plan = ScenarioPlan(scenarios=[scenario])

        with self.assertRaisesRegex(ScenarioPlanValidationError, "same_row_headers"):
            _validate_plan_requirements(
                plan,
                ["dom", "visuals", "rowHeaders"],
                use_midscene=True,
            )

        scenario.expect[0].same_row_headers = True
        _validate_plan_requirements(
            plan,
            ["dom", "visuals", "rowHeaders"],
            use_midscene=True,
        )

    def test_dom_validation_rejects_ambiguous_header_visual_associations(self):
        def tab(side):
            return {
                "tabName": "Report",
                "dom": {
                    "page": {"url": f"https://app.powerbi.com/{side}"},
                    "domFeatures": {"visualContainers": [{}, {}]},
                    "visuals": [
                        {"id": "visual-a", "title": "Table A"},
                        {"id": "visual-b", "title": "Table B"},
                    ],
                    "columnHeaders": [{"text": "Store"}],
                },
            }

        extraction = {"reports": [{"tabs": [tab("a")]}, {"tabs": [tab("b")]}]}
        with self.assertRaisesRegex(ValueError, "ambiguous 'columnHeaders'"):
            _validate_extraction_dom(extraction, ["columnHeaders"])

    def test_dom_validation_accepts_scoped_associations_without_accessible_visual_ids(self):
        association = "dom-visual-1"

        def tab(side):
            return {
                "tabName": "Report",
                "dom": {
                    "page": {"url": f"https://app.powerbi.com/{side}"},
                    "domFeatures": {"visualContainers": [{}, {}]},
                    "visuals": [
                        {"associatedVisual": "dom-visual-1"},
                        {"associatedVisual": "dom-visual-2"},
                    ],
                    "columnHeaders": [{
                        "text": "Store",
                        "associatedVisual": association,
                    }],
                },
            }

        for field in ("columnHeaders", "rowHeaders"):
            extraction = {"reports": [{"tabs": [tab("a")]}, {"tabs": [tab("b")]}]}
            for report in extraction["reports"]:
                report["tabs"][0]["dom"][field] = [{
                    "text": "Store",
                    "associatedVisual": association,
                }]
            _validate_extraction_dom(extraction, [field])

    def test_dom_validation_matches_header_association_to_stable_visual_identity(self):
        association = (
            "Day of Week Display|4 - Wednesday|5 - Thursday|6 - Friday|"
            "Building|Cases Selected|Paid Hours|Cases Per Hour"
        )

        def tab(side):
            return {
                "tabName": "Day of Week Insights",
                "dom": {
                    "page": {"url": f"https://app.powerbi.com/{side}"},
                    "visuals": [
                        {
                            "visualIdentity": association,
                            "visualIdentityStable": True,
                        },
                        {"id": "other-visual", "title": "Other Visual"},
                    ],
                    "columnHeaders": [{
                        "text": "Building",
                        "associatedVisual": association,
                        "associatedVisualStable": True,
                    }],
                },
            }

        extraction = {"reports": [{"tabs": [tab("a")]}, {"tabs": [tab("b")]}]}
        _validate_extraction_dom(extraction, ["columnHeaders"])

    def test_dom_validation_rejects_container_text_as_visual_identity(self):
        association = (
            "Scroll up Scroll down Scroll left Scroll right "
            "Fiscal Period 201805 Category Week Ending"
        )

        def tab(side):
            return {
                "tabName": "Report",
                "dom": {
                    "page": {"url": f"https://app.powerbi.com/{side}"},
                    "visuals": [
                        {
                            "id": "visual-a",
                            "visualTitle": "Sales by Region",
                            "visualIdentity": association,
                            "visualIdentityStable": False,
                        },
                        {"id": "visual-b", "visualTitle": "Sales Detail"},
                    ],
                    "columnHeaders": [{
                        "text": "201805",
                        "associatedVisual": association,
                    }],
                },
            }

        extraction = {"reports": [{"tabs": [tab("a")]}, {"tabs": [tab("b")]}]}
        with self.assertRaisesRegex(ValueError, "associated with unknown visual"):
            _validate_extraction_dom(extraction, ["columnHeaders"])

    def test_visual_target_identities_must_resolve_uniquely_on_both_dashboards(self):
        scenario = GeneratedScenario(
            id="report",
            page="Report",
            visual="Store Summary",
            steps=[
                ScenarioStep(
                    action="open_dashboard",
                    target="report_url",
                    ai_hint="Open the report.",
                ),
                ScenarioStep(
                    action="wait_for_render",
                    target="report_page",
                    ai_hint="Wait for visuals.",
                ),
                ScenarioStep(
                    action="clear_slicer_selections",
                    target="all_slicers",
                    ai_hint="Clear selected slicers.",
                ),
                ScenarioStep(
                    action="initial_discovery",
                    target="report_page",
                    ai_hint="Discover the page.",
                ),
                ScenarioStep(
                    action="extract_dom",
                    target="report_page",
                    ai_hint="Capture the DOM.",
                ),
                ScenarioStep(
                    action="extract_column_headers",
                    target="table_or_matrix",
                    target_id="Store Summary",
                    ai_hint="Extract headers from the identified table.",
                ),
            ],
            expect=[ScenarioExpectation(
                same_layout=True,
                same_visual_structure=True,
                same_interaction_controls=True,
            )],
        )
        inventory = [{
            "page_name": "Report",
            "dashboard_a": {"visual_targets": [{
                "identifiers": ["visual-a", "Store Summary"],
                "type": "Table",
            }]},
            "dashboard_b": {"visual_targets": [{
                "identifiers": ["visual-b", "Store Summary"],
                "type": "Table",
            }]},
        }]
        _validate_target_identities(ScenarioPlan(scenarios=[scenario]), inventory)

        inventory[0]["dashboard_b"]["visual_targets"][0]["identifiers"] = ["visual-b"]
        with self.assertRaisesRegex(ScenarioPlanValidationError, "must resolve"):
            _validate_target_identities(ScenarioPlan(scenarios=[scenario]), inventory)

    def test_missing_target_ids_are_filled_only_for_a_unique_shared_visual(self):
        target_id = "Sales by Region"
        visual_target = {
            "identifiers": [target_id],
            "actionableIdentifiers": [target_id],
            "type": "Column Chart",
            "containsDrillDownControls": True,
            "containsHierarchyControls": True,
        }
        inventory = [{
            "page_name": "Report",
            "dashboard_a": {"visual_targets": [dict(visual_target)]},
            "dashboard_b": {"visual_targets": [dict(visual_target)]},
        }]
        candidate = {
            "scenarios": [{
                "id": "report",
                "page": "Report",
                "visual": "all_visible_visuals",
                "steps": [
                    {"action": "open_dashboard", "target": "report_url", "ai_hint": "Open."},
                    {"action": "wait_for_render", "target": "report_page", "ai_hint": "Wait."},
                    {
                        "action": "clear_slicer_selections",
                        "target": "all_slicers",
                        "ai_hint": "Clear selections.",
                    },
                    {"action": "initial_discovery", "target": "report_page", "ai_hint": "Discover."},
                    {"action": "extract_dom", "target": "report_page", "ai_hint": "Capture DOM."},
                    {
                        "action": "find_drillable_visual",
                        "target": "visual_container",
                        "ai_hint": "Find the visual.",
                    },
                    {
                        "action": "drill_down",
                        "target": "visual_container",
                        "ai_hint": "Drill down.",
                    },
                    {
                        "action": "extract_drill_through",
                        "target": "visual_container",
                        "ai_hint": "Inspect drill-through.",
                    },
                    {
                        "action": "expand_hierarchy",
                        "target": "visual_container",
                        "ai_hint": "Expand one level.",
                    },
                ],
                "expect": [{
                    "same_layout": True,
                    "same_visual_structure": True,
                    "same_interaction_controls": True,
                }],
            }],
        }

        _fill_missing_target_ids(candidate, inventory)

        target_steps = candidate["scenarios"][0]["steps"][5:]
        self.assertEqual([step["target_id"] for step in target_steps], [target_id] * 4)
        plan = ScenarioPlan.model_validate(candidate)
        _validate_target_identities(plan, inventory)

    def test_missing_target_ids_are_not_guessed_when_multiple_visuals_match(self):
        target_ids = ["Sales by Region", "Sales by Category"]
        visual_targets = [
            {
                "identifiers": [target_id],
                "actionableIdentifiers": [target_id],
                "containsDrillDownControls": True,
            }
            for target_id in target_ids
        ]
        inventory = [{
            "page_name": "Report",
            "dashboard_a": {"visual_targets": [dict(target) for target in visual_targets]},
            "dashboard_b": {"visual_targets": [dict(target) for target in visual_targets]},
        }]
        candidate = {
            "scenarios": [{
                "page": "Report",
                "visual": "all_visible_visuals",
                "steps": [{
                    "action": "find_drillable_visual",
                    "target": "visual_container",
                    "ai_hint": "Find a drillable visual.",
                }],
            }],
        }

        _fill_missing_target_ids(candidate, inventory)

        self.assertNotIn("target_id", candidate["scenarios"][0]["steps"][0])

    def test_malformed_action_or_target_is_ignored_during_target_id_backfill(self):
        candidate = {
            "scenarios": [{
                "page": "Report",
                "steps": [
                    {"action": [], "target": "visual_container"},
                    {"action": "find_drillable_visual", "target": []},
                ],
            }],
        }

        _fill_missing_target_ids(candidate, [{"page_name": "Report"}])

        self.assertNotIn("target_id", candidate["scenarios"][0]["steps"][0])
        self.assertNotIn("target_id", candidate["scenarios"][0]["steps"][1])

    def test_drill_and_expansion_targets_require_live_capabilities_on_both_dashboards(self):
        target_id = "Sales by Region"
        scenario = GeneratedScenario(
            id="report",
            page="Report",
            visual=target_id,
            steps=[
                ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open report."),
                ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for visuals."),
                ScenarioStep(
                    action="clear_slicer_selections",
                    target="all_slicers",
                    ai_hint="Clear selected slicers.",
                ),
                ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Discover the page."),
                ScenarioStep(action="extract_dom", target="report_page", ai_hint="Capture the DOM."),
                ScenarioStep(
                    action="find_drillable_visual",
                    target="visual_container",
                    target_id=target_id,
                    ai_hint="Find the live drill control.",
                ),
                ScenarioStep(
                    action="drill_down",
                    target="visual_container",
                    target_id=target_id,
                    ai_hint="Drill down one level.",
                ),
                ScenarioStep(
                    action="expand_hierarchy",
                    target="visual_container",
                    target_id=target_id,
                    ai_hint="Expand one hierarchy level.",
                ),
            ],
            expect=[ScenarioExpectation(
                same_layout=True,
                same_visual_structure=True,
                same_interaction_controls=True,
            )],
        )
        inventory = [{
            "page_name": "Report",
            "dashboard_a": {"visual_targets": [{
                "identifiers": [target_id],
                "type": "Image",
                "containsDrillDownControls": True,
                "containsHierarchyControls": True,
            }]},
            "dashboard_b": {"visual_targets": [{
                "identifiers": [target_id],
                "type": "Image",
                "containsDrillDownControls": True,
                "containsHierarchyControls": True,
            }]},
        }]
        plan = ScenarioPlan(scenarios=[scenario])
        _validate_target_identities(plan, inventory)

        inventory[0]["dashboard_b"]["visual_targets"][0]["containsDrillDownControls"] = False
        with self.assertRaisesRegex(
            ScenarioPlanValidationError,
            "no live drill-down control on dashboard_b",
        ):
            _validate_target_identities(plan, inventory)

        inventory[0]["dashboard_b"]["visual_targets"][0]["containsDrillDownControls"] = True
        inventory[0]["dashboard_b"]["visual_targets"][0]["containsHierarchyControls"] = False
        with self.assertRaisesRegex(
            ScenarioPlanValidationError,
            "no live hierarchy expansion control on dashboard_b",
        ):
            _validate_target_identities(plan, inventory)

        prompt = _prompt([], ["dom", "drillDown", "drillExpand"], "")
        self.assertIn("containsDrillDownControls=true on both dashboards", prompt)
        self.assertIn("containsHierarchyControls=true on both dashboards", prompt)
        self.assertIn("never omit or set target_id to null for these visual actions", prompt)
        self.assertIn('"find_drillable_visual": ["visual_container"]', prompt)


class ScenarioRepairTests(unittest.IsolatedAsyncioTestCase):
    async def test_generation_repairs_one_invalid_plan_then_stops(self):
        calls = []

        async def generate_candidate(feedback):
            calls.append(feedback)
            if len(calls) == 1:
                raise ScenarioPlanValidationError("Scenario omitted extract_visuals.")
            return {"valid": True}

        plan, repairs = await _generate_with_bounded_repair(generate_candidate, 1)

        self.assertEqual(plan, {"valid": True})
        self.assertEqual(repairs, 1)
        self.assertEqual(len(calls), 2)
        self.assertIn("extract_visuals", calls[1])

    async def test_generation_fails_after_the_single_repair_is_invalid(self):
        calls = 0

        async def generate_candidate(_feedback):
            nonlocal calls
            calls += 1
            raise ScenarioPlanValidationError("Invalid candidate.")

        with self.assertRaisesRegex(ScenarioGenerationError, "after 1 bounded repair"):
            await _generate_with_bounded_repair(generate_candidate, 1)
        self.assertEqual(calls, 2)

    def test_slicer_option_scrolling_does_not_add_report_page_scroll(self):
        scenario = GeneratedScenario(
            id="slicer_options",
            page="Example Page",
            visual="all_visible_visuals",
            steps=[
                ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open the report."),
                ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for visuals."),
                ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
                ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Inspect the page."),
                ScenarioStep(action="extract_dom", target="report_page", ai_hint="Capture DOM features."),
            ],
            expect=[
                ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )
            ],
        )
        plan = ScenarioPlan(scenarios=[scenario])

        _add_custom_report_scroll_step(plan, "Scroll through slicer options.")

        self.assertNotIn("scroll_report_page", [step.action for step in scenario.steps])

    def test_midscene_workflow_action_is_required_after_dom_extraction(self):
        steps = [
            ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open the report."),
            ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait for visuals."),
            ScenarioStep(action="clear_slicer_selections", target="all_slicers", ai_hint="Clear selected slicers."),
            ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Inspect the page."),
            ScenarioStep(action="extract_dom", target="report_page", ai_hint="Capture DOM features."),
            ScenarioStep(
                action="execute_qa_workflow",
                target="current_report_page",
                ai_hint="Run the full dynamic workflow.",
            ),
        ]
        scenario = GeneratedScenario(
            id="complete_workflow",
            page="Example Page",
            visual="all_discovered_visuals",
            steps=steps,
            expect=[
                ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )
            ],
        )
        plan = ScenarioPlan(scenarios=[scenario])

        _validate_plan_requirements(plan, ["dom", "filters", "drillDown"], use_midscene=True)
        prompt = _prompt([], ["dom", "filters"], "", use_midscene=True)
        self.assertIn("exactly one execute_qa_workflow", prompt)
        self.assertIn("Go to the next level in the hierarchy", prompt)
        self.assertIn("Expand all down one level in the hierarchy", prompt)
        self.assertIn("click Drill up once per drilled level", prompt)
        self.assertIn("Do not use report Reset or clear slicers between these phases", prompt)
        self.assertIn("resets the report view once", prompt)
        self.assertIn("paired Playwright coordinator owns random filter selection", prompt)
        self.assertIn("floor(n / 2) + 1 cumulative selections", prompt)
        self.assertIn("common nonblank value", prompt)
        self.assertIn('Never select "(Blank)"', prompt)
        self.assertIn("Leave non-target slicers unchanged and verify their starting selections", prompt)
        self.assertIn("stop later mutations and record the step as Unable to Verify", prompt)

        scenario.steps[4], scenario.steps[5] = scenario.steps[5], scenario.steps[4]
        with self.assertRaisesRegex(ScenarioGenerationError, "after extract_dom"):
            _validate_plan_requirements(plan, ["dom"], use_midscene=True)

    def test_generated_workflow_hint_explains_drill_up_before_expansion(self):
        plan = ScenarioPlan(scenarios=[GeneratedScenario(
            id="report",
            page="Report",
            visual="all_visible_visuals",
            steps=[
                ScenarioStep(action="open_dashboard", target="report_url", ai_hint="Open report."),
                ScenarioStep(action="wait_for_render", target="report_page", ai_hint="Wait."),
                ScenarioStep(
                    action="clear_slicer_selections",
                    target="all_slicers",
                    ai_hint="Clear selections.",
                ),
                ScenarioStep(action="initial_discovery", target="report_page", ai_hint="Discover."),
                ScenarioStep(action="extract_dom", target="report_page", ai_hint="Extract DOM."),
                ScenarioStep(
                    action="execute_qa_workflow",
                    target="report_page",
                    ai_hint="Generic workflow hint.",
                ),
            ],
            expect=[ScenarioExpectation(
                same_layout=True,
                same_visual_structure=True,
                same_interaction_controls=True,
            )],
        )])

        _apply_workflow_ai_hint(
            plan,
            use_midscene=True,
            workflow_phases=["drillDown", "hierarchyExpansion", "filterScenarios"],
        )

        hint = next(
            step.ai_hint
            for step in plan.scenarios[0].steps
            if step.action == "execute_qa_workflow"
        )
        self.assertIn("capture each confirmed level", hint)
        self.assertIn("Drill up once per drilled level to the top", hint)
        self.assertIn("without report reset or slicer clearing", hint)
        self.assertIn(
            "a screenshot only at that final level",
            hint,
        )
        self.assertIn("selected cumulative filter scenarios", hint)

    def test_midscene_prompt_only_describes_selected_workflow_phases(self):
        prompt = _prompt(
            [],
            ["dom", "filters"],
            "",
            use_midscene=True,
            workflow_phases=["filterScenarios"],
        )

        self.assertIn('Selected interaction phases: ["filterScenarios"]', prompt)
        self.assertIn("paired Playwright coordinator owns random filter selection", prompt)
        self.assertIn("floor(n / 2) + 1 cumulative selections", prompt)
        self.assertNotIn("report view once before hierarchy phases", prompt)
        self.assertNotIn("Go to the next level in the hierarchy", prompt)
        self.assertNotIn("Expand all down one level in the hierarchy", prompt)

    def test_more_options_action_is_rejected_by_scenario_schema(self):
        with self.assertRaises(ValidationError):
            ScenarioStep(
                action="extract_more_options_menus",
                target="all_visuals",
                ai_hint="Open every menu.",
            )

    def test_slicer_option_capture_action_must_match_selected_requirements(self):
        scenario = GeneratedScenario(
            id="slicer_options",
            page="Example Page",
            visual="all_visible_visuals",
            steps=[
                ScenarioStep(
                    action="open_dashboard",
                    target="report_url",
                    ai_hint="Open both reports.",
                ),
                ScenarioStep(
                    action="wait_for_render",
                    target="report_page",
                    ai_hint="Wait for rendering.",
                ),
                ScenarioStep(
                    action="clear_slicer_selections",
                    target="all_slicers",
                    ai_hint="Clear selected slicers.",
                ),
                ScenarioStep(
                    action="initial_discovery",
                    target="report_page",
                    ai_hint="Discover the page.",
                ),
                ScenarioStep(
                    action="extract_dom",
                    target="report_page",
                    ai_hint="Inspect the DOM.",
                ),
                ScenarioStep(
                    action="extract_filter_options",
                    target="report_page",
                    ai_hint="Scroll slicer options without changing selections.",
                ),
            ],
            expect=[
                ScenarioExpectation(
                    same_layout=True,
                    same_visual_structure=True,
                    same_interaction_controls=True,
                )
            ],
        )
        plan = ScenarioPlan(scenarios=[scenario])

        _validate_plan_requirements(plan, ["dom", "filterOptions"])
        with self.assertRaisesRegex(
            ScenarioGenerationError,
            "actions for unselected requirements: extract_filter_options",
        ):
            _validate_plan_requirements(plan, ["dom"])


if __name__ == "__main__":
    unittest.main()
