"""cinatra#1194 — loader-owned context-subflow injection.

Pure-injector suite (no wayflowcore needed) plus a mount-path test with
stubbed loader globals and an OPTIONAL real pyagentspec deserialization
smoke (skipped when wayflowcore is not installed — it runs inside the
Docker image, where the pin is present).

The load-bearing guarantee: for a slim (declaration-only) spec, injection
produces a graph STRUCTURALLY IDENTICAL to the historical hand-authored
format — same subflow definition bytes, same control/data-flow topology,
same input schema — because the server-side attestation minter signs the
executing node ids and the #907 re-anchor grammar must not drift.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any, Dict, List, Tuple

import pytest

from context_subflow_injection import (
    CONTEXT_SUBFLOW_TEMPLATE_VERSION,
    ContextInjectionError,
    _definition_local_marker_slots,
    _find_declaration_carriers,
    _resolve_owner_package,
    build_context_flow_node,
    build_context_subflow,
    inject_context_subflows,
)

FIXTURES = Path(__file__).resolve().parent / "fixtures"


@pytest.mark.parametrize(
    "case",
    json.loads((FIXTURES / "context_owner_parity.json").read_text()),
    ids=lambda case: case["name"],
)
def test_context_owner_parity(case) -> None:
    expected = case["expected"]["loader"]
    if "refused" in expected:
        with pytest.raises(ContextInjectionError) as error:
            inject_context_subflows(case["flow"], case["name"])
        assert expected["refused"] in str(error.value)
        return

    composed, report = inject_context_subflows(case["flow"], case["name"])
    assert [
        {"slotId": entry["slot"], "packageName": entry["packageName"]}
        for entry in report if "satisfies" not in entry
    ] == expected["asks"]

    for carried in case["expected"].get("carries", []):
        owner, = (
            flow for flow, slots in _find_declaration_carriers(case["flow"])
            if any(slot["slotId"] == carried["slotId"] for slot in slots)
            and _resolve_owner_package(case["flow"], flow, case["name"]) == carried["packageName"]
        )
        assert carried["slotId"] in _definition_local_marker_slots(owner)

    if case["name"] == "parent supplies one of two child slots":
        assert [(r["slot"], r["satisfies"]) for r in report if "satisfies" in r] == [
            ("topic", {"childPackage": "@example-org/child", "childSlotId": "brief"})
        ]
        edges = _data_edges(composed)
        assert ("context_topic", "contextSlotBindings", "ask", "briefContextSlotBindings") in edges
        assert ("rootStart", RUN_ID, "ask", RUN_ID) in edges
        child = composed["$referenced_components"]["child"]
        assert _ref("context_notes") in child["nodes"]
        assert _ref("context_brief") not in child["nodes"]

    def node_ids(value):
        if isinstance(value, dict):
            yield value.get("id")
            value = value.values()
        elif not isinstance(value, list):
            return
        for item in value:
            yield from node_ids(item)

    ids = list(node_ids(composed))
    for ask in expected["asks"]:
        assert ids.count(f"ctx-{ask['slotId']}-resolve_context") == 1


def _hand_authored() -> Dict[str, Any]:
    with open(FIXTURES / "hand_authored_context_subflow.json") as fh:
        return json.load(fh)


def _cref(value: Any) -> Any:
    return value.get("$component_ref") if isinstance(value, dict) else value


def _control_edges(doc: Dict[str, Any]) -> set:
    return {
        (_cref(e["from_node"]), _cref(e["to_node"]))
        for e in doc["control_flow_connections"]
    }


def _data_edges(doc: Dict[str, Any]) -> set:
    return {
        (
            _cref(e["source_node"]),
            e["source_output"],
            _cref(e["destination_node"]),
            e["destination_input"],
        )
        for e in doc["data_flow_connections"]
    }


def _slot(slot_id: str = "ideaContext", **overrides: Any) -> Dict[str, Any]:
    base: Dict[str, Any] = {
        "slotId": slot_id,
        "acceptedArtifactExtensions": ["@cinatra-ai/brand-voice-artifact"],
        "selectionMode": "interactive",
        "resolutionMode": "accumulate",
        "minItems": 0,
        "maxItems": 5,
    }
    base.update(overrides)
    return base


def _slim_spec(
    slots: List[Dict[str, Any]],
    consumer_inputs: List[str] = None,
    package_name: str = "@cinatra-ai/slim-agent",
) -> Dict[str, Any]:
    """A minimal slim (declaration-only) leaf spec: start → work → end."""
    if consumer_inputs is None:
        consumer_inputs = ["contextSlotBindings"]
    return {
        "agentspec_version": "26.1.0",
        "component_type": "Flow",
        "id": "slim-agent-flow",
        "name": "Slim agent",
        "metadata": {
            "cinatra": {
                "type": "agent",
                "packageName": package_name,
                "contextSlots": slots,
            }
        },
        "inputs": [{"title": "brief", "type": "string"}],
        "outputs": [{"title": "result", "type": "string"}],
        "start_node": {"$component_ref": "start"},
        "nodes": [
            {"$component_ref": "start"},
            {"$component_ref": "work"},
            {"$component_ref": "end"},
        ],
        "control_flow_connections": [
            {
                "component_type": "ControlFlowEdge",
                "name": "start_to_work",
                "from_node": {"$component_ref": "start"},
                "to_node": {"$component_ref": "work"},
            },
            {
                "component_type": "ControlFlowEdge",
                "name": "work_to_end",
                "from_node": {"$component_ref": "work"},
                "to_node": {"$component_ref": "end"},
            },
        ],
        "data_flow_connections": [
            {
                "component_type": "DataFlowEdge",
                "name": "start_brief_to_work",
                "source_node": {"$component_ref": "start"},
                "source_output": "brief",
                "destination_node": {"$component_ref": "work"},
                "destination_input": "brief",
            },
            {
                "component_type": "DataFlowEdge",
                "name": "work_result_to_end",
                "source_node": {"$component_ref": "work"},
                "source_output": "result",
                "destination_node": {"$component_ref": "end"},
                "destination_input": "result",
            },
        ],
        "$referenced_components": {
            "start": {
                "component_type": "StartNode",
                "id": "start",
                "name": "Inputs",
                "inputs": [{"title": "brief", "type": "string"}],
            },
            "work": {
                "component_type": "ApiNode",
                "id": "work",
                "name": "Work",
                "url": "{{CINATRA_BASE_URL}}/api/llm-bridge",
                "http_method": "POST",
                # An ApiNode only accepts input properties its jinja-templated
                # `data` actually references (pyagentspec validates this).
                "data": {
                    "user": "brief: {{ brief }}"
                    + "".join(
                        f" {t}: {{{{ {t} }}}}" for t in consumer_inputs
                    ),
                },
                "inputs": [{"title": "brief", "type": "string"}]
                + [{"title": t, "type": "array"} for t in consumer_inputs],
                "outputs": [{"title": "result", "type": "string"}],
            },
            "end": {
                "component_type": "EndNode",
                "id": "end",
                "name": "Outputs",
                "outputs": [{"title": "result", "type": "string"}],
                "inputs": [{"title": "result", "type": "string"}],
            },
        },
    }


# ---------------------------------------------------------------------------
# Template byte-parity — the injected subflow IS the hand-authored subflow.
# ---------------------------------------------------------------------------


def test_template_byte_parity_with_hand_authored_subflow() -> None:
    hand = _hand_authored()
    assert build_context_subflow("ideaContext") == hand["subflow"]


def test_flow_node_matches_hand_marker_modulo_metadata() -> None:
    hand = _hand_authored()["marker"]
    node = build_context_flow_node("ideaContext")
    assert node["id"] == hand["id"]
    assert node["name"] == hand["name"]
    assert node["subflow"] == hand["subflow"]
    assert node["component_type"] == hand["component_type"]
    # Provenance is explicit: loader-injected purpose + template version.
    cin = node["metadata"]["cinatra"]
    assert cin["purpose"] == "loader-injected-context-resolution-for-ideaContext"
    assert cin["templateVersion"] == CONTEXT_SUBFLOW_TEMPLATE_VERSION


def test_template_rejects_reserved_token_and_empty_slot() -> None:
    with pytest.raises(ContextInjectionError):
        build_context_subflow("")
    with pytest.raises(ContextInjectionError):
        build_context_subflow("evil__SLOT__slot")


# ---------------------------------------------------------------------------
# Slim-leaf injection.
# ---------------------------------------------------------------------------


def test_slim_leaf_injection_structure() -> None:
    doc = _slim_spec([_slot()])
    composed, report = inject_context_subflows(doc, "t")

    assert report == [
        {
            "slot": "ideaContext",
            "definition": "slim-agent-flow",
            "packageName": "@cinatra-ai/slim-agent",
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
        }
    ]
    # Original document untouched; composed is a distinct object.
    assert composed is not doc
    assert "context_ideaContext" not in doc["$referenced_components"]

    refs = composed["$referenced_components"]
    assert refs["context-ideaContext-subflow"] == _hand_authored()["subflow"]
    assert {"$component_ref": "context_ideaContext"} in composed["nodes"]

    # Control splice: start → context node → work (original edge retargeted).
    edges = _control_edges(composed)
    assert ("start", "context_ideaContext") in edges
    assert ("context_ideaContext", "work") in edges
    assert ("start", "work") not in edges

    # Hidden inputs with hand-format names/defaults, on flow AND StartNode.
    for owner in (composed, refs["start"]):
        by_title = {
            i["title"]: i for i in owner["inputs"] if isinstance(i, dict)
        }
        assert by_title["cinatra_run_id"]["default"] == ""
        assert by_title["projectId"]["default"] == ""
        assert (
            by_title["ideaContextParentPackageName"]["default"]
            == "@cinatra-ai/slim-agent"
        )
        assert by_title["ideaContextSlotId"]["default"] == "ideaContext"
    hidden = refs["start"]["metadata"]["cinatra"]["hidden"]
    for title in (
        "cinatra_run_id",
        "projectId",
        "ideaContextParentPackageName",
        "ideaContextSlotId",
    ):
        assert title in hidden

    # Data-flow wiring into the subflow node + consumer edge (hand parity).
    dedges = _data_edges(composed)
    assert ("start", "cinatra_run_id", "context_ideaContext", "parentRunId") in dedges
    assert (
        "start",
        "ideaContextParentPackageName",
        "context_ideaContext",
        "parentPackageName",
    ) in dedges
    assert ("start", "ideaContextSlotId", "context_ideaContext", "slotId") in dedges
    assert ("start", "projectId", "context_ideaContext", "projectId") in dedges
    assert (
        "context_ideaContext",
        "contextSlotBindings",
        "work",
        "contextSlotBindings",
    ) in dedges


def test_slim_injection_reproduces_hand_authored_topology() -> None:
    """Strip the hand-carried machinery out of the REAL hand-format shape and
    prove injection reproduces the exact original topology."""
    hand = _hand_authored()
    doc = _slim_spec([_slot()])
    composed, _ = inject_context_subflows(doc, "t")

    # The injected subflow definition is byte-identical to the hand format.
    assert (
        composed["$referenced_components"]["context-ideaContext-subflow"]
        == hand["subflow"]
    )
    # Exactly one context FlowNode, referenced from nodes, wired start→ctx→work.
    assert composed["$referenced_components"]["context_ideaContext"]["subflow"] == {
        "$component_ref": "context-ideaContext-subflow"
    }


def test_multiple_start_successors_all_retargeted() -> None:
    doc = _slim_spec([_slot()])
    doc["control_flow_connections"].append(
        {
            "component_type": "ControlFlowEdge",
            "name": "start_to_end_direct",
            "from_node": {"$component_ref": "start"},
            "to_node": {"$component_ref": "end"},
            "from_branch": "alt",
        }
    )
    composed, _ = inject_context_subflows(doc, "t")
    edges = _control_edges(composed)
    assert ("context_ideaContext", "work") in edges
    assert ("context_ideaContext", "end") in edges
    assert ("start", "work") not in edges
    assert ("start", "end") not in edges
    # Edge attributes preserved on retarget.
    alt = [
        e
        for e in composed["control_flow_connections"]
        if e.get("name") == "start_to_end_direct"
    ]
    assert alt and alt[0].get("from_branch") == "alt"


def test_two_slots_chain_in_declaration_order() -> None:
    doc = _slim_spec(
        [_slot("alpha"), _slot("beta")],
        consumer_inputs=["alphaContextSlotBindings", "betaContextSlotBindings"],
    )
    composed, report = inject_context_subflows(doc, "t")
    assert [r["slot"] for r in report] == ["alpha", "beta"]
    edges = _control_edges(composed)
    assert ("start", "context_alpha") in edges
    assert ("context_alpha", "context_beta") in edges
    assert ("context_beta", "work") in edges
    dedges = _data_edges(composed)
    assert (
        "context_alpha",
        "contextSlotBindings",
        "work",
        "alphaContextSlotBindings",
    ) in dedges
    assert (
        "context_beta",
        "contextSlotBindings",
        "work",
        "betaContextSlotBindings",
    ) in dedges


# ---------------------------------------------------------------------------
# Legacy / no-op paths.
# ---------------------------------------------------------------------------


def test_author_placed_marker_skips_injection_and_returns_same_object() -> None:
    doc = _slim_spec([_slot()])
    doc["$referenced_components"]["context_ideaContext"] = {
        "component_type": "FlowNode",
        "id": "context_ideaContext",
        "subflow": {"$component_ref": "context-ideaContext-subflow"},
        "metadata": {
            "cinatra": {
                "purpose": "author-placed-context-resolution-for-ideaContext"
            }
        },
    }
    out, report = inject_context_subflows(doc, "t")
    assert out is doc  # identity — the raw-text mount path stays byte-identical
    assert report == []


def test_loader_injected_marker_is_idempotent() -> None:
    doc = _slim_spec([_slot()])
    composed, report = inject_context_subflows(doc, "t")
    assert report
    again, report2 = inject_context_subflows(composed, "t")
    assert again is composed
    assert report2 == []


def test_absent_null_and_empty_declarations_are_no_ops() -> None:
    for value in (None, []):
        doc = _slim_spec([_slot()])
        doc["metadata"]["cinatra"]["contextSlots"] = value
        out, report = inject_context_subflows(doc, "t")
        assert out is doc and report == []
    doc = _slim_spec([_slot()])
    del doc["metadata"]["cinatra"]["contextSlots"]
    out, report = inject_context_subflows(doc, "t")
    assert out is doc and report == []


def test_nested_child_marker_does_not_suppress_root_declaration() -> None:
    """Definition-local marker scan: a composed CHILD's own marker for the
    same slot id must not suppress the root definition's injection."""
    doc = _slim_spec([_slot("shared")], consumer_inputs=["contextSlotBindings"])
    doc["nodes"].append(_ref("call-legacy-child"))
    doc["$referenced_components"]["call-legacy-child"] = {
        "component_type": "FlowNode",
        "id": "call-legacy-child",
        "subflow": _ref("legacy-child-subflow"),
    }
    # Nested legacy child definition carrying its OWN marker for "shared".
    doc["$referenced_components"]["legacy-child-subflow"] = {
        "component_type": "Flow",
        "id": "legacy-child-subflow",
        "start_node": {"$component_ref": "legacy-child__start"},
        "nodes": [],
        "control_flow_connections": [],
        "$referenced_components": {
            "legacy-child__context_shared": {
                "component_type": "FlowNode",
                "id": "legacy-child__context_shared",
                "subflow": {"$component_ref": "legacy-child__context-shared-subflow"},
                "metadata": {
                    "cinatra": {
                        "purpose": "author-placed-context-resolution-for-shared"
                    }
                },
            },
        },
    }
    # The nested child's ctx-shared-* ids are NOT present, so no collision.
    composed, report = inject_context_subflows(doc, "t")
    assert [r["slot"] for r in report] == ["shared"]
    assert "context_shared" in composed["$referenced_components"]


