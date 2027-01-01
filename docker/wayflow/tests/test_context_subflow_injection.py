"""cinatra#1194 — loader-owned context-subflow injection.

Pure-injector suite (no wayflowcore needed) plus a mount-path test with
stubbed loader globals and an OPTIONAL real pyagentspec deserialization
smoke (skipped when wayflowcore is not installed — it runs inside the
Docker image, where the pin is present).

The load-bearing guarantee: for a slim (declaration-only) spec, injection
produces a graph STRUCTURALLY IDENTICAL to the historical hand-authored
format — same subflow definition bytes, same control/data-flow topology,
same input schema. The runtime signs the executing node id and the server
checks its grammar.
"""

from __future__ import annotations

import copy
import itertools
import hashlib
import json
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Dict, List, Tuple

import pytest

import context_subflow_injection

from context_subflow_injection import (
    CONTEXT_SUBFLOW_TEMPLATE_VERSION,
    ContextInjectionError,
    build_context_flow_node,
    build_context_subflow,
    inject_context_subflows,
    _FlowIndex,
    _HOLDING_KEYS,
    _refuse_stray_markers,
    _refuse_unresolved_names,
    _validate_declared_slots,
    _find_declaration_carriers,
    _satisfied_child_slots,
)

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _hand_authored() -> Dict[str, Any]:
    with open(FIXTURES / "hand_authored_context_subflow.json") as fh:
        hand = json.load(fh)
    # The mark of a made-up flow (cinatra#4853) is the file's, not the template's.
    assert hand["subflow"].pop("metadata") == {"madeUpFlow": True}
    return hand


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


_ENTRIES = json.loads(
    (Path(__file__).resolve().parent / "fixtures" / "context_slot_entries.json").read_text()
)


def _listed_slot(**fields: Any) -> Dict[str, Any]:
    """A slot for a row of the list: the required fields, and what the row says.

    Unlike ``_slot`` it adds no ``minItems`` and no ``maxItems``, so a row
    without one is tested without one.
    """
    return {
        "slotId": "ideaContext",
        "acceptedArtifactExtensions": ["@example/voice-artifact"],
        "selectionMode": "interactive",
        "resolutionMode": "override",
        **fields,
    }


@pytest.mark.parametrize("entries", _ENTRIES["accepted"], ids=json.dumps)
def test_slot_entries_the_loader_accepts_7743(entries) -> None:
    doc = _slim_spec([_listed_slot(acceptedArtifactExtensions=entries)])
    _, report = inject_context_subflows(doc, "t")
    assert [r["slot"] for r in report] == ["ideaContext"]


@pytest.mark.parametrize("entries", _ENTRIES["refused"], ids=json.dumps)
def test_slot_entries_the_loader_refuses_7743(entries) -> None:
    doc = _slim_spec([_listed_slot(acceptedArtifactExtensions=entries)])
    with pytest.raises(ContextInjectionError, match="'ideaContext'.*acceptedArtifactExtensions"):
        inject_context_subflows(doc, "t")


@pytest.mark.parametrize("bounds", _ENTRIES["acceptedBounds"], ids=json.dumps)
def test_slot_bounds_the_loader_accepts_7743(bounds) -> None:
    _, report = inject_context_subflows(_slim_spec([_listed_slot(**bounds)]), "t")
    assert [r["slot"] for r in report] == ["ideaContext"]


@pytest.mark.parametrize("bounds", _ENTRIES["refusedBounds"], ids=json.dumps)
def test_slot_bounds_the_loader_refuses_7743(bounds) -> None:
    with pytest.raises(ContextInjectionError, match="minItems must be "):
        inject_context_subflows(_slim_spec([_listed_slot(**bounds)]), "t")


@pytest.mark.parametrize("field, value", _ENTRIES["acceptedValues"], ids=json.dumps)
def test_slot_values_the_loader_accepts_7743(field, value) -> None:
    _, report = inject_context_subflows(_slim_spec([_listed_slot(**{field: value})]), "t")
    assert [r["slot"] for r in report] == ["ideaContext"]


@pytest.mark.parametrize("field", _ENTRIES["requiredFields"])
def test_a_slot_without_a_required_field_is_refused_7743(field) -> None:
    slot = _listed_slot()
    del slot[field]
    with pytest.raises(ContextInjectionError, match=field):
        inject_context_subflows(_slim_spec([slot]), "t")


@pytest.mark.parametrize("field, value", _ENTRIES["refusedValues"], ids=json.dumps)
def test_slot_values_the_loader_refuses_7743(field, value) -> None:
    with pytest.raises(ContextInjectionError, match=f"invalid {field}"):
        inject_context_subflows(_slim_spec([_listed_slot(**{field: value})]), "t")


@pytest.mark.parametrize("slot_id", _ENTRIES["refusedSlotIds"], ids=json.dumps)
def test_a_slot_id_that_is_no_text_is_refused_7743(slot_id) -> None:
    with pytest.raises(ContextInjectionError, match="missing/empty slotId"):
        inject_context_subflows(_slim_spec([_listed_slot(slotId=slot_id)]), "t")


@pytest.mark.parametrize("slot_id", _ENTRIES["acceptedSpellings"])
def test_a_slot_id_the_loader_accepts_7743(slot_id) -> None:
    _, report = inject_context_subflows(_slim_spec([_listed_slot(slotId=slot_id)]), "t")
    assert [r["slot"] for r in report] == [slot_id]


@pytest.mark.parametrize("slot_id", _ENTRIES["refusedSpellings"], ids=json.dumps)
def test_a_slot_id_the_loader_refuses_7743(slot_id) -> None:
    with pytest.raises(ContextInjectionError, match="slotId.* must be letters and digits|missing/empty slotId"):
        inject_context_subflows(_slim_spec([_listed_slot(slotId=slot_id)]), "t")


@pytest.mark.parametrize("ids, accepted", [(i, True) for i in _ENTRIES["acceptedIdLists"]]
                         + [(i, False) for i in _ENTRIES["refusedIdLists"]], ids=json.dumps)
def test_an_id_is_declared_once_7743(ids, accepted) -> None:
    slots = [_listed_slot(slotId=i) for i in ids]
    if accepted:
        assert _validate_declared_slots(slots, "t") == slots
    else:
        with pytest.raises(ContextInjectionError, match="duplicate slotId 'voice'"):
            _validate_declared_slots(slots, "t")


@pytest.mark.parametrize(
    "node, flow",
    [(n, True) for n in _ENTRIES["flows"]] + [(n, False) for n in _ENTRIES["noFlows"]],
    ids=json.dumps,
)
def test_a_wrong_list_counts_only_in_a_flow_7743(node, flow) -> None:
    # A list that is wrong, once in a flow inside the flow and once in plain data.
    doc = _slim_spec([_listed_slot()])
    doc["$referenced_components"]["inside"] = {**node, "metadata": {"cinatra": {"contextSlots": 7}}}
    if flow:
        with pytest.raises(ContextInjectionError, match="must be an array"):
            inject_context_subflows(doc, "t")
    else:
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


def _mount(monkeypatch, tmp_path: Path, doc: Dict[str, Any], loader=None):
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
    if loader is None:
        loader = _FakeLoader()
    mounted = al._mount_one_sync(
        loader, "cinatra-ai", "under-test", oas_path, fingerprint, "http://x"
    )
    return raw, loader, mounted


_RECORDS = json.loads((FIXTURES / "context_slot_records.json").read_text())


@pytest.mark.parametrize("row", _RECORDS["rows"], ids=lambda row: row["name"])
def test_context_slot_records(row):
    from agent_loader import encode_context_record, sign_context_attestation

    records = {}
    _, report = inject_context_subflows(row["flow"], row["name"], records=records)
    assert all("record" not in entry for entry in report)
    if row["name"] == "root only":
        assert records == {}
    assert records == {s["nodeId"]: s["record"] for s in row["steps"] if s["record"] is not None}
    for expected in row["steps"]:
        node_id = expected["nodeId"]
        record = records.get(node_id)
        encoded = encode_context_record(record) if record is not None else None
        assert (encoded or "") == expected["encoded"]
        assert sign_context_attestation(
            _RECORDS["key"], _RECORDS["contextId"], node_id, _RECORDS["expiry"], encoded
        ) == expected["attestation"]


def test_large_embedded_agent_composed_oas_before_first_dispatch(monkeypatch, tmp_path):
    from types import SimpleNamespace

    from starlette.applications import Starlette
    from starlette.routing import Route
    from starlette.testclient import TestClient

    import agent_loader as al

    doc = copy.deepcopy(_RECORDS["rows"][1]["flow"])
    leaf = doc["$referenced_components"]["leaf"]
    names = [f"@example-org/note-{i:03d}" for i in range(100)]
    slots = [_slot(f"slot{i}", acceptedArtifactExtensions=names) for i in range(100)]
    leaf["metadata"]["cinatra"]["contextSlots"] = slots
    leaf["$referenced_components"]["leaf-work"]["inputs"] = [
        {"title": f"{s['slotId']}ContextSlotBindings", "type": "array"} for s in slots
    ]
    _, _, mounted = _mount(monkeypatch, tmp_path, doc)
    registry = SimpleNamespace(find={mounted.label: mounted}.get)
    path = "/.internal/composed-oas/{vendor}/{slug}"
    app = Starlette(routes=[Route(path, al._build_composed_oas_handler(registry))])
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "test-token")
    with TestClient(app) as client:
        response = client.get(
            f"/.internal/composed-oas/{mounted.label}", headers={"X-Cinatra-Bridge-Token": "test-token"}
        )
    assert response.status_code == 200
    entries = response.json()["injectedSlots"]
    assert len(entries) == 100
    for entry in entries:
        assert set(entry) == {"slot", "definition", "packageName", "templateVersion"}
    # The host limits this response in packages/agents/src/agent-run-serde.ts.
    assert len(response.content) < 16 * 1024 * 1024


def test_mount_records_share_the_slots_of_one_definition(monkeypatch, tmp_path):
    doc = copy.deepcopy(_RECORDS["rows"][1]["flow"])
    _, _, mounted = _mount(monkeypatch, tmp_path, doc)
    records = mounted.server.agent._cinatra_context_records
    first = records["ctx-first-resolve_context"]
    second = records["ctx-second-resolve_context"]
    assert first["slots"] is second["slots"]