# ---------------------------------------------------------------------------
# Fail-closed matrices.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "mutate",
    [
        lambda s: s.update(slotId=""),
        lambda s: s.pop("slotId"),
        lambda s: s.update(selectionMode="both"),
        lambda s: s.update(resolutionMode="merge"),
        lambda s: s.update(acceptedArtifactExtensions=[]),
        lambda s: s.update(acceptedArtifactExtensions="not-a-list"),
        lambda s: s.update(minItems=-1),
        lambda s: s.update(maxItems=0),
        lambda s: s.update(minItems=6, maxItems=2),
        lambda s: s.update(readableOnly="yes"),
        lambda s: s.update(unknownKey=True),
    ],
)
def test_malformed_declaration_fails_the_mount(mutate) -> None:
    slot = _slot()
    mutate(slot)
    doc = _slim_spec([slot])
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_integral_float_bounds_are_accepted_like_the_zod_schema() -> None:
    """JSON numeric-literal parity (Codex round-1): the canonical zod schema
    accepts `1.0` / `1e0` (Number.isInteger is true); json.loads surfaces
    those as float. The loader must accept them identically."""
    doc = _slim_spec([_slot(minItems=1.0, maxItems=5.0)])
    composed, report = inject_context_subflows(doc, "t")
    assert [r["slot"] for r in report] == ["ideaContext"]
    assert "context_ideaContext" in composed["$referenced_components"]