def _embed(parent, definition, call_id):
    """Add ``definition`` to ``parent`` and a node that calls it."""
    refs = parent["$referenced_components"]
    refs[definition["id"]] = definition
    refs[call_id] = {
        "component_type": "FlowNode",
        "id": call_id,
        "subflow": {"$component_ref": definition["id"]},
        "metadata": {"cinatra": {"packageName": definition["metadata"]["cinatra"]["packageName"]}},
    }
    parent["nodes"].append({"$component_ref": call_id})


def _agent(name, declared=()):
    definition = _slim_spec(
        [_slot(s) for s in declared],
        [f"{s}ContextSlotBindings" for s in declared],
        f"@example-org/{name}",
    )
    definition["id"] = name
    return definition


def _place(definition, slot_id, url):
    """The step for ``slot_id`` as an author writes it into ``definition``."""
    marker = build_context_flow_node(slot_id)
    marker["metadata"]["cinatra"]["purpose"] = f"author-placed-context-resolution-for-{slot_id}"
    flow = build_context_subflow(slot_id)
    flow["$referenced_components"][f"ctx-{slot_id}-resolve_context"]["url"] = url
    definition["$referenced_components"].update({marker["id"]: marker, flow["id"]: flow})
    definition["nodes"].append({"$component_ref": marker["id"]})


_RESOLVE_URL = "{{CINATRA_BASE_URL}}/api/context-resolve"


@pytest.mark.parametrize(
    "url",
    [_RESOLVE_URL, _RESOLVE_URL + "?debug=1", "{{CINATRA_BASE_URL}}/api/context-finalize"],
    ids=["exact route", "with a query", "other endpoint"],
)
@pytest.mark.parametrize(
    "declared, own, nested, refused",
    [
        (["c"], [], [], None),
        (["c"], ["b"], [], "b"),
        (["c"], ["c"], [], "c"),
        (["c", "d"], ["d"], [], "d"),
        (["c"], ["d"], ["b"], "d"),
        # A nested agent's own step has no slot record.
        (["c"], [], ["b"], None),
        # No slot is declared: the installed flow answers a placed step, as before.
        ([], ["b"], [], None),
        ([], [], ["b"], None),
    ],
    ids=[
        "nowhere", "own flow", "own flow, same slot", "own flow, one of two", "both",
        "nested child", "own flow, no slot declared", "nested child, no slot declared",
    ],
)
def test_where_an_embedded_agent_may_hold_a_placed_step(declared, own, nested, refused, url):
    doc, leaf, inner = _agent("root"), _agent("leaf", declared), _agent("inner")
    for slot_id in own:
        _place(leaf, slot_id, url)
    for slot_id in nested:
        _place(inner, slot_id, url)
    _embed(leaf, inner, "call-inner")
    _embed(doc, leaf, "call-leaf")
    records = {}
    if refused:
        with pytest.raises(
            ContextInjectionError,
            match=f"'leaf' declares context slots and places a context step for slot '({refused})'",
        ):
            inject_context_subflows(doc, "t", records=records)
        assert records == {}
        return
    inject_context_subflows(doc, "t", records=records)
    assert {r["slotId"] for r in records.values()} == set(declared)
    assert len(records) == 3 * len(declared)
    assert not any("ctx-b-" in step for step in records)


@pytest.mark.parametrize("holder", ["the flow above", "a sibling", "an agent inside"])
def test_an_added_step_shares_its_slot_id_with_no_placed_step(holder):
    doc, leaf, other = _agent("root"), _agent("leaf", ["c"]), _agent("other")
    _place(doc if holder == "the flow above" else other, "c", _RESOLVE_URL)
    if holder == "a sibling":
        _embed(doc, other, "call-other")
    elif holder == "an agent inside":
        _embed(leaf, other, "call-other")
    _embed(doc, leaf, "call-leaf")
    records = {}
    with pytest.raises(ContextInjectionError, match="'leaf' declares context slot 'c', and another"):
        inject_context_subflows(doc, "t", records=records)
    assert records == {}


def test_a_placed_step_written_into_the_node_list_is_refused():
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    _place(leaf, "b", _RESOLVE_URL)
    leaf["nodes"][-1] = leaf["$referenced_components"].pop("context_b")
    _embed(doc, leaf, "call-leaf")
    with pytest.raises(ContextInjectionError, match="places a context step for slot 'b'"):
        inject_context_subflows(doc, "t")


@pytest.mark.parametrize("row", _RECORDS["rows"], ids=lambda row: row["name"])
def test_the_records_are_the_steps_the_injection_added(row):
    """Read from the composed document: the API steps it holds and the flow did not."""

    def flows(node, owner=None):
        if isinstance(node, list):
            for item in node:
                yield from flows(item, owner)
        elif isinstance(node, dict):
            if node.get("component_type") == "Flow":
                owner = owner_of(node) or owner
            if node.get("component_type") == "ApiNode":
                yield node["id"], owner
            for value in node.values():
                yield from flows(value, owner)

    def owner_of(flow):
        return (flow.get("metadata") or {}).get("cinatra", {}).get("packageName")

    records = {}
    composed, _ = inject_context_subflows(row["flow"], row["name"], records=records)
    before = {step for step, _ in flows(row["flow"])}
    root = owner_of(row["flow"])
    added = {step: owner for step, owner in flows(composed) if step not in before and owner != root}
    assert {step: r["packageName"] for step, r in records.items()} == added
    for package in set(added.values()):
        own = [r for r in records.values() if r["packageName"] == package]
        assert {r["slotId"] for r in own} == {s["slotId"] for s in own[0]["slots"]}


def _add_step(definition, step):
    definition["$referenced_components"][step["id"]] = step
    definition["nodes"].append({"$component_ref": step["id"]})


def _shares_a_step_with_a_similar_path(root, leaf):
    url = "{{CINATRA_BASE_URL}}/api/context-resolve-history"
    step = {"component_type": "ApiNode", "id": "log", "url": url}
    _add_step(root, step)
    leaf["nodes"].append({"$component_ref": "log"})


def _names_a_context_step_in_its_data(root, leaf):
    data = {"subflow": "context_c", "purpose": "author-placed-context-resolution-for-c"}
    _add_step(leaf, {"component_type": "ApiNode", "id": "send", "url": "https://example.org/x", "data": data})


@pytest.mark.parametrize(
    "arrange",
    [_shares_a_step_with_a_similar_path, _names_a_context_step_in_its_data],
)
def test_only_the_added_steps_have_a_record(arrange):
    """The run's own agent places a step for slot b. The embedded agent declares c."""
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    _place(doc, "b", _RESOLVE_URL)
    arrange(doc, leaf)
    _embed(doc, leaf, "call-leaf")
    records = {}
    inject_context_subflows(doc, "t", records=records)
    assert {r["slotId"] for r in records.values()} == {"c"}
    assert set(records) == {
        "ctx-c-resolve_context", "ctx-c-finalize_interactive", "ctx-c-finalize_autonomous",
    }


def _marker(slot_id):
    return {"cinatra": {"purpose": f"author-placed-context-resolution-for-{slot_id}"}}


def _on_a_work_node(doc, agent):
    agent["$referenced_components"]["work"]["metadata"] = _marker("c")
    return "work"


def _on_the_agent_itself(doc, agent):
    agent["metadata"]["cinatra"]["purpose"] = "loader-injected-context-resolution-for-c"
    return agent["id"]


@pytest.mark.parametrize("holder", ["the run's own agent", "an embedded agent"])
@pytest.mark.parametrize("spell", [_on_a_work_node, _on_the_agent_itself])
def test_a_context_marker_on_no_context_step_is_refused(spell, holder):
    doc = _agent("root", ["c"] if holder == "the run's own agent" else [])
    agent = doc
    if holder == "an embedded agent":
        agent = _agent("leaf", ["c"])
        _embed(doc, agent, "call-leaf")
    named = spell(doc, agent)
    records = {}
    with pytest.raises(ContextInjectionError, match=f"node '{named}' carries the context marker of slot 'c'"):
        inject_context_subflows(doc, "t", records=records)
    assert records == {}


def test_the_token_fill_reads_the_same_context_steps():
    """A marked FlowNode kept in a step's data is no context step: nothing is filled."""
    doc = _legacy_leaf_doc()
    del doc["metadata"]["cinatra"]["contextSlots"]
    step = doc["$referenced_components"].pop("context_notesContext")
    doc["nodes"].remove({"$component_ref": "context_notesContext"})
    doc["$referenced_components"]["work"]["data"] = {"step": step}
    _strip_token_plumbing(doc["$referenced_components"][_LEGACY_SUBFLOW])
    out, report = inject_context_subflows(doc, "t")
    assert out is doc and report == []


def _listed_by_name(doc, leaf):
    _place(doc, "b", _RESOLVE_URL)
    return {"$component_ref": "context_b"}


def _listed_by_bare_id(doc, leaf):
    _place(doc, "b", _RESOLVE_URL)
    return "context_b"


def _listed_through_an_alias(doc, leaf):
    _place(doc, "b", _RESOLVE_URL)
    leaf["$referenced_components"]["alias"] = {"$component_ref": "context_b"}
    return {"$component_ref": "alias"}


def _kept_by_a_sibling(doc, leaf):
    other = _agent("other")
    _place(other, "b", _RESOLVE_URL)
    _embed(doc, other, "call-other")
    return {"$component_ref": "context_b"}


@pytest.mark.parametrize("borrow", [_listed_by_name, _listed_by_bare_id, _listed_through_an_alias])
def test_an_embedded_agent_that_runs_a_placed_step_of_another_flow_is_refused(borrow):
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    entry = borrow(doc, leaf)
    leaf["nodes"].append(entry)
    _embed(doc, leaf, "call-leaf")
    with pytest.raises(
        ContextInjectionError,
        match="'leaf' declares context slots and places a context step for slot 'b'.*"
        "parentSatisfiedContextSlots",
    ):
        inject_context_subflows(doc, "t")


def test_a_parent_step_named_by_a_reference_with_a_kind_beside_it_is_refused():
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    _place(doc, "b", _RESOLVE_URL)
    leaf["nodes"].append({"component_type": "ApiNode", "$component_ref": "context_b"})
    _embed(doc, leaf, "call-leaf")
    with pytest.raises(ContextInjectionError, match="places a context step for slot 'b'"):
        inject_context_subflows(doc, "t")


def test_an_embedded_agent_that_runs_a_step_only_a_sibling_holds_is_refused():
    """The name stands once, so it is read there, as the product reads it."""
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    leaf["nodes"].append(_kept_by_a_sibling(doc, leaf))
    _embed(doc, leaf, "call-leaf")
    with pytest.raises(ContextInjectionError, match="'leaf' declares context slots and places a context step for slot 'b'"):
        inject_context_subflows(doc, "t")


_PLACED = json.loads((Path(__file__).parent / "fixtures" / "placed_context_steps.json").read_text())


@pytest.mark.parametrize("row", _PLACED, ids=lambda row: row["name"])
def test_what_the_loader_reads_as_a_placed_context_step(row):
    """The repository test of context slots reads the same table."""
    index = _FlowIndex(row["flow"])
    steps = {flow["id"]: sorted(index.slots(flow)) for flow in index.flows if index.slots(flow)}
    assert steps == row["steps"]
    assert sorted(str(flow.get("id") or "") for flow in index.flows) == row["flows"]
    assert sorted({name for _, name in index.unresolved}) == row["unreadable"]
    for refuse, refused in ((_refuse_stray_markers, row["strays"]), (_refuse_unresolved_names, row["unreadable"])):
        if not refused:
            refuse(index, "t")
            continue
        with pytest.raises(ContextInjectionError, match=repr(refused[0])):
            refuse(index, "t")


@pytest.mark.parametrize("slots", [None, ["c"]], ids=["no slot declared", "a slot declared"])
def test_data_shaped_like_a_flow_is_not_read(slots):
    doc = _agent("root", slots) if slots else _agent("root")
    data = {"id": "graph", "start_node": "A", "nodes": 3, "$referenced_components": 5,
            # A slot list that is wrong: reading the data as a flow refuses the mount.
            "metadata": {"cinatra": {"packageName": "@x/data", "contextSlots": "none"}}}
    _add_step(doc, {"component_type": "ApiNode", "id": "send", "url": "https://example.org/x", "data": {"graph": data}})
    out, _ = inject_context_subflows(doc, "t")
    assert (out is doc) is (slots is None)


def test_an_agent_with_data_shaped_like_a_flow_mounts(monkeypatch, tmp_path):
    doc = _agent("root", ["c"])
    data = {"id": "graph", "start_node": "A", "nodes": 3}
    _add_step(doc, {"component_type": "ApiNode", "id": "send", "url": "https://example.org/x", "data": {"graph": data}})
    _, _, mounted = _mount(monkeypatch, tmp_path, doc)
    assert mounted.server.agent is not None


def test_an_embedded_extended_flow_gets_its_context_step_and_records():
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    leaf["component_type"] = "ExtendedFlow"
    _embed(doc, leaf, "call-leaf")
    records = {}
    out, report = inject_context_subflows(doc, "t", records=records)
    assert [entry["slot"] for entry in report] == ["c"]
    assert [record["slotId"] for record in records.values()] == ["c"] * len(records) != []


_WIRING = json.loads((Path(__file__).parent / "fixtures" / "context_wiring_cases.json").read_text())


@pytest.mark.parametrize("row", _WIRING, ids=lambda row: row["name"])
def test_the_wiring_decisions_of_the_loader(row):
    """The repository test of context slots reads the same table."""
    if row["loader"] == "refuses":
        with pytest.raises(ContextInjectionError, match=re.escape(row["loaderSays"])):
            inject_context_subflows(row["doc"], "t")
        return
    _, report = inject_context_subflows(row["doc"], "t")
    assert [entry["slot"] for entry in report if "filled" not in entry] == row["injects"]


def test_a_slot_with_a_file_form_is_read_as_written_also_in_an_embedded_flow():
    """The repository test of the install gate and the package check reads the same document."""
    row = json.loads((Path(__file__).parent / "fixtures" / "context_slot_entries.json").read_text())["fileFormDocument"]
    read = {
        flow["metadata"]["cinatra"]["packageName"]: {
            slot["slotId"]: slot["acceptedArtifactExtensions"] for slot in _validate_declared_slots(raw, "t")
        }
        for flow, raw in _find_declaration_carriers(_FlowIndex(row["document"]))
    }
    assert read == row["slots"]


def _orders(value):
    """The document with every table in the reverse order."""
    if isinstance(value, list):
        return [_orders(item) for item in value]
    if not isinstance(value, dict):
        return value
    return {
        key: {name: _orders(entry) for name, entry in reversed(list(item.items()))}
        if key == "$referenced_components" and isinstance(item, dict)
        else _orders(item)
        for key, item in value.items()
    }


def _who(doc):
    """Who gets the parents' choices: per flow the slots a line answers, or the refusal."""
    index = _FlowIndex(doc)
    try:
        satisfied = _satisfied_child_slots(index, "t")
    except ContextInjectionError as error:
        return str(error)
    return sorted((str(flow.get("id") or ""), tuple(sorted(satisfied.get(id(flow), ())))) for flow in index.flows)


def _reading(doc):
    index = _FlowIndex(doc)
    return (
        sorted((str(flow.get("id") or ""), tuple(sorted(index.slots(flow)))) for flow in index.flows),
        sorted(name for _, name in index.unresolved),
        _who(doc),
    )


_TWO_AGENTS = json.loads((Path(__file__).parent / "fixtures" / "context_slot_entries.json").read_text())["twoAgentsForOneLine"]


def _one_agent(calls):
    """The shared two-agent document with one of the two agents, run by ``calls`` nodes."""
    doc = copy.deepcopy(_TWO_AGENTS["document"])
    table = doc["$referenced_components"]
    del table["child-b"]
    table["call-b"]["subflow"] = {"$component_ref": "child-a"}
    if calls == 1:
        del table["call-b"]
        doc["nodes"].pop()
    return doc


_LINES = [
    {"name": "a line and one agent", "flow": _one_agent(1)},
    {"name": "a line and one agent run twice", "flow": _one_agent(2)},
    {"name": "a line and two agents", "flow": _TWO_AGENTS["document"]},
]


@pytest.mark.parametrize("row", _PLACED + _LINES, ids=lambda row: row["name"])
def test_the_order_of_a_table_changes_no_reading(row):
    assert _reading(_orders(row["flow"])) == _reading(row["flow"])


def test_a_line_that_two_different_agents_fit_is_refused():
    """The repository test of the install gate reads the same document and sentence."""
    for doc in (_TWO_AGENTS["document"], _orders(_TWO_AGENTS["document"])):
        with pytest.raises(ContextInjectionError, match=re.escape(_TWO_AGENTS["sentence"])):
            inject_context_subflows(doc, "t")


@pytest.mark.parametrize("calls", [1, 2])
def test_a_line_that_one_agent_fits_names_it(calls):
    assert _who(_one_agent(calls)) == [("child-a", ("picture",)), ("root", ())]


def _named_on(on_definition, on_node, other=None):
    """The shared two-agent document with the second agent named on its flow, on the node that runs it, or both."""
    doc = copy.deepcopy(_TWO_AGENTS["document"])
    table = doc["$referenced_components"]
    name = table["child-b"]["metadata"]["cinatra"]["packageName"]
    if not on_definition:
        del table["child-b"]["metadata"]["cinatra"]["packageName"]
    if on_node:
        table["call-b"]["metadata"] = {"cinatra": {"packageName": other or name}}
    return doc


@pytest.mark.parametrize(
    "on_definition, on_node", [(True, False), (False, True), (True, True)], ids=["definition", "node", "both"]
)
def test_an_agent_counts_for_a_line_by_the_name_it_asks_as(on_definition, on_node):
    with pytest.raises(ContextInjectionError, match=re.escape(_TWO_AGENTS["sentence"])):
        inject_context_subflows(_named_on(on_definition, on_node), "t")


def test_two_different_names_of_one_agent_are_refused_where_a_line_stands():
    with pytest.raises(ContextInjectionError, match="ambiguous owner package for declared contextSlots"):
        inject_context_subflows(_named_on(True, True, other="@made-up/other-agent"), "t")


@pytest.mark.parametrize(
    "on_definition, on_node", [(True, False), (False, True), (True, True)], ids=["definition", "node", "both"]
)
@pytest.mark.parametrize("embedded", [False, True], ids=["the line at the root", "the line in an embedded agent"])
def test_the_pick_reaches_the_agent_by_the_name_it_asks_as(on_definition, on_node, embedded):
    doc, leaf = _agent("root", ["b"]), _agent("leaf", ["c"])
    doc["metadata"]["cinatra"]["parentSatisfiedContextSlots"] = [
        {"parentSlotId": "b", "childPackage": "@example-org/leaf", "childSlotId": "c"}
    ]
    _embed(doc, leaf, "call-leaf")
    if not on_definition:
        del leaf["metadata"]["cinatra"]["packageName"]
    if not on_node:
        del doc["$referenced_components"]["call-leaf"]["metadata"]
    if embedded:
        outer = _agent("outer")
        _embed(outer, doc, "call-root")
        doc = outer
    out, report = inject_context_subflows(doc, "t")
    composite = out["$referenced_components"]["root"] if embedded else out
    assert [(entry["slot"], entry.get("satisfies")) for entry in report] == [
        ("b", None),
        ("b", {"childPackage": "@example-org/leaf", "childSlotId": "c"}),
    ]
    assert [(edge["source_node"], edge["destination_input"]) for edge in composite["data_flow_connections"]
            if edge["destination_node"] == {"$component_ref": "call-leaf"}
            ] == [({"$component_ref": "context_b"}, "cContextSlotBindings")]


_TWO_NAMES = json.loads((Path(__file__).parent / "fixtures" / "context_slot_entries.json").read_text())["oneAgentTwoNames"]


@pytest.mark.parametrize("turned", [False, True], ids=["as written", "the other node first"])
def test_an_agent_that_two_nodes_name_differently_is_refused(turned):
    """The repository test of the install gate reads the same document."""
    doc = copy.deepcopy(_TWO_NAMES["document"])
    if turned:
        doc = _orders(doc)
        doc["nodes"].reverse()
    with pytest.raises(ContextInjectionError, match=_TWO_NAMES["sentence"]):
        inject_context_subflows(doc, "t")