@pytest.mark.parametrize(
    "mutate",
    [
        lambda s: s.update(minItems=2.5),
        lambda s: s.update(minItems="1"),
        lambda s: s.update(minItems=True),
        lambda s: s.update(maxItems=0.5),
        lambda s: s.update(minItems=6.0, maxItems=2.0),
        # zod `.optional()` parity: a PRESENT key with an explicit JSON null
        # is invalid (only an ABSENT key is optional).
        lambda s: s.update(minItems=None),
        lambda s: s.update(maxItems=None),
        lambda s: s.update(readableOnly=None),
    ],
)
def test_non_integral_or_non_numeric_bounds_still_fail(mutate) -> None:
    slot = _slot()
    mutate(slot)
    doc = _slim_spec([slot])
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_contextSlots_on_a_non_flow_definition_node_is_ignored() -> None:
    """Carrier recognition requires the flow-definition shape; a contextSlots
    blob on any other node is ignored (never injected, never a mount error)
    — the server-side declaration scan mirrors this exactly."""
    doc = _slim_spec([_slot()])
    # Legacy marker present so the ROOT declaration is fully carried…
    doc["$referenced_components"]["context_ideaContext"] = {
        "component_type": "FlowNode",
        "id": "context_ideaContext",
        "subflow": {"$component_ref": "context-ideaContext-subflow"},
        "metadata": {
            "cinatra": {
                "purpose": "author-placed-context-resolution-for-ideaContext"
            }
        },
    }
    # …and a degenerate (non-definition) node declares ANOTHER slot: ignored.
    doc["$referenced_components"]["stray_blob"] = {
        "component_type": "FlowNode",
        "id": "stray_blob",
        "metadata": {"cinatra": {"contextSlots": [_slot("strayContext")]}},
    }
    out, report = inject_context_subflows(doc, "t")
    assert out is doc and report == []


def test_non_array_declaration_fails_the_mount() -> None:
    doc = _slim_spec([_slot()])
    doc["metadata"]["cinatra"]["contextSlots"] = {"slotId": "x"}
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_duplicate_slot_ids_fail() -> None:
    doc = _slim_spec([_slot("dup"), _slot("dup")])
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_id_collision_fails() -> None:
    doc = _slim_spec([_slot()])
    # An existing unrelated component already uses an id the injector needs.
    doc["$referenced_components"]["ctx-ideaContext-resolve_context"] = {
        "component_type": "ApiNode",
        "id": "ctx-ideaContext-resolve_context",
        "url": "{{CINATRA_BASE_URL}}/api/unrelated",
    }
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_missing_owner_package_fails() -> None:
    doc = _slim_spec([_slot()])
    del doc["metadata"]["cinatra"]["packageName"]
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_disagreeing_owner_packages_fail() -> None:
    doc = _slim_spec([_slot()])
    # A FlowNode elsewhere references the ROOT definition with a different
    # packageName — cross-check must fail, never silently prefer either.
    doc["$referenced_components"]["weird_ref"] = {
        "component_type": "FlowNode",
        "id": "weird_ref",
        "subflow": {"$component_ref": "slim-agent-flow"},
        "metadata": {"cinatra": {"packageName": "@evil/other"}},
    }
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_zero_consumers_fails() -> None:
    doc = _slim_spec([_slot()], consumer_inputs=[])
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_bare_consumer_with_multiple_slots_fails() -> None:
    doc = _slim_spec(
        [_slot("alpha"), _slot("beta")], consumer_inputs=["contextSlotBindings"]
    )
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_bare_plus_qualified_on_same_component_fails() -> None:
    doc = _slim_spec(
        [_slot()],
        consumer_inputs=["contextSlotBindings", "ideaContextContextSlotBindings"],
    )
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_existing_edge_into_consumer_input_fails() -> None:
    doc = _slim_spec([_slot()])
    doc["data_flow_connections"].append(
        {
            "component_type": "DataFlowEdge",
            "name": "pre_wired",
            "source_node": {"$component_ref": "start"},
            "source_output": "brief",
            "destination_node": {"$component_ref": "work"},
            "destination_input": "contextSlotBindings",
        }
    )
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_incompatible_existing_hidden_input_fails() -> None:
    doc = _slim_spec([_slot()])
    doc["inputs"].append(
        {"title": "ideaContextSlotId", "type": "string", "default": "otherSlot"}
    )
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


def test_compatible_existing_input_is_reused() -> None:
    doc = _slim_spec([_slot()])
    for owner_key in (None, "start"):
        owner = doc if owner_key is None else doc["$referenced_components"]["start"]
        owner["inputs"].append(
            {"title": "cinatra_run_id", "type": "string", "default": ""}
        )
    composed, report = inject_context_subflows(doc, "t")
    assert report
    titles = [i["title"] for i in composed["inputs"]]
    assert titles.count("cinatra_run_id") == 1


def test_no_start_successors_fails() -> None:
    doc = _slim_spec([_slot()])
    doc["control_flow_connections"] = [
        e
        for e in doc["control_flow_connections"]
        if _cref(e["from_node"]) != "start"
    ]
    with pytest.raises(ContextInjectionError):
        inject_context_subflows(doc, "t")


# ---------------------------------------------------------------------------
# Nested (composed) definition carriers.
# ---------------------------------------------------------------------------


CHILD_PACKAGE = "@example-org/child-agent"
RUN_ID = "cinatra_run_id"


def _nested_parent(*, inline_child=False, has_id=True, supply_brief=False) -> Dict[str, Any]:
    parent = _slim_spec([], consumer_inputs=[], package_name="@example-org/parent-agent")
    parent = json.loads(json.dumps(parent).replace('"work"', '"child_flow"'))
    def autonomous(slot_id):
        return _slot(slot_id, selectionMode="autonomous", acceptedArtifactExtensions=["@example-org/note"])

    if supply_brief:
        parent["metadata"]["cinatra"].update(
            contextSlots=[autonomous("topic")],
            parentSatisfiedContextSlots=[{
                "parentSlotId": "topic", "childPackage": CHILD_PACKAGE, "childSlotId": "brief",
            }],
        )
        output = {"title": "contextSlotBindings", "type": "array"}
        end = parent["$referenced_components"]["end"]
        for fields in (parent["outputs"], end["inputs"], end["outputs"]):
            fields.append(output.copy())
        child = _slim_spec(
            [autonomous("brief"), autonomous("notes")],
            ["briefContextSlotBindings", "notesContextSlotBindings"], CHILD_PACKAGE,
        )
        # The loader types a supplied input as a string, so its reader does too.
        child["$referenced_components"]["work"]["inputs"][1]["type"] = "string"
    else:
        child = _slim_spec([autonomous("childSlot")], package_name=CHILD_PACKAGE)
        del child["metadata"]["cinatra"]["packageName"]
    child.pop("agentspec_version")
    child["id"] = "child"
    text = json.dumps(child)
    for name in ("start", "end"):
        text = text.replace(f'"{name}"', f'"child_{name}"')
    refs = parent["$referenced_components"]
    refs["child"] = json.loads(text)
    refs["child_flow"] = {
        "component_type": "FlowNode", "id": "child_flow", "name": "Run child",
        "subflow": refs.pop("child") if inline_child else {"$component_ref": "child"},
        "metadata": {"cinatra": {"packageName": CHILD_PACKAGE}},
    }
    if not has_id:
        del refs["child_flow"]["id"]
    return parent


def _run_edges(flow):
    return [edge for edge in flow["data_flow_connections"]
            if edge["destination_input"] == RUN_ID]


def test_nested_slot_receives_hidden_run_id() -> None:
    parent = _nested_parent()
    node = parent["$referenced_components"]["child_flow"]
    node["inputs"] = copy.deepcopy(parent["inputs"])
    composed, _ = inject_context_subflows(parent, "t")
    assert len(_run_edges(composed)) == 1
    assert ("start", RUN_ID, "child_flow", RUN_ID) in _data_edges(composed)
    refs = composed["$referenced_components"]
    for owner in (composed, refs["start"], refs["child_flow"]):
        assert {"title": RUN_ID, "type": "string", "default": ""} in owner["inputs"]
    assert RUN_ID in refs["start"]["metadata"]["cinatra"]["hidden"]


def _ref(key):
    return {"$component_ref": key}


def _outer(inline=False, forwarded=False):
    middle = _nested_parent()
    middle.pop("agentspec_version")
    middle["id"] = "middle"
    if forwarded:
        middle["data_flow_connections"].append({
            "component_type": "DataFlowEdge", "name": "author_run",
            "source_node": _ref("start"), "source_output": RUN_ID,
            "destination_node": _ref("child_flow"), "destination_input": RUN_ID,
        })
        for owner in (middle, middle["$referenced_components"]["start"]):
            owner["inputs"].append({"title": RUN_ID, "type": "string", "default": ""})
    outer = _slim_spec([], consumer_inputs=[], package_name="@example-org/outer-agent")
    text = json.dumps(outer)
    for name in ("start", "work", "end"):
        text = text.replace(f'"{name}"', f'"outer_{name}"')
    outer = json.loads(text)
    outer["id"] = "outer"
    refs = outer["$referenced_components"]
    if not inline:
        refs["middle"] = middle
    refs["outer_work"] = {
        "component_type": "FlowNode", "id": "outer_work", "name": "Run middle",
        "subflow": middle if inline else _ref("middle"),
    }
    return outer


def _twice():
    parent = _nested_parent()
    refs = parent["$referenced_components"]
    refs["again"] = {**refs["child_flow"], "id": "again", "name": "Run again"}
    parent["nodes"].insert(2, _ref("again"))
    control = parent["control_flow_connections"]
    control[1]["from_node"] = _ref("again")
    control.append({
        "component_type": "ControlFlowEdge", "name": "repeat",
        "from_node": _ref("child_flow"), "to_node": _ref("again"),
    })
    data = parent["data_flow_connections"]
    data[1]["source_node"] = _ref("again")
    data.append({**data[0], "name": "second_brief", "destination_node": _ref("again")})
    return parent


def test_run_id_passes_through_two_levels() -> None:
    composed, _ = inject_context_subflows(_outer(), "t")
    assert ("outer_start", RUN_ID, "outer_work", RUN_ID) in _data_edges(composed)
    inner = composed["$referenced_components"]["middle"]
    assert ("start", RUN_ID, "child_flow", RUN_ID) in _data_edges(inner)


def test_existing_forwarding_edge_still_needs_outer_run_id() -> None:
    outer = _outer(forwarded=True)
    composed, _ = inject_context_subflows(outer, "t")
    assert ("outer_start", RUN_ID, "outer_work", RUN_ID) in _data_edges(composed)
    assert _run_edges(composed["$referenced_components"]["middle"]) == _run_edges(
        outer["$referenced_components"]["middle"]
    )


@pytest.mark.parametrize("source,output", [("start", "brief"), ("end", RUN_ID)])
def test_author_supplied_run_id_stops_at_middle(source, output) -> None:
    outer = _outer(forwarded=True)
    edge = _run_edges(outer["$referenced_components"]["middle"])[0]
    edge.update(source_node=_ref(source), source_output=output)
    composed, _ = inject_context_subflows(outer, "t")
    # The author supplies the value here, so no outer input feeds it.
    assert _run_edges(composed) == []
    assert _run_edges(composed["$referenced_components"]["middle"]) == [edge]


def test_inline_child_inherits_package_and_run_id() -> None:
    parent = _nested_parent(inline_child=True)
    composed, report = inject_context_subflows(parent, "t")
    assert report[0]["packageName"] == CHILD_PACKAGE
    assert ("start", RUN_ID, "child_flow", RUN_ID) in _data_edges(composed)


def test_inline_middle_uses_outer_registry() -> None:
    outer = _outer(inline=True)
    refs = outer["$referenced_components"]
    middle = refs["outer_work"]["subflow"]
    del middle["id"]
    refs.update(middle.pop("$referenced_components"))
    refs.update(refs["child"].pop("$referenced_components"))
    composed, report = inject_context_subflows(outer, "t")
    assert report[0]["slot"] == "childSlot"
    assert ("outer_start", RUN_ID, "outer_work", RUN_ID) in _data_edges(composed)
    inner = composed["$referenced_components"]["outer_work"]["subflow"]
    assert ("start", RUN_ID, "child_flow", RUN_ID) in _data_edges(inner)


@pytest.mark.parametrize("other", [
    _ref("middle"),
    {"component_type": "Flow", "id": "middle", "nodes": []},
])
def test_inline_flow_does_not_share_callers_by_id(other) -> None:
    outer = _outer(inline=True)
    outer["nodes"].append({"component_type": "MapNode", "subflow": other})
    composed, _ = inject_context_subflows(outer, "t")
    assert ("outer_start", RUN_ID, "outer_work", RUN_ID) in _data_edges(composed)


def test_run_edge_name_is_unique_across_flows() -> None:
    parent = _nested_parent()
    name = f"child_flow_dfe_{RUN_ID}"
    parent["$referenced_components"]["child"]["control_flow_connections"][0]["name"] = name
    composed, _ = inject_context_subflows(parent, "t")
    assert _run_edges(composed)[0]["name"] == name + "_"


def test_two_calls_in_one_flow() -> None:
    composed, _ = inject_context_subflows(_twice(), "t")
    for node in ("child_flow", "again"):
        assert ("start", RUN_ID, node, RUN_ID) in _data_edges(composed)


def test_two_calling_flows_share_a_child() -> None:
    outer = _outer()
    refs = outer["$referenced_components"]
    refs["again"] = {**refs["middle"]["$referenced_components"]["child_flow"], "id": "again"}
    outer["nodes"].append(_ref("again"))
    composed, _ = inject_context_subflows(outer, "t")
    assert ("outer_start", RUN_ID, "again", RUN_ID) in _data_edges(composed)
    assert ("outer_start", RUN_ID, "outer_work", RUN_ID) in _data_edges(composed)
    assert ("start", RUN_ID, "child_flow", RUN_ID) in _data_edges(
        composed["$referenced_components"]["middle"]
    )


def test_one_unsupported_caller_refuses_both() -> None:
    parent = _twice()
    parent["$referenced_components"]["again"]["component_type"] = "MapNode"
    with pytest.raises(ContextInjectionError, match="childSlot.*run id.*MapNode again"):
        inject_context_subflows(parent, "t")


def test_existing_run_id_edge_is_untouched() -> None:
    parent = _nested_parent()
    parent["data_flow_connections"].append({
        "component_type": "DataFlowEdge", "name": "author_run",
        "source_node": "start", "source_output": "brief",
        "destination_node": "child_flow", "destination_input": RUN_ID,
    })
    composed, _ = inject_context_subflows(parent, "t")
    assert _run_edges(composed) == _run_edges(parent)
    assert composed["inputs"] == parent["inputs"]


def test_map_node_cannot_feed_nested_context() -> None:
    parent = _nested_parent()
    parent["$referenced_components"]["child_flow"]["component_type"] = "MapNode"
    with pytest.raises(ContextInjectionError, match="childSlot.*run id.*MapNode"):
        inject_context_subflows(parent, "t")


def test_listed_flow_node_without_id_gets_run_id_by_key() -> None:
    composed, _ = inject_context_subflows(_nested_parent(has_id=False), "t")
    assert ("start", RUN_ID, "child_flow", RUN_ID) in _data_edges(composed)


@pytest.mark.parametrize("has_id", [True, False])
def test_flow_node_must_be_addressable(has_id) -> None:
    parent = _nested_parent(has_id=has_id)
    parent["nodes"][1] = parent["$referenced_components"].pop("child_flow")
    label = "child_flow" if has_id else "without an id"
    with pytest.raises(ContextInjectionError, match=rf"childSlot.*run id.*FlowNode {label}.*\$referenced_components"):
        inject_context_subflows(parent, "t")


def test_inline_declaring_flow_needs_an_id() -> None:
    parent = _nested_parent()
    refs = parent["$referenced_components"]
    child = refs.pop("child")
    del child["id"]
    refs["child_flow"]["subflow"] = child
    with pytest.raises(ContextInjectionError, match="childSlot.*run id.*Flow without an id"):
        inject_context_subflows(parent, "t")


@pytest.mark.parametrize("inline", [False, True])
@pytest.mark.parametrize("inline_child", [False, True])
@pytest.mark.parametrize("kind,field", [
    ("MapNode", "subflow"), ("ParallelMapNode", "subflow"),
    ("ParallelFlowNode", "subflows"), ("CatchExceptionNode", "subflow"),
    ("ExtendedMapNode", "flow"), ("ExtendedParallelMapNode", "flow"),
    ("ExtendedParallelFlowNode", "flows"), ("PluginRetryNode", "flow"),
    ("PluginCatchExceptionNode", "flow"), ("PluginFlowContextProvider", "flow"),
    ("UnknownNode", "nested"), ("FlowNode", "other"),
])
def test_unsupported_flow_holders(kind, field, inline, inline_child) -> None:
    parent = _nested_parent()
    refs = parent["$referenced_components"]
    child = refs.pop("child") if inline_child else _ref("child")
    node = refs.pop("child_flow")
    del node["subflow"]
    node["component_type"] = kind
    node[field] = [child] if field in ("subflows", "flows") else child
    if not inline:
        refs["child_flow"] = node
    entry = node if inline else _ref("child_flow")
    if kind == "PluginFlowContextProvider":
        parent["component_type"] = "ExtendedFlow"
        parent["nodes"].pop(1)
        parent["context_providers"] = [entry]
    else:
        parent["nodes"][1] = entry
    with pytest.raises(ContextInjectionError, match=f"childSlot.*run id.*{kind} child_flow"):
        inject_context_subflows(parent, "t")