def test_no_scope_copies_the_tables_of_a_flow_above(monkeypatch):
    """Counted: the scopes made depend on the tables, not on the edges. Each scope is its component's own table in
    front of the very tables around it, none of them copied."""
    made = []
    within = context_subflow_injection._within

    def counting(around, component):
        scope = within(around, component)
        if scope is not around:
            assert len(scope.maps) == len(around.maps) + 1
            assert all(layer is above for layer, above in zip(scope.maps[1:], around.maps))
            assert scope.maps[0] is component["$referenced_components"]
            made.append(scope)
        return scope

    monkeypatch.setattr(context_subflow_injection, "_within", counting)

    def scopes_made(edges):
        made.clear()
        deepest = {"deepest": {"component_type": "ApiNode", "id": "deepest"}}
        inner = {"inner": {"component_type": "ApiNode", "id": "inner", "$referenced_components": deepest}}
        table = {f"n{i}": {"component_type": "ApiNode", "id": f"n{i}"} for i in range(50)}
        table["n2"]["$referenced_components"] = inner
        ends = {"from_node": {"$component_ref": "n0"}, "to_node": {"$component_ref": "n1"}}
        _FlowIndex({
            "component_type": "Flow",
            "id": "root",
            "nodes": [{"$component_ref": name} for name in table],
            "control_flow_connections": [{"component_type": "ControlFlowEdge", "id": f"e{i}", **ends} for i in range(edges)],
            "$referenced_components": table,
        })
        # The tables in front of the empty one, nearest first, are these very objects.
        chains = sorted((scope.maps[:-1] for scope in made), key=len)
        for chain, expected in zip(chains, [[table], [inner, table], [deepest, inner, table]]):
            assert len(chain) == len(expected) and all(a is b for a, b in zip(chain, expected))
        return len(made)

    assert scopes_made(10) == scopes_made(1000) == 3


def test_a_sibling_that_shadows_a_name_changes_nothing_in_any_order():
    """The child reads its names where it is written, whoever names the child first."""
    doc, child = _agent("root"), _agent("child", ["c"])
    _place(doc, "b", _RESOLVE_URL)
    child["nodes"].append({"$component_ref": "context_b"})
    _embed(doc, child, "call-child")
    other = _agent("other")
    other["$referenced_components"]["context_b"] = {"component_type": "ApiNode", "id": "context_b"}
    _add_step(other, {"component_type": "FlowNode", "id": "call-again", "subflow": {"$component_ref": "child"}})
    _embed(doc, other, "call-other")
    entries = list(doc["$referenced_components"].items())
    named = [i for i, (name, _) in enumerate(entries) if name in ("context_b", "child", "call-child", "other", "call-other")]
    for order in itertools.permutations(named):
        moved = [entry for i, entry in enumerate(entries) if i not in named] + [entries[i] for i in order]
        with pytest.raises(ContextInjectionError, match="places a context step for slot 'b'"):
            inject_context_subflows({**doc, "$referenced_components": dict(moved)}, "t")


def test_a_name_two_tables_keep_and_none_around_is_refused_without_a_slot():
    """Neither flow that the two references stand for would be read."""
    doc = _agent("root")
    for call, package in (("call-one", "@x/one"), ("call-two", "@x/two")):
        leaf = _agent("leaf", ["c"])
        _add_step(doc, {"component_type": "FlowNode", "id": call,
                        "metadata": {"cinatra": {"packageName": package}},
                        "subflow": {"$component_ref": "leaf", "$referenced_components": {"leaf": leaf}}})
    with pytest.raises(ContextInjectionError, match="names component 'leaf', which several flows hold"):
        inject_context_subflows(doc, "t")


def test_an_extended_flow_listed_as_a_node_is_no_consumer():
    doc = _slim_spec([_slot()], consumer_inputs=[])
    _add_step(doc, {"component_type": "ExtendedFlow", "id": "kept", "nodes": [],
                    "inputs": [{"title": "contextSlotBindings", "type": "array"}]})
    with pytest.raises(ContextInjectionError, match="consum"):
        inject_context_subflows(doc, "t")


def test_the_token_is_filled_into_an_extended_flow_context_step():
    doc = _legacy_leaf_doc()
    del doc["metadata"]["cinatra"]["contextSlots"]
    subflow = doc["$referenced_components"][_LEGACY_SUBFLOW]
    subflow["component_type"] = "ExtendedFlow"
    _strip_token_plumbing(subflow)
    out, report = inject_context_subflows(doc, "t")
    assert [entry["filled"] for entry in report] == [[_TOKEN]]
    _assert_token_plumbing(out["$referenced_components"][_LEGACY_SUBFLOW])


def test_data_that_refers_to_an_agent_names_no_owner():
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    _embed(doc, leaf, "call-leaf")
    data = {"subflow": {"$component_ref": leaf["id"]}, "metadata": {"cinatra": {"packageName": "@x/other"}}}
    _add_step(doc, {"component_type": "ApiNode", "id": "send", "url": "https://example.org/x", "data": {"sent": data}})
    assert inject_context_subflows(doc, "t")[1]


def _caller(kind, call_id, flow_id):
    """A node of ``kind`` that runs the flow ``flow_id``, as that kind holds it."""
    held = {"$component_ref": flow_id}
    key, value = ("subflows", [held]) if kind == "ParallelFlowNode" else ("subflow", held)
    return {"component_type": kind, "id": call_id, "name": call_id, key: value,
            "metadata": {"cinatra": {"packageName": "@example-org/leaf"}}}


_ROWS = ["first row", "second row"]


def _hand_down_parent(kinds):
    """A parent that resolves slot ``b`` and hands the pick to slot ``c`` of an agent that each node of ``kinds``
    runs, one after another on the parent's way from its start to its own step."""
    doc, leaf = _agent("root", ["b"]), _agent("leaf", ["c"])
    # The library takes each component id once in a document.
    leaf = json.loads(re.sub(r'"(start|work|end)"', r'"leaf-\1"', json.dumps(leaf)))
    for flow in (doc, leaf):
        flow["metadata"]["cinatra"]["contextSlots"][0]["selectionMode"] = "autonomous"
    # A map or parallel step runs no AI step (cinatra#6469), so the agent's own step is a call of another kind.
    leaf["$referenced_components"]["leaf-work"]["url"] = "{{CINATRA_BASE_URL}}/work"
    # A handed pick arrives as text, so the step that uses it takes text.
    for taken in leaf["$referenced_components"]["leaf-work"]["inputs"]:
        taken["type"] = "string"
    refs = doc["$referenced_components"]
    refs["leaf"] = leaf
    wires = doc["data_flow_connections"]

    def wire(name, output, call_id, port):
        wires.append({"component_type": "DataFlowEdge", "name": f"{call_id}_{port}",
                      "source_node": {"$component_ref": name}, "source_output": output,
                      "destination_node": {"$component_ref": call_id}, "destination_input": port})

    calls = [f"call-{i}" for i in range(len(kinds))]
    for call_id, kind in zip(calls, kinds):
        _add_step(doc, _caller(kind, call_id, "leaf"))
        if kind.endswith("MapNode"):
            rows = {"title": "rows", "type": "array", "items": {"type": "string"}}
            if rows not in refs["start"]["inputs"]:
                refs["start"]["inputs"] = [*refs["start"]["inputs"], rows]
                doc["inputs"] = refs["start"]["inputs"]
            wire("start", "rows", call_id, "iterated_brief")
        else:
            wire("start", "brief", call_id, "brief")
    way = ["start", *calls, "work", "end"]
    doc["control_flow_connections"] = [
        {"component_type": "ControlFlowEdge", "name": f"then-{i}",
         "from_node": {"$component_ref": a}, "to_node": {"$component_ref": b}}
        for i, (a, b) in enumerate(zip(way, way[1:]))
    ]
    doc["metadata"]["cinatra"]["parentSatisfiedContextSlots"] = [
        {"parentSlotId": "b", "childPackage": "@example-org/leaf", "childSlotId": "c"}
    ]
    return doc


@pytest.mark.parametrize(
    "kinds",
    [
        ("FlowNode",),
        ("MapNode",),
        ("ParallelMapNode",),
        ("ParallelFlowNode",),
        ("FlowNode", "FlowNode"),
        ("FlowNode", "MapNode"),
        ("FlowNode", "ParallelMapNode"),
        ("FlowNode", "ParallelFlowNode"),
    ],
    ids="+".join,
)
def test_a_handed_pick_arrives_complete_at_every_run_of_the_agent(monkeypatch, tmp_path, kinds):
    """The parent is mounted and executed with the real library; only the application's answers are stood in. Every
    run of the agent, one for each item of a map, sends the whole pick."""
    pytest.importorskip("wayflowcore")

    import httpx
    from wayflowcore.agentspec import AgentSpecLoader
    from wayflowcore.executors.executionstatus import FinishedStatus
    from wayflowcore.steps import ApiCallStep

    import agent_loader as al

    pristine = ApiCallStep._execute_request
    while getattr(pristine, "__cinatra_patched__", False):
        pristine = pristine.__wrapped__
    monkeypatch.setattr(ApiCallStep, "_execute_request", pristine)
    monkeypatch.setenv("CINATRA_BASE_URL", "http://host.test")
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "test-token")
    al._patch_api_call_step_bridge_token()
    al._patch_input_step_asks_for_waiting_calls()

    pick = [{"artifactId": "a1"}, {"artifactId": "a2"}, {"artifactId": "a3"}]
    said = []

    def application(request):
        if request.url.path == "/api/context-resolve":
            return httpx.Response(200, json={
                "candidates": [], "slotMeta": {}, "selectedRefs": [], "selectionMode": "autonomous",
                "resolutionMode": "accumulate", "allocationToken": "token", "plannedRefs": [],
            })
        if request.url.path == "/api/context-finalize":
            return httpx.Response(200, json={"contextSlotBindings": pick})
        said.append(json.loads(request.content)["user"])
        return httpx.Response(200, json={"result": "done"})

    class Client(httpx.AsyncClient):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **{**kwargs, "transport": httpx.MockTransport(application)})

    monkeypatch.setattr(httpx, "AsyncClient", Client)
    _, _, mounted = _mount(monkeypatch, tmp_path, _hand_down_parent(kinds), AgentSpecLoader())
    inputs = {"brief": "one run"}
    if any(kind.endswith("MapNode") for kind in kinds):
        inputs["rows"] = _ROWS
    status = mounted.server.agent.start_conversation(inputs).execute()
    assert isinstance(status, FinishedStatus)

    # The agent's step says `brief: <brief> cContextSlotBindings: <pick>`; the parent's own step names slot b.
    runs = [line for line in said if "cContextSlotBindings" in line]
    briefs = [brief for kind in kinds for brief in (_ROWS if kind.endswith("MapNode") else ["one run"])]
    assert sorted(runs) == sorted(f"brief: {brief} cContextSlotBindings: {json.dumps(pick)}" for brief in briefs)