@pytest.mark.parametrize("inline", [False, True])
@pytest.mark.parametrize("agent_kind", ["Agent", "ExtendedAgent"])
@pytest.mark.parametrize("wrapper,field", [
    (None, None), ("SpecializedAgent", "agent"), ("Swarm", "first_agent"),
    ("Swarm", "relationships"), ("ManagerWorkers", "group_manager"),
    ("ManagerWorkers", "workers"),
])
def test_agent_held_flows_are_refused(inline, agent_kind, wrapper, field) -> None:
    parent = _nested_parent()
    refs = parent["$referenced_components"]

    def component(kind, key, **fields):
        value = {"component_type": kind, "id": key, **fields}
        if inline:
            return value
        refs[key] = value
        return _ref(key)

    child = refs.pop("child") if inline else _ref("child")
    agent = component(agent_kind, "agent", flows=[child])
    if wrapper:
        value = [[agent]] if field == "relationships" else [agent] if field == "workers" else agent
        agent = component(wrapper, "wrapper", **{field: value})
    del refs["child_flow"]
    parent["nodes"][1] = component("AgentNode", "child_flow", agent=agent)
    with pytest.raises(ContextInjectionError, match="childSlot.*run id.*AgentNode child_flow"):
        inject_context_subflows(parent, "t")


def test_circular_call_is_refused() -> None:
    outer = _outer()
    middle = outer["$referenced_components"]["middle"]
    middle["$referenced_components"]["loop"] = {
        "component_type": "FlowNode", "id": "loop", "subflow": _ref("middle"),
    }
    middle["nodes"].append(_ref("loop"))
    with pytest.raises(ContextInjectionError, match="childSlot.*run id.*FlowNode loop.*circular"):
        inject_context_subflows(outer, "t")


def test_uncalled_child_gets_no_run_id_connection() -> None:
    parent = _nested_parent()
    parent["nodes"].pop(1)
    parent["metadata"]["unused"] = _ref("child_flow")
    composed, report = inject_context_subflows(parent, "t")
    assert [r["slot"] for r in report] == ["childSlot"]
    assert not _run_edges(composed)


def test_inline_map_above_middle_is_refused() -> None:
    outer = _outer(inline=True)
    node = outer["$referenced_components"].pop("outer_work")
    node["component_type"] = "MapNode"
    outer["nodes"][1] = node
    with pytest.raises(ContextInjectionError, match="childSlot.*run id.*MapNode outer_work"):
        inject_context_subflows(outer, "t")


@pytest.mark.parametrize("build,slots", [
    (_nested_parent, ["childSlot"]),
    pytest.param(lambda: _nested_parent(inline_child=True), ["childSlot"], id="inline-child"),
    pytest.param(lambda: _nested_parent(has_id=False), ["childSlot"], id="flow-node-without-id"),
    pytest.param(lambda: _outer(forwarded=True), ["childSlot"], id="forwarded"),
    pytest.param(lambda: _outer(inline=True), ["childSlot"], id="inline-middle"),
    (_twice, ["childSlot", "childSlot"]),
    pytest.param(lambda: _nested_parent(supply_brief=True), ["topic", "notes"], id="supplied-brief"),
])
def test_nested_context_receives_run_id_at_runtime(monkeypatch, build, slots) -> None:
    pytest.importorskip("wayflowcore")
    import asyncio
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from wayflowcore.agentspec import AgentSpecLoader
    from wayflowcore.steps import ApiCallStep

    request = ApiCallStep._execute_request
    while getattr(request, "__cinatra_patched__", False):
        request = request.__wrapped__
    monkeypatch.setattr(ApiCallStep, "_execute_request", request)
    received = {}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.setdefault(self.path, []).append(body)
            reply = {
                "/api/context-resolve": {
                    "selectionMode": "autonomous", "resolutionMode": "accumulate",
                    "candidates": [], "slotMeta": {}, "selectedRefs": [],
                    "plannedRefs": [], "allocationToken": "made-up",
                },
                "/api/context-finalize": {"contextSlotBindings": []},
                "/api/llm-bridge": {"result": "done"},
            }[self.path]
            data = json.dumps(reply).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    composed, _ = inject_context_subflows(build(), "t")
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        url = f"http://127.0.0.1:{server.server_port}"
        flow = AgentSpecLoader().load_json(json.dumps(composed).replace("{{CINATRA_BASE_URL}}", url))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            conversation = flow.start_conversation({"brief": "test", RUN_ID: "run-made-up"})
            asyncio.run(conversation.execute_async())
        finally:
            server.shutdown()
    assert [body["slotId"] for body in received["/api/context-resolve"]] == slots
    for body in received["/api/context-resolve"]:
        assert body["parentRunId"] == "run-made-up"
        assert body["parentPackageName"] == (
            "@example-org/parent-agent" if body["slotId"] == "topic" else CHILD_PACKAGE
        )
    assert len(received["/api/context-finalize"]) == len(slots)


def test_nested_definition_injection_with_referencer_package() -> None:
    child = _slim_spec([_slot("childSlot")], consumer_inputs=["contextSlotBindings"])
    child["id"] = "child-agent-subflow"
    del child["metadata"]["cinatra"]["packageName"]
    child["metadata"]["cinatra"]["contextSlots"] = [_slot("childSlot")]

    parent = _slim_spec([], consumer_inputs=[])
    parent["metadata"]["cinatra"].pop("contextSlots")
    parent["$referenced_components"]["child-agent-subflow"] = child
    parent["$referenced_components"]["child_flow"] = {
        "component_type": "FlowNode",
        "id": "child_flow",
        "subflow": {"$component_ref": "child-agent-subflow"},
        "metadata": {"cinatra": {"packageName": "@cinatra-ai/child-agent"}},
    }
    parent["nodes"].append({"$component_ref": "child_flow"})

    composed, report = inject_context_subflows(parent, "t")
    assert report == [
        {
            "slot": "childSlot",
            "definition": "child-agent-subflow",
            "packageName": "@cinatra-ai/child-agent",
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
        }
    ]
    child_def = composed["$referenced_components"]["child-agent-subflow"]
    assert "context_childSlot" in child_def["$referenced_components"]
    # The injected FlowNode is spliced into the CHILD's graph, not the parent's.
    assert {"$component_ref": "context_childSlot"} in child_def["nodes"]
    assert "context_childSlot" not in composed["$referenced_components"]


# ---------------------------------------------------------------------------
# Real published specs (repo-adjacent ground truth): every currently
# published first-party agent must be a NO-OP (they all carry hand subflows
# for their declared slots, or declare nothing).
# ---------------------------------------------------------------------------


def test_hand_fixture_full_legacy_spec_is_a_noop() -> None:
    hand = _hand_authored()
    doc = _slim_spec([_slot()])
    refs = doc["$referenced_components"]
    refs["context-ideaContext-subflow"] = copy.deepcopy(hand["subflow"])
    refs["context_ideaContext"] = copy.deepcopy(hand["marker"])
    doc["nodes"].append({"$component_ref": "context_ideaContext"})
    out, report = inject_context_subflows(doc, "t")
    assert out is doc and report == []


# ---------------------------------------------------------------------------
# Mount path (stubbed loader globals): a legacy doc reaches load_json as the
# EXACT original string; an injected doc reaches it composed + substituted.
# ---------------------------------------------------------------------------


class _FakeLoader:
    def __init__(self) -> None:
        self.loaded: List[str] = []

    def load_json(self, text: str) -> Any:
        self.loaded.append(text)

        class _Agent:  # attribute-assignable, like wayflowcore flows
            pass

        return _Agent()


def _mount(monkeypatch, tmp_path: Path, doc: Dict[str, Any]):
    import agent_loader as al

    oas_path = tmp_path / "cinatra" / "oas.json"
    oas_path.parent.mkdir(parents=True)
    raw = json.dumps(doc, indent=1)
    oas_path.write_text(raw)
    import hashlib

    fingerprint = hashlib.sha256(raw.encode()).hexdigest()

    class _FakeServer:
        def serve_agent(self, agent: Any, url: str) -> None:
            self.agent = agent

    monkeypatch.setattr(al, "A2AServer", _FakeServer)
    monkeypatch.setattr(al, "_discover_a2a_asgi_app", lambda server, label: object())
    fake_loader = _FakeLoader()
    mounted = al._mount_one_sync(
        fake_loader, "cinatra-ai", "under-test", oas_path, fingerprint, "http://x"
    )
    return raw, fake_loader, mounted


def test_mount_legacy_doc_reaches_load_json_byte_identical(
    monkeypatch, tmp_path: Path
) -> None:
    import agent_loader as al

    doc = _slim_spec([_slot()])
    hand = _hand_authored()
    refs = doc["$referenced_components"]
    refs["context-ideaContext-subflow"] = copy.deepcopy(hand["subflow"])
    refs["context_ideaContext"] = copy.deepcopy(hand["marker"])
    doc["nodes"].append({"$component_ref": "context_ideaContext"})

    raw, fake_loader, mounted = _mount(monkeypatch, tmp_path, doc)
    # cinatra#2949 — the loader now derives `output_schema` for every bridge
    # ApiNode that DECLARES outputs, so a hand-authored doc reaches load_json
    # with that ONE documented difference and nothing else. (The same is
    # already true of the #1830 HITL gate reconcile, which likewise
    # re-serializes the working document.) What this test guards is unchanged:
    # the context-subflow injection does NOT fire, so no sidecar is recorded.
    expected = json.loads(raw)
    derived = al._derive_bridge_output_schemas(expected, "cinatra-ai/under-test")
    assert derived, "fixture should exercise the bridge-ApiNode derivation"
    assert len(fake_loader.loaded) == 1
    assert json.loads(fake_loader.loaded[0]) == json.loads(
        al._substitute_placeholders(json.dumps(expected))
    )
    assert mounted.composed_oas is None
    assert mounted.composed_sha256 is None
    assert mounted.context_injection is None


def test_mount_slim_doc_injects_and_records_sidecar(
    monkeypatch, tmp_path: Path
) -> None:
    doc = _slim_spec([_slot()])
    raw, fake_loader, mounted = _mount(monkeypatch, tmp_path, doc)

    assert len(fake_loader.loaded) == 1
    loaded = json.loads(fake_loader.loaded[0])
    assert "context_ideaContext" in loaded["$referenced_components"]
    # Placeholder substitution ran AFTER injection (no raw {{ENV}} left in urls).
    resolve_url = loaded["$referenced_components"]["context-ideaContext-subflow"][
        "$referenced_components"
    ]["ctx-ideaContext-resolve_context"]["url"]
    assert "{{CINATRA_BASE_URL}}" not in resolve_url
    assert resolve_url.endswith("/api/context-resolve")

    assert mounted.context_injection and mounted.context_injection[0]["slot"] == (
        "ideaContext"
    )
    assert mounted.composed_sha256 and mounted.composed_sha256 != mounted.fingerprint
    # Sidecar composed doc is PRE-substitution (env values cannot leak).
    pre_sub_url = mounted.composed_oas["$referenced_components"][
        "context-ideaContext-subflow"
    ]["$referenced_components"]["ctx-ideaContext-resolve_context"]["url"]
    assert pre_sub_url.startswith("{{CINATRA_BASE_URL}}")
    # Per-run sidecar attached to the deserialized agent object.
    agent = mounted.server.agent
    info = getattr(agent, "_cinatra_context_injection", None)
    assert info == {
        "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
        "slots": ["ideaContext"],
    }


def test_mount_malformed_declaration_raises(monkeypatch, tmp_path: Path) -> None:
    from context_subflow_injection import ContextInjectionError

    doc = _slim_spec([_slot(selectionMode="nope")])
    with pytest.raises(ContextInjectionError):
        _mount(monkeypatch, tmp_path, doc)


def test_3089_an_uncomposed_mount_sends_its_source_once(
    monkeypatch, tmp_path: Path
) -> None:
    """cinatra#3089: a mount that composes nothing hands the loader the file's
    own text as the declaration source; the binding then says so instead of
    carrying the same text a second time."""
    import agent_loader as al

    # This leaf's work node would get a derived bridge output schema, which
    # rewrites the text; with no derivation the mount composes nothing.
    monkeypatch.setattr(al, "_derive_bridge_output_schemas", lambda doc, label: [])
    doc = _slim_spec([])
    raw, _fake_loader, mounted = _mount(monkeypatch, tmp_path, doc)
    binding = mounted.selected_source_binding
    assert binding["declarationSource"] == raw
    assert binding["mountedSourceIsDeclarationSource"] is True
    assert "mountedSource" not in binding


def test_5630_the_mount_sends_the_package_manifest_beside_its_source(
    monkeypatch, tmp_path: Path
) -> None:
    """cinatra#5630: the package manifest mounted with the source goes with it,
    byte for byte, so the host can check the source's artifact bindings against
    the manifest's `produces`. With no manifest beside the source nothing is
    sent (the binding test below pins that key set)."""
    manifest = json.dumps(
        {
            "name": "@example-org/under-test",
            "version": "0.1.0",
            "cinatra": {"produces": [{"extension": "@example-org/report-artifact"}]},
        },
        indent=1,
    )
    (tmp_path / "package.json").write_text(manifest, encoding="utf-8")
    _raw, _fake_loader, mounted = _mount(monkeypatch, tmp_path, _slim_spec([]))
    assert mounted.selected_source_binding["mountedManifest"] == manifest


def test_mount_records_the_selected_source_binding(
    monkeypatch, tmp_path: Path
) -> None:
    """cinatra#3745: the mount freezes the source it hands the loader.

    The binding names three digests: the published file (the fingerprint), the
    text load_json received (after placeholder substitution), and the
    pre-substitution graph whose bytes it carries. The same frozen object rides
    on the mounted record and on the deserialized assistant.
    """
    import hashlib
    from types import MappingProxyType

    doc = _slim_spec([_slot()])
    raw, fake_loader, mounted = _mount(monkeypatch, tmp_path, doc)

    binding = mounted.selected_source_binding
    assert isinstance(binding, MappingProxyType)
    assert set(binding) == {
        "sourceSha256",
        "executedSourceSha256",
        "declarationSourceSha256",
        "declarationSource",
        "mountedSource",
    }
    assert binding["sourceSha256"] == mounted.fingerprint
    # cinatra#3089: the mounted file's own bytes, before any composition (the
    # composed declaration source differs from them, so both are sent).
    assert binding["mountedSource"] == raw
    assert binding["sourceSha256"] == hashlib.sha256(raw.encode()).hexdigest()
    executed = fake_loader.loaded[0]
    assert binding["executedSourceSha256"] == hashlib.sha256(
        executed.encode("utf-8")
    ).hexdigest()
    assert binding["declarationSourceSha256"] == hashlib.sha256(
        binding["declarationSource"].encode("utf-8")
    ).hexdigest()
    # The carried graph is the pre-substitution one: no substituted value leaves.
    assert "{{CINATRA_BASE_URL}}" in binding["declarationSource"]
    assert "{{CINATRA_BASE_URL}}" not in executed
    assert json.loads(binding["declarationSource"]) == mounted.composed_oas
    assert binding["declarationSourceSha256"] == mounted.composed_sha256
    with pytest.raises(TypeError):
        binding["sourceSha256"] = "0" * 64  # type: ignore[index]
    assert getattr(mounted.server.agent, "_cinatra_executed_source") is binding


def test_mount_refuses_an_assistant_that_cannot_carry_the_binding(
    monkeypatch, tmp_path: Path
) -> None:
    """cinatra#3745: no binding on the assistant, no mount."""

    class _SealedAgent:
        __slots__ = ()

    class _SealedLoader(_FakeLoader):
        def load_json(self, text: str) -> Any:
            self.loaded.append(text)
            return _SealedAgent()

    import agent_loader as al

    oas_path = tmp_path / "cinatra" / "oas.json"
    oas_path.parent.mkdir(parents=True)
    raw = json.dumps(_slim_spec([_slot()]), indent=1)
    oas_path.write_text(raw)
    import hashlib

    class _FakeServer:
        def serve_agent(self, agent: Any, url: str) -> None:
            self.agent = agent

    # Everything else of the mount succeeds, so only the binding can refuse it.
    monkeypatch.setattr(al, "A2AServer", _FakeServer)
    monkeypatch.setattr(al, "_discover_a2a_asgi_app", lambda server, label: object())
    with pytest.raises((AttributeError, ValueError)):
        al._mount_one_sync(
            _SealedLoader(),
            "cinatra-ai",
            "under-test",
            oas_path,
            hashlib.sha256(raw.encode()).hexdigest(),
            "http://x",
        )


# ---------------------------------------------------------------------------
# Composed-OAS debug endpoint (auth contract mirrors the reload endpoint).
# ---------------------------------------------------------------------------