def test_the_index_holds_every_key_the_loader_reads_components_through():
    from agent_loader import _NESTING_KEYS

    assert set(_NESTING_KEYS) - {"$referenced_components"} <= set(_HOLDING_KEYS)


@pytest.mark.parametrize("handed_down", [True, False], ids=["handed down", "asked by the agent"])
def test_a_slot_handed_down_shares_its_id_with_a_placed_step(handed_down):
    doc, leaf, other = _agent("root", ["b"]), _agent("leaf", ["c"]), _agent("other")
    _place(other, "c", _RESOLVE_URL)
    _embed(doc, other, "call-other")
    _embed(doc, leaf, "call-leaf")
    if handed_down:
        doc["metadata"]["cinatra"]["parentSatisfiedContextSlots"] = [
            {"parentSlotId": "b", "childPackage": "@example-org/leaf", "childSlotId": "c"}
        ]
        records = {}
        inject_context_subflows(doc, "t", records=records)
        assert records == {}
        return
    with pytest.raises(ContextInjectionError, match="'leaf' declares context slot 'c', and another"):
        inject_context_subflows(doc, "t")


def _runnable(flow: Dict[str, Any]) -> Dict[str, Any]:
    """A fixture flow, which describes the injection only, as a document the real library loads: every flow gets an end
    and its control edges, a call step a url, and a map node a list to go through."""
    doc = copy.deepcopy(flow)
    brief = {"title": "brief", "type": "string"}

    def complete(value):
        if isinstance(value, list):
            for item in value:
                complete(item)
        if not isinstance(value, dict):
            return
        for item in list(value.values()):
            complete(item)
        kind = value.get("component_type")
        if kind:
            value.setdefault("name", value.get("id", "edge"))
        if kind == "Flow":
            end = f"{value['id']}-end"
            value["$referenced_components"][end] = {"component_type": "EndNode", "id": end, "name": end,
                                                    "branch_name": "next"}
            value["nodes"].append({"$component_ref": end})
            value["control_flow_connections"] = [
                {"component_type": "ControlFlowEdge", "name": f"then-{i}", "from_node": a, "to_node": b}
                for i, (a, b) in enumerate(zip(value["nodes"], value["nodes"][1:]))
            ]
            value.update(inputs=[brief], data_flow_connections=[], outputs=[])
        if kind == "StartNode":
            value["inputs"] = [brief]
        if kind == "ApiNode" and "url" not in value:
            value.update(url="http://work.test/x", http_method="POST", outputs=[],
                         data={p["title"]: "{{ %s }}" % p["title"] for p in value.get("inputs", [])})

    complete(doc)
    doc["agentspec_version"] = "26.1.0"
    refs = doc["$referenced_components"]
    for name, node in list(refs.items()):
        if node.get("component_type") != "MapNode":
            continue
        # The map takes every input of its flow once more, as `iterated_<name>`; one list is enough to go through.
        composed, _ = inject_context_subflows(doc, "t")
        start = refs[doc["start_node"]["$component_ref"]]
        start["inputs"] = start["inputs"] + [
            {"title": f"iterated_{port['title']}", "type": "string", "default": ""}
            for port in composed["$referenced_components"][node["subflow"]["$component_ref"]]["inputs"]
        ] + [{"title": "rows", "type": "array", "items": {"type": "string"}}]
        doc["inputs"] = start["inputs"]
        doc["data_flow_connections"] = [{
            "component_type": "DataFlowEdge", "name": "rows", "source_node": doc["start_node"], "source_output": "rows",
            "destination_node": {"$component_ref": name}, "destination_input": "iterated_brief",
        }]
    return doc


#: The nodes that run the flow of each slot of the shared table, by row: one entry for each caller.
_CALLERS = {
    "root only": {"first": [()]},
    "two embedded slots": {"first": [("root-call-leaf",)], "second": [("root-call-leaf",)]},
    "two callers two levels down": {
        "first": [("root-call-left", "left-call-leaf"), ("root-call-right", "right-call-leaf")],
    },
    "outer supplies first": {"outer": [()], "second": [("root-call-leaf",)]},
    "intermediate without slots": {"first": [("root-call-middle", "middle-call-leaf")]},
    "only definition names package": {"first": [("root-call-leaf",)]},
    "embedded supplies same slot": {"first": [("root-call-middle",)]},
    "parent supplies one of three": {"b": [("root-call-leaf",)], "c": [("root-call-leaf",)]},
    "also mapped": {"first": [("root-call-leaf",), ("each",)]},
}