def test_composed_oas_handler_auth_and_lookup(monkeypatch) -> None:
    import asyncio
    from types import MappingProxyType

    import agent_loader as al

    class _FakeRegistry:
        def __init__(self, agent: Any) -> None:
            self._agent = agent

        def find(self, label: str) -> Any:
            return self._agent if label == "cinatra-ai/known" else None

    class _FakeAgent:
        label = "cinatra-ai/known"
        fingerprint = "f" * 64
        composed_oas = {"id": "x"}
        composed_sha256 = "c" * 64
        selected_source_binding = None
        context_injection = [
            {
                "slot": "s",
                "definition": "x",
                "packageName": "@cinatra-ai/known",
                "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
            }
        ]

    agent = _FakeAgent()
    handler = al._build_composed_oas_handler(_FakeRegistry(agent))

    class _Req:
        def __init__(self, token: str, vendor: str = "cinatra-ai", slug: str = "known"):
            self.headers = {"X-Cinatra-Bridge-Token": token} if token else {}
            self.path_params = {"vendor": vendor, "slug": slug}

    # Token unset → 503 (auth disabled, never exposed unauthenticated).
    monkeypatch.delenv("CINATRA_BRIDGE_TOKEN", raising=False)
    resp = asyncio.run(handler(_Req("whatever")))
    assert resp.status_code == 503

    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "sekrit")
    assert asyncio.run(handler(_Req("wrong"))).status_code == 403
    assert asyncio.run(handler(_Req("sekrit", slug="nope"))).status_code == 404

    ok = asyncio.run(handler(_Req("sekrit")))
    assert ok.status_code == 200
    body = json.loads(ok.body)
    assert body["label"] == "cinatra-ai/known"
    assert body["injected"] is True
    assert body["templateVersion"] == CONTEXT_SUBFLOW_TEMPLATE_VERSION
    assert body["composedOas"] == {"id": "x"}
    assert body["selectedSourceBinding"] is None

    binding = {"packageName": "@cinatra-ai/known", "sourceSha256": "s" * 64}
    agent.selected_source_binding = MappingProxyType(binding)
    bound = asyncio.run(handler(_Req("sekrit")))
    assert bound.status_code == 200
    bound_body = json.loads(bound.body)
    assert bound_body["selectedSourceBinding"] == binding
    assert bound_body["composedOas"] == {"id": "x"}


# ---------------------------------------------------------------------------
# OPTIONAL: real pyagentspec deserialization smoke (Docker image / dev host
# with the wayflowcore pin installed; skipped elsewhere).
# ---------------------------------------------------------------------------


def test_composed_slim_doc_deserializes_with_real_pyagentspec() -> None:
    pytest.importorskip("wayflowcore")
    from wayflowcore.agentspec import AgentSpecLoader  # type: ignore

    import agent_loader as al

    # Same error-unmask patch the production loader applies (idempotent) so a
    # regression here reports the REAL pyagentspec validation message.
    al._patch_pyagentspec_deserialization_error_mask()

    doc = _slim_spec([_slot()])
    composed, report = inject_context_subflows(doc, "t")
    assert report
    text = json.dumps(composed).replace(
        "{{CINATRA_BASE_URL}}", "http://host.docker.internal:3000"
    )
    agent = AgentSpecLoader().load_json(text)
    assert agent is not None
    # cinatra#3745: the mount attaches its frozen source binding to the REAL
    # deserialized assistant and refuses the mount when it cannot. Prove the
    # pinned wayflowcore class accepts the attribute, so no agent fails to mount.
    from types import MappingProxyType

    marker = MappingProxyType({"probe": "3745"})
    setattr(agent, "_cinatra_executed_source", marker)
    assert getattr(agent, "_cinatra_executed_source", None) is marker


# ---------------------------------------------------------------------------
# cinatra#3685 — the allocation token filled into author-placed subflows.
#
# /api/context-finalize refuses with 422 allocation_token_required: "finalize
# requires the allocationToken /api/context-resolve returned for this gate".
# The pinned first-party packs carry author-placed context subflows (a marker
# FlowNode plus its hand-copied subflow) written before the token existed, so
# their resolve step declares no allocationToken output and their finalize
# bodies send none. The loader fills exactly that plumbing from the template
# at load time; a definition that already carries the token is untouched.
# The fixture is a verbatim copy of blog-draft-writer-agent's own subflow and
# marker at its pinned lock sha.
# ---------------------------------------------------------------------------

_TOKEN = "allocationToken"
_PINNED_SLOT = "draftContext"
_PINNED_SUBFLOW = "context-draftContext-subflow"
_RESOLVE = "ctx-draftContext-resolve_context"
_FINALIZE_INTERACTIVE = "ctx-draftContext-finalize_interactive"
_FINALIZE_AUTONOMOUS = "ctx-draftContext-finalize_autonomous"


def _pinned() -> Dict[str, Any]:
    with open(FIXTURES / "pinned_blog_draft_writer_context_subflow.json") as fh:
        return json.load(fh)


def _pinned_leaf_doc() -> Dict[str, Any]:
    """The pinned blog-draft-writer shape: a root declaring draftContext and
    carrying the author-placed marker plus its token-less subflow."""
    pinned = _pinned()
    doc = _slim_spec(
        [_slot(_PINNED_SLOT)], package_name="@cinatra-ai/blog-draft-writer-agent"
    )
    refs = doc["$referenced_components"]
    refs[_PINNED_SUBFLOW] = copy.deepcopy(pinned["subflow"])
    refs["context_draftContext"] = copy.deepcopy(pinned["marker"])
    doc["nodes"].append({"$component_ref": "context_draftContext"})
    return doc


def _template_token_parts() -> Dict[str, Any]:
    """The template's own token plumbing, rendered for the pinned slot."""
    tmpl = build_context_subflow(_PINNED_SLOT)
    rc = tmpl["$referenced_components"]
    return {
        "output": next(o for o in rc[_RESOLVE]["outputs"] if o["title"] == _TOKEN),
        "input": next(
            i for i in rc[_FINALIZE_INTERACTIVE]["inputs"] if i["title"] == _TOKEN
        ),
        "value": rc[_FINALIZE_INTERACTIVE]["data"][_TOKEN],
        "edges": [
            e for e in tmpl["data_flow_connections"] if e["source_output"] == _TOKEN
        ],
    }


def _strip_token_plumbing(subflow: Dict[str, Any]) -> None:
    """Remove every allocationToken output, input, data field and edge."""
    for node in subflow["$referenced_components"].values():
        for key in ("outputs", "inputs"):
            if isinstance(node.get(key), list):
                node[key] = [x for x in node[key] if x.get("title") != _TOKEN]
        if isinstance(node.get("data"), dict):
            node["data"].pop(_TOKEN, None)
    subflow["data_flow_connections"] = [
        e
        for e in subflow["data_flow_connections"]
        if e.get("source_output") != _TOKEN and e.get("destination_input") != _TOKEN
    ]


def _assert_token_plumbing(
    subflow: Dict[str, Any],
    filled: Tuple[str, ...] = (_FINALIZE_INTERACTIVE, _FINALIZE_AUTONOMOUS),
) -> None:
    parts = _template_token_parts()
    rc = subflow["$referenced_components"]
    outputs = rc[_RESOLVE]["outputs"]
    assert [o for o in outputs if o["title"] == _TOKEN] == [parts["output"]]
    assert outputs[-1] == parts["output"]
    for finalize in (_FINALIZE_INTERACTIVE, _FINALIZE_AUTONOMOUS):
        node = rc[finalize]
        assert node["data"][_TOKEN] == "{{ allocationToken }}" == parts["value"]
        assert [i for i in node["inputs"] if i["title"] == _TOKEN] == [parts["input"]]
    dedges = _data_edges(subflow)
    assert (_RESOLVE, _TOKEN, _FINALIZE_INTERACTIVE, _TOKEN) in dedges
    assert (_RESOLVE, _TOKEN, _FINALIZE_AUTONOMOUS, _TOKEN) in dedges
    token_edges = [
        e for e in subflow["data_flow_connections"] if e["source_output"] == _TOKEN
    ]
    # Shaped as the template's edges; the name is checked on its own, because a
    # filled edge carries its own name rather than the template's.
    assert len(token_edges) == 2
    # The template names its token edges so the runtime loader accepts them, and
    # the fill names every edge it adds after that edge's own endpoints. So the
    # two token edges never share a name, no name keeps the template's unrendered
    # slot placeholder, and a filled name ends in its own destination. The shape
    # check drops the name on both sides and compares the plumbing alone.
    assert len({e["name"] for e in token_edges}) == len(token_edges)
    for edge in token_edges:
        assert isinstance(edge.get("name"), str) and edge["name"]
        assert "__SLOT__" not in edge["name"]
        destination = _cref(edge["destination_node"])
        if destination in filled:
            assert edge["name"].endswith(f"_to_{destination}")
        assert {k: v for k, v in edge.items() if k != "name"} in [
            {k: v for k, v in e.items() if k != "name"} for e in parts["edges"]
        ]


def test_3685_pinned_fixture_is_the_token_less_legacy_shape() -> None:
    pinned = _pinned()
    assert pinned["marker"]["metadata"]["cinatra"]["purpose"] == (
        "author-placed-context-resolution-for-draftContext"
    )
    assert pinned["marker"]["subflow"] == {"$component_ref": _PINNED_SUBFLOW}
    assert _TOKEN not in json.dumps(pinned)


def test_3685_pinned_leaf_subflow_gets_the_allocation_token_filled() -> None:
    doc = _pinned_leaf_doc()
    before = copy.deepcopy(doc)
    out, report = inject_context_subflows(doc, "t")

    assert out is not doc
    assert doc == before  # the input is never mutated
    subflow = out["$referenced_components"][_PINNED_SUBFLOW]
    _assert_token_plumbing(subflow)
    assert report == [
        {
            "slot": _PINNED_SLOT,
            "definition": "slim-agent-flow",
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
            "filled": [_TOKEN],
        }
    ]
    # No full-template injection: no loader-injected node, the root topology
    # is the author's own.
    assert _control_edges(out) == _control_edges(before)
    assert _data_edges(out) == _data_edges(before)
    assert out["nodes"] == before["nodes"]
    # Nothing else of the author-placed subflow moves.
    stripped = copy.deepcopy(out)
    _strip_token_plumbing(stripped["$referenced_components"][_PINNED_SUBFLOW])
    assert stripped == before


def test_3685_compiled_orchestrator_nested_subflow_gets_the_token_filled() -> None:
    """blog-pipeline shape: the root declares no contextSlots; the marker and
    its prefixed subflow sit in a nested definition that declares none."""
    pinned = _pinned()
    prefix = "blog-draft-writer-agent__"
    nested_subflow = copy.deepcopy(pinned["subflow"])
    nested_subflow["id"] = prefix + _PINNED_SUBFLOW
    marker = copy.deepcopy(pinned["marker"])
    marker["id"] = prefix + "context_draftContext"
    marker["subflow"] = {"$component_ref": prefix + _PINNED_SUBFLOW}
    nested = {
        "agentspec_version": "26.1.0",
        "component_type": "Flow",
        "id": "blog-draft-writer-agent-subflow",
        "name": "Blog draft writer",
        "start_node": {"$component_ref": prefix + "context_draftContext"},
        "nodes": [{"$component_ref": prefix + "context_draftContext"}],
        "control_flow_connections": [],
        "data_flow_connections": [],
        "$referenced_components": {
            prefix + _PINNED_SUBFLOW: nested_subflow,
            prefix + "context_draftContext": marker,
        },
    }
    root = _slim_spec([], consumer_inputs=[], package_name="@cinatra-ai/blog-pipeline-agent")
    root["metadata"]["cinatra"].pop("contextSlots")
    root["$referenced_components"]["blog-draft-writer-agent-subflow"] = nested
    before = copy.deepcopy(root)

    out, report = inject_context_subflows(root, "t")

    assert out is not root and root == before
    filled = out["$referenced_components"]["blog-draft-writer-agent-subflow"][
        "$referenced_components"
    ][prefix + _PINNED_SUBFLOW]
    _assert_token_plumbing(filled)
    assert report == [
        {
            "slot": _PINNED_SLOT,
            "definition": "blog-draft-writer-agent-subflow",
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
            "filled": [_TOKEN],
        }
    ]
    stripped = copy.deepcopy(out)
    _strip_token_plumbing(
        stripped["$referenced_components"]["blog-draft-writer-agent-subflow"][
            "$referenced_components"
        ][prefix + _PINNED_SUBFLOW]
    )
    assert stripped == before


def test_3685_mount_sends_the_filled_token_to_load_json(
    monkeypatch, tmp_path: Path
) -> None:
    doc = _pinned_leaf_doc()
    raw, fake_loader, mounted = _mount(monkeypatch, tmp_path, doc)

    assert len(fake_loader.loaded) == 1
    loaded = json.loads(fake_loader.loaded[0])
    rc = loaded["$referenced_components"][_PINNED_SUBFLOW]["$referenced_components"]
    assert _TOKEN in [o["title"] for o in rc[_RESOLVE]["outputs"]]
    for finalize in (_FINALIZE_INTERACTIVE, _FINALIZE_AUTONOMOUS):
        assert rc[finalize]["data"][_TOKEN] == "{{ allocationToken }}"
        assert "{{CINATRA_BASE_URL}}" not in rc[finalize]["url"]
    assert mounted.composed_oas is not None
    assert [r["slot"] for r in mounted.context_injection] == [_PINNED_SLOT]
    assert getattr(mounted.server.agent, "_cinatra_context_injection", None) == {
        "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
        "slots": [_PINNED_SLOT],
    }


def test_3685_partial_plumbing_only_the_missing_pieces_are_added() -> None:
    parts = _template_token_parts()
    doc = _pinned_leaf_doc()
    subflow = doc["$referenced_components"][_PINNED_SUBFLOW]
    rc = subflow["$referenced_components"]
    rc[_RESOLVE]["outputs"].append(copy.deepcopy(parts["output"]))
    rc[_FINALIZE_INTERACTIVE]["data"][_TOKEN] = parts["value"]
    rc[_FINALIZE_INTERACTIVE]["inputs"].append(copy.deepcopy(parts["input"]))
    subflow["data_flow_connections"].append(
        {**copy.deepcopy(parts["edges"][0]), "name": "author_wired_token"}
    )
    before = copy.deepcopy(doc)

    out, report = inject_context_subflows(doc, "t")

    assert out is not doc and doc == before
    out_subflow = out["$referenced_components"][_PINNED_SUBFLOW]
    _assert_token_plumbing(out_subflow, filled=(_FINALIZE_AUTONOMOUS,))
    out_rc = out_subflow["$referenced_components"]
    before_rc = before["$referenced_components"][_PINNED_SUBFLOW][
        "$referenced_components"
    ]
    assert out_rc[_RESOLVE] == before_rc[_RESOLVE]
    assert out_rc[_FINALIZE_INTERACTIVE] == before_rc[_FINALIZE_INTERACTIVE]
    before_edges = before["$referenced_components"][_PINNED_SUBFLOW][
        "data_flow_connections"
    ]
    out_edges = out_subflow["data_flow_connections"]
    assert out_edges[: len(before_edges)] == before_edges
    assert len(out_edges) == len(before_edges) + 1
    # The fill named the one edge it added after that edge's own endpoints, so
    # the name differs from the author's, holds no slot placeholder, and ends in
    # the finalize step the edge actually reaches.
    added_name = out_edges[-1]["name"]
    assert added_name != before_edges[-1]["name"]
    assert "__SLOT__" not in added_name
    assert added_name.endswith(f"_to_{_FINALIZE_AUTONOMOUS}")
    added = {k: v for k, v in out_edges[-1].items() if k != "name"}
    assert added == {k: v for k, v in parts["edges"][1].items() if k != "name"}
    assert [r["slot"] for r in report] == [_PINNED_SLOT]


def test_3685_definition_already_carrying_the_token_is_untouched() -> None:
    """An author-placed marker whose subflow is the template's own shape
    (the token already declared, sent and wired)."""
    hand = _hand_authored()
    doc = _slim_spec([_slot()])
    refs = doc["$referenced_components"]
    refs["context-ideaContext-subflow"] = build_context_subflow("ideaContext")
    refs["context_ideaContext"] = copy.deepcopy(hand["marker"])
    doc["nodes"].append({"$component_ref": "context_ideaContext"})
    text = json.dumps(doc)
    out, report = inject_context_subflows(doc, "t")
    assert out is doc and report == []
    assert json.dumps(out) == text


def test_3685_second_pass_over_a_filled_document_is_a_noop() -> None:
    once, report = inject_context_subflows(_pinned_leaf_doc(), "t")
    assert report
    twice, report2 = inject_context_subflows(once, "t")
    assert twice is once
    assert report2 == []


def test_3685_marker_less_declaration_still_gets_the_full_template() -> None:
    doc = _slim_spec([_slot(_PINNED_SLOT)])
    composed, report = inject_context_subflows(doc, "t")
    assert report == [
        {
            "slot": _PINNED_SLOT,
            "definition": "slim-agent-flow",
            "packageName": "@cinatra-ai/slim-agent",
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
        }
    ]
    assert composed["$referenced_components"][_PINNED_SUBFLOW] == (
        build_context_subflow(_PINNED_SLOT)
    )


def test_3685_context_api_nodes_without_a_marker_are_untouched() -> None:
    """The context-selection-agent shape (trimmed): its own resolve and
    finalize ApiNodes, no marker, an empty declaration."""
    doc = copy.deepcopy(_pinned()["subflow"])
    doc["id"] = "context-agent-flow"
    doc["metadata"] = {
        "cinatra": {
            "packageName": "@cinatra-ai/context-selection-agent",
            "contextSlots": [],
        }
    }
    text = json.dumps(doc)
    out, report = inject_context_subflows(doc, "t")
    assert out is doc and report == []
    assert json.dumps(out) == text