@pytest.mark.parametrize("row", _RECORDS["rows"], ids=lambda row: row["name"])
def test_each_context_step_is_signed_where_it_stands(monkeypatch, tmp_path, row):
    """Each step of the shared table, as the mounted agent holds it at every place it stands, a nested flow and a mapped
    one included: the loader's wrapper sends it, and what leaves carries the proof and the record of the table."""
    pytest.importorskip("wayflowcore")
    import asyncio
    from types import SimpleNamespace

    import httpx
    from wayflowcore.agentspec import AgentSpecLoader
    from wayflowcore.steps import ApiCallStep

    import agent_loader as al

    pristine = ApiCallStep._execute_request
    while getattr(pristine, "__cinatra_patched__", False):
        pristine = pristine.__wrapped__
    monkeypatch.setattr(ApiCallStep, "_execute_request", pristine)
    monkeypatch.setenv("CINATRA_BASE_URL", "http://host.test")
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "test-token")
    monkeypatch.setenv("CINATRA_CONTEXT_ATTEST_KEY", _RECORDS["key"])
    al._patch_api_call_step_bridge_token()
    al._patch_input_step_asks_for_waiting_calls()
    _, _, mounted = _mount(monkeypatch, tmp_path, _runnable(row["flow"]), AgentSpecLoader())
    agent = mounted.server.agent

    def placed(flow, path=()):
        for name, step in flow.steps.items():
            if isinstance(step, ApiCallStep):
                yield path, step
            elif getattr(step, "flow", None) is not None:
                yield from placed(step.flow, (*path, name))

    class Sent(BaseException):
        pass

    calls = []

    def capture(request):
        calls.append(request)
        raise Sent

    real_client = httpx.AsyncClient

    def client(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(capture)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", client)
    now = _RECORDS["expiry"] - al._CONTEXT_ATTESTATION_TTL_SECONDS
    monkeypatch.setattr(al, "time", SimpleNamespace(time=lambda: now))

    expected = {s["nodeId"]: s for s in row["steps"]}
    sent_from = {}
    context_mark = al._WAYFLOW_CONTEXT_ID.set(_RECORDS["contextId"])
    # What the task runner of the loader sets for the agent it runs.
    records_mark = al._set_context_records_for(agent)
    try:
        for path, step in placed(agent):
            if step.id not in expected:
                continue
            inputs = {d.name: "x" for d in step.input_descriptors}
            with pytest.raises(Sent):
                asyncio.run(step._invoke_step_async(inputs, None))
            request = calls.pop()
            assert request.headers.get("X-Cinatra-Context-Node") == step.id, path
            assert request.headers.get("X-Cinatra-Context-Attestation") == expected[step.id]["attestation"], path
            assert json.loads(request.content).get("contextRecord", "") == expected[step.id]["encoded"], path
            sent_from.setdefault(step.id, []).append(path)
    finally:
        al._WAYFLOW_CONTEXT_RECORDS.reset(records_mark)
        al._WAYFLOW_CONTEXT_ID.reset(context_mark)
    # Each step leaves from every place it stands: a place is the nodes that lead to it, the context step last.
    assert {step_id: sorted(paths) for step_id, paths in sent_from.items()} == {
        step_id: sorted((*caller, f"Resolve {slot}") for caller in _CALLERS[row["name"]][slot])
        for step_id in expected
        for slot in [step_id.split("-")[1]]
    }


@pytest.mark.parametrize("field", ["flows", "context_providers"])
def test_an_agent_held_where_no_call_is_signed_does_not_mount(monkeypatch, tmp_path, field):
    doc, leaf = _agent("root"), _agent("leaf", ["c"])
    # An AI step there is refused for itself (cinatra#6469), so the agent's own step is a call of another kind.
    # It has an id of its own: the flow around it has an AI step with the id `work`.
    leaf["$referenced_components"]["work"].update(id="leaf-work", url="{{CINATRA_BASE_URL}}/work")
    if field == "flows":
        agent = {"component_type": "ExtendedAgent", "id": "helper", "flows": [leaf]}
        _add_step(doc, {"component_type": "ExtendedAgentNode", "id": "ask", "agent": agent})
    else:
        provider = {"component_type": "PluginFlowContextProvider", "id": "provider", "flow": leaf}
        doc.update(component_type="ExtendedFlow", context_providers=[provider])
    with pytest.raises(ValueError, match="the context step 'ctx-c-.*' of an embedded agent stands where"):
        _mount(monkeypatch, tmp_path, doc)


@pytest.mark.parametrize("row", _RECORDS["rows"], ids=lambda row: row["name"])
def test_every_signed_call_belongs_to_the_definition_that_signs_it(row):
    import agent_loader as al

    records = {}
    composed, _ = inject_context_subflows(row["flow"], row["name"], records=records)
    components, definitions = {}, []

    def walk(node):
        if isinstance(node, list):
            for item in node:
                walk(item)
        elif isinstance(node, dict):
            if node.get("component_type") == "Flow":
                definitions.append(node)
            for key, value in (node.get("$referenced_components") or {}).items():
                assert key not in components, "a made-up flow names each component once"
                components[key] = value
            for value in node.values():
                walk(value)

    walk(composed)
    runs = []
    for definition in definitions:
        for node in definition["nodes"]:
            step = components[node["$component_ref"]]
            if step["component_type"] != "FlowNode":
                continue
            for inner in components[step["subflow"]["$component_ref"]]["nodes"]:
                call = components[inner["$component_ref"]]
                if call["id"] in records:
                    # The runtime's own table: only such a call gets a signed header.
                    assert al._HOST_ROUTE_WRITTEN_URLS[call["url"]] == "context"
                    runs.append((call["id"], definition["metadata"]["cinatra"]["packageName"]))
    assert sorted(runs) == sorted((step, r["packageName"]) for step, r in records.items())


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
    # cinatra#6469: the other documented difference, the waiting step after each AI step.
    assert al._waiting_calls.insert_waiting_steps(expected, "@example-org/under-test", al._signed_ai_steps(expected))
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
    monkeypatch.setattr(al._waiting_calls, "insert_waiting_steps", lambda doc, label, is_ai_step: [])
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


def test_first_embedded_context_call(monkeypatch, tmp_path):
    pytest.importorskip("wayflowcore")
    import asyncio
    from types import SimpleNamespace

    import httpx
    from wayflowcore.agentserver.server import A2AServer
    from wayflowcore.agentspec import AgentSpecLoader
    from wayflowcore.steps import ApiCallStep

    import agent_loader as al

    row = next(r for r in _RECORDS["rows"] if r["name"] == "two embedded slots")
    expected = row["firstCall"]
    # The fixture describes injection only. Supply end nodes and a runnable work API.
    doc = copy.deepcopy(row["flow"])
    refs = doc["$referenced_components"]
    owner = refs["leaf"]["metadata"]["cinatra"]
    leaf = _slim_spec(
        owner["contextSlots"], ["firstContextSlotBindings", "secondContextSlotBindings"],
        owner["packageName"],
    )
    doc["agentspec_version"] = leaf.pop("agentspec_version")
    refs["leaf"] = leaf
    leaf["id"] = "leaf"
    doc["name"] = "Root"
    doc["inputs"] = leaf["inputs"].copy()
    doc["outputs"] = leaf["outputs"]
    refs["root-start"].update(name="Start", inputs=doc["inputs"])
    refs["root-call-leaf"]["name"] = "Leaf"
    refs["root-end"] = leaf["$referenced_components"]["end"].copy()
    refs["root-end"]["id"] = "root-end"
    doc["nodes"].append({"$component_ref": "root-end"})
    doc["control_flow_connections"] = copy.deepcopy(leaf["control_flow_connections"])
    doc["data_flow_connections"] = copy.deepcopy(leaf["data_flow_connections"])
    ids = {"start": "root-start", "work": "root-call-leaf", "end": "root-end"}
    for edge in doc["control_flow_connections"] + doc["data_flow_connections"]:
        for ref in edge.values():
            if isinstance(ref, dict) and "$component_ref" in ref:
                ref["$component_ref"] = ids[ref["$component_ref"]]

    pristine = ApiCallStep._execute_request
    while getattr(pristine, "__cinatra_patched__", False):
        pristine = pristine.__wrapped__
    monkeypatch.setattr(ApiCallStep, "_execute_request", pristine)
    monkeypatch.setenv("CINATRA_BASE_URL", "http://host.test")
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "test-token")
    monkeypatch.setenv("CINATRA_CONTEXT_ATTEST_KEY", _RECORDS["key"])
    al._patch_api_call_step_bridge_token()
    al._patch_input_step_asks_for_waiting_calls()
    _, _, mounted = _mount(monkeypatch, tmp_path, doc, AgentSpecLoader())
    flow = mounted.server.agent

    class FirstCall(BaseException):
        pass

    calls = []

    def capture(request):
        calls.append(request)
        raise FirstCall

    real_client = httpx.AsyncClient

    def client(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(capture)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", client)
    # A number of its own: the server test reads the call this long before its expiry.
    now = _RECORDS["expiry"] - 300
    monkeypatch.setattr(al, "time", SimpleNamespace(time=lambda: now))

    # The task runner of the loader sets the context id and the records.
    al._patch_serve_agent_flow_validation()
    al._patch_a2a_storage_scrub_run_token()
    al._patch_wayflow_flow_skip_pre_execute()
    server = A2AServer()
    server.serve_agent(flow, url="http://runtime.test/agents/cinatra/under-test/")
    message = {
        "kind": "message",
        "role": "user",
        "message_id": "first",
        "parts": [{"kind": "text", "text": json.dumps({
            "brief": "test",
            # The dispatch puts the run's credential here.
            al.CINATRA_RUN_TOKEN_MESSAGE_KEY: "made-up-run-token",
        })}],
    }

    async def run():
        context_id = _RECORDS["contextId"]
        task = await server._storage.submit_task(context_id, message)
        await server._worker.run_task({"id": task["id"], "context_id": context_id, "message": message})

    with pytest.raises(FirstCall):
        asyncio.run(run())
    (request,) = calls
    # The whole request, so the server's test can send it as it is. Left out are
    # only the headers that the HTTP client writes about the transport itself.
    transport = {"accept", "accept-encoding", "connection", "content-length", "host", "user-agent"}
    assert {
        "method": request.method,
        # With the query string, if the loader ever writes one.
        "path": request.url.raw_path.decode("ascii"),
        "headers": {
            name: value for name, value in request.headers.items() if name not in transport
        },
        "body": json.loads(request.content),
    } == expected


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
# Installed packs may carry author-placed context subflows (a marker FlowNode
# plus its hand-copied subflow) written before the token existed, so their
# resolve step declares no allocationToken output and their finalize bodies
# send none. The loader fills exactly that plumbing from the template at load
# time; a definition that already carries the token is untouched.
# That older shape is made here from the hand-authored fixture: another slot
# name, no token plumbing, and `selectedRefs` where the autonomous finalize
# now takes `plannedRefs`.
# ---------------------------------------------------------------------------

_TOKEN = "allocationToken"
_LEGACY_SLOT = "notesContext"
_LEGACY_SUBFLOW = "context-notesContext-subflow"
_RESOLVE = "ctx-notesContext-resolve_context"
_FINALIZE_INTERACTIVE = "ctx-notesContext-finalize_interactive"
_FINALIZE_AUTONOMOUS = "ctx-notesContext-finalize_autonomous"


def _legacy() -> Dict[str, Any]:
    """The marker and subflow as an author copied them before the token."""
    legacy = json.loads(
        json.dumps(_hand_authored()).replace("ideaContext", _LEGACY_SLOT)
    )
    subflow = legacy["subflow"]
    _strip_token_plumbing(subflow)
    rc = subflow["$referenced_components"]
    rc[_RESOLVE]["outputs"] = [
        o for o in rc[_RESOLVE]["outputs"] if o["title"] != "plannedRefs"
    ]
    autonomous = rc[_FINALIZE_AUTONOMOUS]
    autonomous["data"]["userResponse"] = autonomous["data"]["userResponse"].replace(
        "plannedRefs", "selectedRefs"
    )
    for port in autonomous["inputs"]:
        if port["title"] == "plannedRefs":
            port["title"] = "selectedRefs"
    for edge in subflow["data_flow_connections"]:
        if edge["source_output"] == "plannedRefs":
            edge["source_output"] = (
                "candidates"
                if edge["destination_input"] == "candidates"
                else "selectedRefs"
            )
        if edge["destination_input"] == "plannedRefs":
            edge["destination_input"] = "selectedRefs"
    return legacy


def _legacy_leaf_doc() -> Dict[str, Any]:
    """The leaf shape: a root declaring the slot and carrying the
    author-placed marker plus its token-less subflow."""
    legacy = _legacy()
    doc = _slim_spec([_slot(_LEGACY_SLOT)])
    refs = doc["$referenced_components"]
    refs[_LEGACY_SUBFLOW] = copy.deepcopy(legacy["subflow"])
    refs["context_notesContext"] = copy.deepcopy(legacy["marker"])
    doc["nodes"].append({"$component_ref": "context_notesContext"})
    return doc


def _template_token_parts() -> Dict[str, Any]:
    """The template's own token plumbing, rendered for the legacy slot."""
    tmpl = build_context_subflow(_LEGACY_SLOT)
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


def test_3685_legacy_fixture_is_the_token_less_shape() -> None:
    legacy = _legacy()
    assert legacy["marker"]["metadata"]["cinatra"]["purpose"] == (
        "author-placed-context-resolution-for-notesContext"
    )
    assert legacy["marker"]["subflow"] == {"$component_ref": _LEGACY_SUBFLOW}
    assert _TOKEN not in json.dumps(legacy)
    assert "plannedRefs" not in json.dumps(legacy)


def test_3685_legacy_leaf_subflow_gets_the_allocation_token_filled() -> None:
    doc = _legacy_leaf_doc()
    before = copy.deepcopy(doc)
    out, report = inject_context_subflows(doc, "t")

    assert out is not doc
    assert doc == before  # the input is never mutated
    subflow = out["$referenced_components"][_LEGACY_SUBFLOW]
    _assert_token_plumbing(subflow)
    assert report == [
        {
            "slot": _LEGACY_SLOT,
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
    _strip_token_plumbing(stripped["$referenced_components"][_LEGACY_SUBFLOW])
    assert stripped == before


def test_3685_compiled_orchestrator_nested_subflow_gets_the_token_filled() -> None:
    """The orchestrator shape: the root declares no contextSlots; the marker and
    its prefixed subflow sit in a nested definition that declares none."""
    legacy = _legacy()
    prefix = "text-maker-agent__"
    nested_subflow = copy.deepcopy(legacy["subflow"])
    nested_subflow["id"] = prefix + _LEGACY_SUBFLOW
    marker = copy.deepcopy(legacy["marker"])
    marker["id"] = prefix + "context_notesContext"
    marker["subflow"] = {"$component_ref": prefix + _LEGACY_SUBFLOW}
    nested = {
        "agentspec_version": "26.1.0",
        "component_type": "Flow",
        "id": "text-maker-agent-subflow",
        "name": "Text maker",
        "start_node": {"$component_ref": prefix + "context_notesContext"},
        "nodes": [{"$component_ref": prefix + "context_notesContext"}],
        "control_flow_connections": [],
        "data_flow_connections": [],
        "$referenced_components": {
            prefix + _LEGACY_SUBFLOW: nested_subflow,
            prefix + "context_notesContext": marker,
        },
    }
    root = _slim_spec([], consumer_inputs=[], package_name="@cinatra-ai/slim-orchestrator")
    root["metadata"]["cinatra"].pop("contextSlots")
    root["$referenced_components"]["text-maker-agent-subflow"] = nested
    before = copy.deepcopy(root)

    out, report = inject_context_subflows(root, "t")

    assert out is not root and root == before
    filled = out["$referenced_components"]["text-maker-agent-subflow"][
        "$referenced_components"
    ][prefix + _LEGACY_SUBFLOW]
    _assert_token_plumbing(filled)
    assert report == [
        {
            "slot": _LEGACY_SLOT,
            "definition": "text-maker-agent-subflow",
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
            "filled": [_TOKEN],
        }
    ]
    stripped = copy.deepcopy(out)
    _strip_token_plumbing(
        stripped["$referenced_components"]["text-maker-agent-subflow"][
            "$referenced_components"
        ][prefix + _LEGACY_SUBFLOW]
    )
    assert stripped == before


def test_3685_mount_sends_the_filled_token_to_load_json(
    monkeypatch, tmp_path: Path
) -> None:
    doc = _legacy_leaf_doc()
    raw, fake_loader, mounted = _mount(monkeypatch, tmp_path, doc)

    assert len(fake_loader.loaded) == 1
    loaded = json.loads(fake_loader.loaded[0])
    rc = loaded["$referenced_components"][_LEGACY_SUBFLOW]["$referenced_components"]
    assert _TOKEN in [o["title"] for o in rc[_RESOLVE]["outputs"]]
    for finalize in (_FINALIZE_INTERACTIVE, _FINALIZE_AUTONOMOUS):
        assert rc[finalize]["data"][_TOKEN] == "{{ allocationToken }}"
        assert "{{CINATRA_BASE_URL}}" not in rc[finalize]["url"]
    assert mounted.composed_oas is not None
    assert [r["slot"] for r in mounted.context_injection] == [_LEGACY_SLOT]
    assert getattr(mounted.server.agent, "_cinatra_context_injection", None) == {
        "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
        "slots": [_LEGACY_SLOT],
    }


def test_3685_partial_plumbing_only_the_missing_pieces_are_added() -> None:
    parts = _template_token_parts()
    doc = _legacy_leaf_doc()
    subflow = doc["$referenced_components"][_LEGACY_SUBFLOW]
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
    out_subflow = out["$referenced_components"][_LEGACY_SUBFLOW]
    _assert_token_plumbing(out_subflow, filled=(_FINALIZE_AUTONOMOUS,))
    out_rc = out_subflow["$referenced_components"]
    before_rc = before["$referenced_components"][_LEGACY_SUBFLOW][
        "$referenced_components"
    ]
    assert out_rc[_RESOLVE] == before_rc[_RESOLVE]
    assert out_rc[_FINALIZE_INTERACTIVE] == before_rc[_FINALIZE_INTERACTIVE]
    before_edges = before["$referenced_components"][_LEGACY_SUBFLOW][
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
    assert [r["slot"] for r in report] == [_LEGACY_SLOT]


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
    once, report = inject_context_subflows(_legacy_leaf_doc(), "t")
    assert report
    twice, report2 = inject_context_subflows(once, "t")
    assert twice is once
    assert report2 == []


def test_3685_marker_less_declaration_still_gets_the_full_template() -> None:
    doc = _slim_spec([_slot(_LEGACY_SLOT)])
    composed, report = inject_context_subflows(doc, "t")
    assert report == [
        {
            "slot": _LEGACY_SLOT,
            "definition": "slim-agent-flow",
            "packageName": "@cinatra-ai/slim-agent",
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
        }
    ]
    assert composed["$referenced_components"][_LEGACY_SUBFLOW] == (
        build_context_subflow(_LEGACY_SLOT)
    )


def test_3685_context_api_nodes_without_a_marker_are_untouched() -> None:
    """The context-selection-agent shape (trimmed): its own resolve and
    finalize ApiNodes, no marker, an empty declaration."""
    doc = copy.deepcopy(_legacy()["subflow"])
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


# ---------------------------------------------------------------------------
# cinatra#6457 - a person's choice arrives through a step the author placed.
#
# The marker keeps the loader from adding a step of its own, so the placed step
# must do the whole work: the run stops at its gate, and what the person picks
# there reaches the step behind it. The real loader mounts the flow and the real
# runtime runs it against a small HTTP server that stands for the application.
# ---------------------------------------------------------------------------

_PLACED_SLOT = "ideaContext"
_PLACED_STEP = f"context_{_PLACED_SLOT}"
_PLACED_GATE = f"ctx-{_PLACED_SLOT}-context_select_gate"
_PICKED = {"artifactId": "picked-artifact", "representationRevisionId": "r1", "digest": "d1"}
_OTHER = {"artifactId": "other-artifact", "representationRevisionId": "r2", "digest": "d2"}


def _ref(cid: str) -> Dict[str, str]:
    return {"$component_ref": cid}


def _control(a: str, b: str) -> Dict[str, Any]:
    return {"component_type": "ControlFlowEdge", "name": f"{a}_to_{b}", "from_node": _ref(a), "to_node": _ref(b)}


def _data(a: str, out: str, b: str, into: str) -> Dict[str, Any]:
    return {"component_type": "DataFlowEdge", "name": f"{a}_{out}_to_{b}_{into}", "source_node": _ref(a),
            "source_output": out, "destination_node": _ref(b), "destination_input": into}


def _placed_flow() -> Dict[str, Any]:
    """start -> prepare -> the placed context step -> work -> end."""
    doc = _slim_spec([_slot(_PLACED_SLOT)])
    hand = _hand_authored()
    refs = doc["$referenced_components"]
    subflow = hand["subflow"]
    refs[subflow["id"]] = subflow
    refs[_PLACED_STEP] = {**hand["marker"], "inputs": subflow["inputs"], "outputs": subflow["outputs"]}
    refs["prepare"] = {
        "component_type": "ApiNode", "id": "prepare", "name": "Prepare",
        "url": "{{CINATRA_BASE_URL}}/api/llm-bridge", "http_method": "POST",
        "data": {"user": "prepare: {{ brief }}"},
        "inputs": [{"title": "brief", "type": "string"}],
        "outputs": [{"title": "prepared", "type": "string"}],
    }
    given = [{"title": t, "type": "string"} for t in ("brief", "parentRunId", "parentPackageName", "slotId")]
    refs["start"]["inputs"] = given
    doc["inputs"] = given
    doc["nodes"] += [_ref("prepare"), _ref(_PLACED_STEP)]
    doc["control_flow_connections"] = [
        _control("start", "prepare"), _control("prepare", _PLACED_STEP), _control(_PLACED_STEP, "work"), _control("work", "end"),
    ]
    doc["data_flow_connections"] += [
        _data("start", "brief", "prepare", "brief"),
        *[_data("start", t, _PLACED_STEP, t) for t in ("parentRunId", "parentPackageName", "slotId")],
        _data(_PLACED_STEP, "contextSlotBindings", "work", "contextSlotBindings"),
    ]
    return doc


def _answer(path: str, body: Dict[str, Any]) -> Dict[str, Any]:
    """What the application answers. The binding is made from the body the flow sent, as the real route does."""
    if path == "/api/context-resolve":
        return {"candidates": [_PICKED, _OTHER], "selectedRefs": [], "plannedRefs": [_PICKED, _OTHER], "slotMeta": _slot(_PLACED_SLOT),
                "selectionMode": "interactive", "resolutionMode": "accumulate", "allocationToken": "token-1"}
    if path == "/api/context-finalize":
        answer = json.loads(body["userResponse"])
        return {"contextSlotBindings": [{"slotId": body["slotId"], "refs": answer["selectedRefs"]}]}
    return {"prepared": "ready", "result": "done"}


@pytest.fixture
def application(monkeypatch):
    calls: List[Any] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - the name http.server calls
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, body))
            raw = json.dumps(_answer(self.path, body)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_args):
            pass

    server = HTTPServer(("localhost", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = f"http://localhost:{server.server_port}"
    monkeypatch.setenv("CINATRA_BASE_URL", base_url)
    yield base_url, calls
    server.shutdown()
    server.server_close()


# red-first-pin: test_what_the_person_picks_in_a_placed_context_step_reaches_the_step_behind_it
def test_what_the_person_picks_in_a_placed_context_step_reaches_the_step_behind_it(
    application, monkeypatch, tmp_path
):
    pytest.importorskip("wayflowcore")
    import agent_loader as al
    from wayflowcore.agentserver.server import A2AServer  # type: ignore
    from wayflowcore.agentspec import AgentSpecLoader  # type: ignore
    from wayflowcore.executors.executionstatus import (  # type: ignore
        FinishedStatus,
        UserMessageRequestStatus,
    )

    # The loader's own start-up patch, undone after the test: a flow whose only pause is inside a step mounts.
    monkeypatch.setattr(
        A2AServer, "serve_agent", getattr(A2AServer.serve_agent, "__wrapped__", A2AServer.serve_agent)
    )
    al._patch_serve_agent_flow_validation()
    al._patch_input_step_asks_for_waiting_calls()
    base_url, calls = application
    raw = json.dumps(_placed_flow()).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    mounted = al._mount_one_sync(
        AgentSpecLoader(), "vendor", "placed", oas, hashlib.sha256(raw).hexdigest(), base_url
    )
    conversation = mounted.server.agent.start_conversation(inputs={
        "brief": "b", "parentRunId": "run-1", "parentPackageName": "@example/made-up-agent", "slotId": _PLACED_SLOT,
    })

    # The run gets past the first step, looks up the context once, and stops at the placed step's gate.
    status = conversation.execute()
    assert isinstance(status, UserMessageRequestStatus)
    assert al._find_yielding_step_id(status, conversation) == _PLACED_GATE
    assert [path for path, _ in calls] == ["/api/llm-bridge", "/api/context-resolve"]
    assert calls[1][1]["parentRunId"] == "run-1"
    assert calls[1][1]["slotId"] == _PLACED_SLOT
    offered = [m.content for m in conversation.get_messages() if "candidates" in (m.content or "")]
    assert len(offered) == 1
    assert json.loads(offered[0])["candidates"] == [_PICKED, _OTHER]

    # The person picks one of the two.
    pick = json.dumps({"slotId": _PLACED_SLOT, "resolutionMode": "accumulate", "selectedRefs": [_PICKED]})
    conversation.append_user_message(pick)
    assert isinstance(conversation.execute(), FinishedStatus)
    assert [path for path, _ in calls[2:]] == ["/api/context-finalize", "/api/llm-bridge"]
    finalized, worked = (body for _, body in calls[2:])
    assert finalized["userResponse"] == pick
    assert finalized["allocationToken"] == "token-1"
    assert finalized["selectionMode"] == "interactive"
    assert _PICKED["artifactId"] in worked["user"]
    assert _OTHER["artifactId"] not in worked["user"]


def test_stored_context_flow_matches_mount() -> None:
    """The flow the host's route test reads is what the loader mounts, apart from
    the screen of the select step: the fixture names a made-up one."""
    fixture = json.loads(
        (Path(__file__).parent / "fixtures" / "context_run_flow.json").read_text()
    )
    mounted, _ = inject_context_subflows(fixture["installed"], "composite")
    step = mounted["$referenced_components"]["left"]["$referenced_components"][
        "context-detail-subflow"
    ]["$referenced_components"]["ctx-detail-context_select_gate"]
    step["metadata"]["cinatra"]["renderer"] = "@example/picker:context-selector"
    assert mounted == fixture["stored"]


def _run_twice_flow() -> Dict[str, Any]:
    """An agent with one slot that runs one embedded agent twice and hands its pick down."""
    child = _slim_spec([_slot("detail")], package_name="@example/made-up-child-agent")
    names = {name: f"child-{name}" for name in child["$referenced_components"]}
    text = json.dumps(child)
    for name, renamed in names.items():
        text = text.replace(f'"$component_ref": "{name}"', f'"$component_ref": "{renamed}"')
    child = json.loads(text)
    child["id"] = child["name"] = "child"
    # The handed-down input is a string, so the step of the embedded agent reads a string.
    next(i for i in child["$referenced_components"]["work"]["inputs"] if i["title"] == "contextSlotBindings")["type"] = "string"
    child["$referenced_components"] = {
        names[name]: {**component, "id": names[name]} for name, component in child["$referenced_components"].items()
    }
    for edge in child["control_flow_connections"] + child["data_flow_connections"]:
        edge["name"] = "child_" + edge["name"]

    doc = _slim_spec([_slot(_PLACED_SLOT)], package_name="@example/made-up-agent")
    doc["metadata"]["cinatra"]["parentSatisfiedContextSlots"] = [
        {"parentSlotId": _PLACED_SLOT, "childPackage": "@example/made-up-child-agent", "childSlotId": "detail"}
    ]
    given = [{"title": t, "type": "string"} for t in ("brief", "cinatra_run_id", "projectId")]
    refs = doc["$referenced_components"]
    refs["start"]["inputs"] = given
    doc["inputs"] = copy.deepcopy(given)
    refs["child"] = child
    for call in ("first-call", "second-call"):
        refs[call] = {"component_type": "FlowNode", "id": call, "name": call, "subflow": {"$component_ref": "child"}}
        doc["nodes"].append({"$component_ref": call})
        doc["data_flow_connections"].append(_data("start", "brief", call, "brief"))
        doc["data_flow_connections"][-1]["name"] += f"_{call}"
    doc["control_flow_connections"] = [
        _control("start", "work"), _control("work", "first-call"), _control("first-call", "second-call"), _control("second-call", "end"),
    ]
    return doc


@pytest.mark.parametrize("written", ["a calling node", "the agent in its call"])
def test_a_call_that_is_not_written_by_name_is_not_read(written):
    doc = _run_twice_flow()
    table = doc["$referenced_components"]
    doc["nodes"] = [n for n in doc["nodes"] if n["$component_ref"] != "second-call"]
    del table["second-call"]
    if written == "a calling node":
        doc["nodes"] = [
            table.pop("first-call") if n["$component_ref"] == "first-call" else n for n in doc["nodes"]
        ]
    else:
        table["first-call"]["subflow"] = table.pop("child")
    with pytest.raises(ContextInjectionError, match="resolves no node running that agent"):
        inject_context_subflows(doc, "made-up")


def _run_of_an_asking_agent() -> Dict[str, Any]:
    """An agent without a slot that runs one embedded agent, which declares a slot and asks for it itself."""
    child = _slim_spec([_slot(_PLACED_SLOT)], package_name="@example/made-up-child-agent")
    text = json.dumps(child)
    names = {name: f"child-{name}" for name in child["$referenced_components"]}
    for name, renamed in names.items():
        text = text.replace(f'"$component_ref": "{name}"', f'"$component_ref": "{renamed}"')
    child = json.loads(text)
    child["id"] = child["name"] = "child"
    child["$referenced_components"] = {
        names[name]: {**component, "id": names[name]} for name, component in child["$referenced_components"].items()
    }
    for edge in child["control_flow_connections"] + child["data_flow_connections"]:
        edge["name"] = "child_" + edge["name"]

    doc = _slim_spec([], package_name="@example/made-up-agent")
    del doc["metadata"]["cinatra"]["contextSlots"]
    given = [{"title": t, "type": "string"} for t in ("brief", "cinatra_run_id", "projectId")]
    refs = doc["$referenced_components"]
    del refs["work"]
    refs["start"]["inputs"] = given
    doc["inputs"] = copy.deepcopy(given)
    refs["child"] = child
    refs["call"] = {"component_type": "FlowNode", "id": "call", "name": "call", "subflow": {"$component_ref": "child"}}
    doc["nodes"] = [_ref("start"), _ref("call"), _ref("end")]
    doc["control_flow_connections"] = [_control("start", "call"), _control("call", "end")]
    refs["end"]["outputs"] = copy.deepcopy(child["outputs"])
    doc["data_flow_connections"] = [
        *[_data("start", t["title"], "call", t["title"]) for t in given],
        _data("call", "result", "end", "result"),
    ]
    return doc


@pytest.mark.parametrize("mode", ["interactive", "autonomous"])
def test_each_closing_step_of_an_embedded_agent_sends_its_record_signed(mode, application, monkeypatch, tmp_path):
    """The run is real up to the answers of the application: the step is signed where the loader signs it."""
    pytest.importorskip("wayflowcore")
    import agent_loader as al
    from wayflowcore.agentserver.server import A2AServer  # type: ignore
    from wayflowcore.agentspec import AgentSpecLoader  # type: ignore
    from wayflowcore.executors.executionstatus import (  # type: ignore
        FinishedStatus,
        UserMessageRequestStatus,
    )
    from wayflowcore.steps import ApiCallStep  # type: ignore

    answers = _answer

    def answering(path, body):
        given = answers(path, body)
        return {**given, "selectionMode": mode} if path == "/api/context-resolve" else given

    monkeypatch.setattr(sys.modules[__name__], "_answer", answering)
    heard: List[Any] = []
    base_url, calls = application
    pristine = ApiCallStep._execute_request
    while getattr(pristine, "__cinatra_patched__", False):
        pristine = pristine.__wrapped__

    async def overhearing(step, request):
        # Called by the loader's wrapper, so the request carries what the loader put on it.
        heard.append((str(request.get("url", "")), dict(request["headers"])))
        return await pristine(step, request)

    monkeypatch.setattr(ApiCallStep, "_execute_request", overhearing)
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "test-token")
    monkeypatch.setenv("CINATRA_CONTEXT_ATTEST_KEY", _RECORDS["key"])
    al._patch_api_call_step_bridge_token()
    al._patch_input_step_asks_for_waiting_calls()
    monkeypatch.setattr(
        A2AServer, "serve_agent", getattr(A2AServer.serve_agent, "__wrapped__", A2AServer.serve_agent)
    )
    al._patch_serve_agent_flow_validation()
    raw = json.dumps(_run_of_an_asking_agent()).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    mounted = al._mount_one_sync(
        AgentSpecLoader(), "vendor", "asking", oas, hashlib.sha256(raw).hexdigest(), base_url
    )
    agent = mounted.server.agent
    context_token = al._WAYFLOW_CONTEXT_ID.set(_RECORDS["contextId"])
    records_token = al._set_context_records_for(agent)
    try:
        conversation = agent.start_conversation(inputs={"brief": "b", "cinatra_run_id": "run-1", "projectId": ""})
        status = conversation.execute()
        if mode == "interactive":
            assert isinstance(status, UserMessageRequestStatus)
            conversation.append_user_message(
                json.dumps({"slotId": _PLACED_SLOT, "resolutionMode": "accumulate", "selectedRefs": [_PICKED]})
            )
            status = conversation.execute()
        assert isinstance(status, FinishedStatus)
    finally:
        al._WAYFLOW_CONTEXT_RECORDS.reset(records_token)
        al._WAYFLOW_CONTEXT_ID.reset(context_token)

    records = agent._cinatra_context_records
    sent = [(path, body) for path, body in calls if path.startswith("/api/context-")]
    signed = [headers for url, headers in heard if "/api/context-" in url]
    assert [path for path, _ in sent] == ["/api/context-resolve", "/api/context-finalize"]
    closing = f"ctx-{_PLACED_SLOT}-finalize_{mode}"
    assert [h["X-Cinatra-Context-Node"] for h in signed] == [f"ctx-{_PLACED_SLOT}-resolve_context", closing]
    for (_, body), headers in zip(sent, signed):
        node_id = headers["X-Cinatra-Context-Node"]
        record = al.encode_context_record(records[node_id])
        assert body["contextRecord"] == record
        version, expiry, _ = headers["X-Cinatra-Context-Attestation"].split(":")
        assert version == "v3"
        assert headers["X-Cinatra-Context-Attestation"] == al.sign_context_attestation(
            _RECORDS["key"], _RECORDS["contextId"], node_id, int(expiry), record
        )


def test_one_agent_run_by_two_nodes_gets_the_pick_at_both(application, monkeypatch, tmp_path):
    pytest.importorskip("wayflowcore")
    import agent_loader as al
    from wayflowcore.agentserver.server import A2AServer  # type: ignore
    from wayflowcore.agentspec import AgentSpecLoader  # type: ignore
    from wayflowcore.executors.executionstatus import (  # type: ignore
        FinishedStatus,
        UserMessageRequestStatus,
    )

    monkeypatch.setattr(
        A2AServer, "serve_agent", getattr(A2AServer.serve_agent, "__wrapped__", A2AServer.serve_agent)
    )
    al._patch_serve_agent_flow_validation()
    al._patch_input_step_asks_for_waiting_calls()
    base_url, calls = application
    raw = json.dumps(_run_twice_flow()).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    mounted = al._mount_one_sync(
        AgentSpecLoader(), "vendor", "twice", oas, hashlib.sha256(raw).hexdigest(), base_url
    )
    conversation = mounted.server.agent.start_conversation(
        inputs={"brief": "b", "cinatra_run_id": "run-1", "projectId": ""}
    )
    assert isinstance(conversation.execute(), UserMessageRequestStatus)
    conversation.append_user_message(
        json.dumps({"slotId": _PLACED_SLOT, "resolutionMode": "accumulate", "selectedRefs": [_PICKED]})
    )
    assert isinstance(conversation.execute(), FinishedStatus)

    # One look-up and one pick for the run; the agent's own step and both calls of the embedded one read it.
    assert [path for path, _ in calls].count("/api/context-resolve") == 1
    worked = [body["user"] for path, body in calls if path == "/api/llm-bridge"]
    assert len(worked) == 3
    assert all(_PICKED["artifactId"] in user and _OTHER["artifactId"] not in user for user in worked)
