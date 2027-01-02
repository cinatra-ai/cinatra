"""cinatra#4150 PR 4: the flow runtime stops in front of a declared publishing step.

A pack marks the node that publishes with ``metadata.cinatra.publishes: true``.
Before the runtime validates the graph, ``agent_loader._insert_publish_gates``
puts ONE host-owned ``InputMessageNode`` with the fixed id
``cinatra_publish_gate__<node>`` in front of each such node:

  - every control edge into the node is redirected to the gate, and one control
    edge goes from the gate to the node;
  - each data edge into the node gets a twin from the same source output into a
    same-named input of the gate, and the gate opts into value surfacing, so the
    pause carries exactly the values handed to the node, a falsy one included
    (they are not proof of what goes out: the node itself still makes the
    publishing call);
  - the gate has one string output that nothing consumes.

The flag may only ADD a stop. Anything else that carries the key refuses the
load (that version does not mount; on a reload the version mounted before keeps
serving): a value that is not a JSON boolean, ``true`` on a node that cannot be
the publishing action or that is not a top-level node of the root flow, a pack
id that takes the reserved prefix, a publishing node with no incoming control
edge or with no data edge in, an edge or a reference the pass cannot rewrite,
and an input the gate could not surface.

The pure pass needs no wayflowcore. The load and run cases (A2) run only where
the pinned runtime is installed (inside the wayflow image).

Run (inside the wayflow image): python -m pytest -q tests/test_publish_gate_insert.py
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path

import pytest

import agent_loader  # type: ignore[import-not-found]

from . import run_scenario

try:
    from wayflowcore.agentspec import AgentSpecLoader  # type: ignore[import-not-found]
    from wayflowcore.executors.executionstatus import (  # type: ignore[import-not-found]
        UserMessageRequestStatus,
    )
except Exception:  # pragma: no cover — runs only where wayflowcore is installed
    AgentSpecLoader = None  # type: ignore[assignment]
    UserMessageRequestStatus = None  # type: ignore[assignment]

PREFIX = "cinatra_publish_gate__"
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "publish_gate_parity.json"
PARITY = json.loads(FIXTURE.read_text(encoding="utf-8"))
FLOWS = {f["name"]: f for f in PARITY["flows"]}


def _flow(name: str) -> dict:
    return copy.deepcopy(FLOWS[name]["flow"])


def _ref(edge_end: dict) -> str:
    return edge_end["$component_ref"]


def _cf_into(doc: dict, node: str) -> list:
    return [e for e in doc["control_flow_connections"] if _ref(e["to_node"]) == node]


def _df_into(doc: dict, node: str) -> list:
    return [e for e in doc["data_flow_connections"] if _ref(e["destination_node"]) == node]


def _node(cid: str, kind: str, cinatra: dict | None = None, **extra) -> dict:
    node = {"component_type": kind, "id": cid, "name": cid, **extra}
    if cinatra is not None:
        node["metadata"] = {"cinatra": cinatra}
    return node


def _branching_flow() -> dict:
    """start -> check; check's branch "go" -> publish, its branch "again" -> fix;
    fix -> publish; publish -> retry; retry's branch "retry" -> publish, its
    branch "done" -> end. The publishing node has three control edges in: a
    branch edge, a plain edge and a loop back. Two data edges feed its one
    input `body`."""
    nodes = [
        _node("start", "StartNode", inputs=[{"title": "body", "type": "string"}]),
        _node("check", "BranchingNode"),
        _node("fix", "ApiNode", {"riskClass": "read_only"}),
        _node("publish", "ApiNode", {"riskClass": "write", "publishes": True},
              inputs=[{"title": "body", "type": "string", "description": "the text"}]),
        _node("retry", "BranchingNode"),
        _node("end", "EndNode", outputs=[]),
    ]
    cf = [
        ("start", "check", None, "s_c"),
        ("check", "publish", "go", "c_p"),
        ("check", "fix", "again", "c_f"),
        ("fix", "publish", None, "f_p"),
        ("publish", "retry", None, "p_r"),
        ("retry", "publish", "retry", "r_p"),
        ("retry", "end", "done", "r_e"),
    ]
    return {
        "component_type": "Flow",
        "id": "branching",
        "name": "branching",
        "start_node": {"$component_ref": "start"},
        "nodes": [{"$component_ref": n["id"]} for n in nodes],
        "control_flow_connections": [
            {"component_type": "ControlFlowEdge", "name": name,
             "from_node": {"$component_ref": a}, "to_node": {"$component_ref": b},
             **({"from_branch": br} if br else {})}
            for a, b, br, name in cf
        ],
        "data_flow_connections": [
            {"component_type": "DataFlowEdge", "name": "s_body_p",
             "source_node": {"$component_ref": "start"}, "source_output": "body",
             "destination_node": {"$component_ref": "publish"}, "destination_input": "body"},
            {"component_type": "DataFlowEdge", "name": "f_body_p",
             "source_node": {"$component_ref": "fix"}, "source_output": "fixed",
             "destination_node": {"$component_ref": "publish"}, "destination_input": "body"},
        ],
        "$referenced_components": {n["id"]: n for n in nodes},
    }


# --- A1: one gate in front of each publishing node ---------------------------------------------------------------


def test_the_loader_prefix_is_the_fixture_prefix():
    assert agent_loader.PUBLISH_GATE_ID_PREFIX == PARITY["gatePrefix"] == PREFIX


@pytest.mark.parametrize("name", sorted(FLOWS))
def test_inserted_gate_ids_equal_the_fixture_publishing_steps(name):
    """A3, the loader half: the gates inserted are gatePrefix + each step the
    host compiler lists (the host half reads the same fixture)."""
    doc = _flow(name)
    report = agent_loader._insert_publish_gates(doc, name)
    expected = [PARITY["gatePrefix"] + s for s in FLOWS[name]["publishingSteps"]]
    assert [r["gate"] for r in report] == expected
    assert [r["node"] for r in report] == FLOWS[name]["publishingSteps"]
    refs = doc["$referenced_components"]
    assert sorted(k for k in refs if k.startswith(PREFIX)) == sorted(expected)


def test_the_gate_is_a_value_surfacing_input_message_node_in_front_of_the_node():
    doc = _flow("one-publishing-step")
    agent_loader._insert_publish_gates(doc, "one")
    gid = PREFIX + "publish"
    gate = doc["$referenced_components"][gid]
    assert gate["component_type"] == "InputMessageNode"
    assert gate["id"] == gid and gate["name"] == gid
    assert gate["metadata"]["cinatra"]["surfaceGateInputs"] is True
    assert len(gate["outputs"]) == 1 and gate["outputs"][0]["type"] == "string"
    order = [_ref(n) for n in doc["nodes"]]
    assert order.index(gid) == order.index("publish") - 1
    # Nothing consumes the gate's output.
    assert not [e for e in doc["data_flow_connections"] if _ref(e["source_node"]) == gid]


def test_every_control_edge_into_the_node_passes_through_the_gate():
    doc = _branching_flow()
    before = {e["name"]: e for e in copy.deepcopy(doc["control_flow_connections"])}
    report = agent_loader._insert_publish_gates(doc, "branching")
    gid = PREFIX + "publish"
    assert report[0]["controlEdges"] == 3
    into_publish = _cf_into(doc, "publish")
    assert len(into_publish) == 1 and _ref(into_publish[0]["from_node"]) == gid
    assert not into_publish[0].get("from_branch")
    into_gate = {e["name"]: e for e in _cf_into(doc, gid)}
    assert sorted(into_gate) == ["c_p", "f_p", "r_p"]
    for name, edge in into_gate.items():
        # Same edge, same source and branch; only the destination moved.
        assert _ref(edge["from_node"]) == _ref(before[name]["from_node"])
        assert edge.get("from_branch") == before[name].get("from_branch")
    # Edges that did not end at the publishing node are untouched.
    for name in ("s_c", "c_f", "p_r", "r_e"):
        assert next(e for e in doc["control_flow_connections"] if e["name"] == name) == before[name]


def test_the_gate_surfaces_exactly_the_values_handed_to_the_node():
    doc = _flow("publishing-step-behind-a-branch")
    original_into_publish = copy.deepcopy(_df_into(doc, "publish"))
    report = agent_loader._insert_publish_gates(doc, "branch")
    gid = PREFIX + "publish"
    # The publishing node keeps its own data edges unchanged.
    assert _df_into(doc, "publish") == original_into_publish
    twins = _df_into(doc, gid)
    key = lambda e: (_ref(e["source_node"]), e["source_output"], e["destination_input"])  # noqa: E731
    assert sorted(map(key, twins)) == sorted(map(key, original_into_publish))
    titles = [e["destination_input"] for e in original_into_publish]
    gate = doc["$referenced_components"][gid]
    assert [i["title"] for i in gate["inputs"]] == titles
    assert report[0]["inputs"] == titles
    assert len(titles) == 7


def test_two_data_edges_into_one_input_give_one_gate_input_and_two_twins():
    doc = _branching_flow()
    agent_loader._insert_publish_gates(doc, "branching")
    gid = PREFIX + "publish"
    gate = doc["$referenced_components"][gid]
    # The declared descriptor of the node's input is copied.
    assert gate["inputs"] == [{"title": "body", "type": "string", "description": "the text"}]
    assert sorted(_ref(e["source_node"]) for e in _df_into(doc, gid)) == ["fix", "start"]


def test_a_publishing_node_first_after_start_and_a_second_one_each_get_a_gate():
    doc = _flow("two-publishing-steps")
    agent_loader._insert_publish_gates(doc, "two")
    first, second = PREFIX + "announce", PREFIX + "post"
    assert [_ref(e["from_node"]) for e in _cf_into(doc, first)] == ["start"]
    assert [_ref(e["from_node"]) for e in _cf_into(doc, "announce")] == [first]
    assert [_ref(e["from_node"]) for e in _cf_into(doc, second)] == ["between"]
    assert [_ref(e["from_node"]) for e in _cf_into(doc, "post")] == [second]


def test_three_adjacent_publishing_nodes_each_get_their_own_gate():
    doc = _flow("two-publishing-steps")
    doc["$referenced_components"]["between"]["metadata"]["cinatra"]["publishes"] = True
    report = agent_loader._insert_publish_gates(doc, "adjacent")
    assert [r["node"] for r in report] == ["announce", "between", "post"]
    for node, before in (("announce", "start"), ("between", "announce"), ("post", "between")):
        assert [_ref(e["from_node"]) for e in _cf_into(doc, PREFIX + node)] == [before]
        assert [_ref(e["from_node"]) for e in _cf_into(doc, node)] == [PREFIX + node]
    order = [_ref(n) for n in doc["nodes"]]
    assert order == ["start", PREFIX + "announce", "announce", PREFIX + "between", "between",
                     PREFIX + "post", "post", "end"]


def test_a_refusal_of_a_later_declared_node_leaves_the_document_unchanged():
    doc = _flow("two-publishing-steps")
    doc["data_flow_connections"] = [
        e for e in doc["data_flow_connections"] if _ref(e["destination_node"]) != "post"
    ]
    before = copy.deepcopy(doc)
    with pytest.raises(agent_loader.PublishGateError, match="'post'"):
        agent_loader._insert_publish_gates(doc, "two")
    assert doc == before


@pytest.mark.parametrize("kind", ["AgentNode", "FlowNode", "ParallelFlowNode"])
def test_every_other_kind_the_compiler_lists_gets_a_gate(kind):
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["component_type"] = kind
    report = agent_loader._insert_publish_gates(doc, "one")
    assert [r["gate"] for r in report] == [PREFIX + "publish"]


def test_an_input_the_node_does_not_declare_gets_a_plain_string_input_on_the_gate():
    doc = _branching_flow()
    doc["data_flow_connections"].append(
        {"component_type": "DataFlowEdge", "name": "s_extra_p",
         "source_node": {"$component_ref": "start"}, "source_output": "body",
         "destination_node": {"$component_ref": "publish"}, "destination_input": "extra"}
    )
    agent_loader._insert_publish_gates(doc, "branching")
    gate = doc["$referenced_components"][PREFIX + "publish"]
    assert gate["inputs"][1] == {"title": "extra", "type": "string"}


@pytest.mark.parametrize("inputs", ["absent", "not a list", "no usable entry"])
def test_a_node_with_no_usable_input_descriptor_gives_the_gate_plain_string_inputs(inputs):
    doc = _branching_flow()
    node = doc["$referenced_components"]["publish"]
    if inputs == "absent":
        node.pop("inputs")
    elif inputs == "not a list":
        node["inputs"] = {"body": {"type": "string", "description": "the text"}}
    else:
        node["inputs"] = ["body", {"type": "string"}, {"title": 5}]
    agent_loader._insert_publish_gates(doc, "branching")
    assert doc["$referenced_components"][PREFIX + "publish"]["inputs"] == [{"title": "body", "type": "string"}]


def test_two_identical_data_edges_give_one_twin():
    doc = _branching_flow()
    twin_of_start = dict(doc["data_flow_connections"][0], name="s_body_p_again")
    doc["data_flow_connections"].append(twin_of_start)
    agent_loader._insert_publish_gates(doc, "branching")
    assert sorted(_ref(e["source_node"]) for e in _df_into(doc, PREFIX + "publish")) == ["fix", "start"]


def test_a_self_loop_on_the_node_passes_through_the_gate():
    doc = _branching_flow()
    doc["control_flow_connections"].append(
        {"component_type": "ControlFlowEdge", "name": "p_p",
         "from_node": {"$component_ref": "publish"}, "to_node": {"$component_ref": "publish"}}
    )
    report = agent_loader._insert_publish_gates(doc, "branching")
    gid = PREFIX + "publish"
    assert report[0]["controlEdges"] == 4
    assert [_ref(e["from_node"]) for e in _cf_into(doc, "publish")] == [gid]
    loop = next(e for e in doc["control_flow_connections"] if e["name"] == "p_p")
    assert _ref(loop["from_node"]) == "publish" and _ref(loop["to_node"]) == gid


def test_a_second_run_on_the_same_document_refuses():
    """The pass is not idempotent, by design: its own gate is indistinguishable
    from a pack node that takes the reserved prefix."""
    doc = _flow("one-publishing-step")
    agent_loader._insert_publish_gates(doc, "one")
    with pytest.raises(agent_loader.PublishGateError, match="RESERVED_NODE_ID"):
        agent_loader._insert_publish_gates(doc, "one")


def test_a_document_that_is_not_an_object_is_returned_untouched():
    for doc in ([], "flow", None, 3):
        assert agent_loader._insert_publish_gates(doc, "odd") == []


def test_a_flow_with_no_declaration_is_untouched():
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    before = copy.deepcopy(doc)
    assert agent_loader._insert_publish_gates(doc, "one") == []
    assert doc == before


def test_an_explicit_false_adds_no_gate():
    doc = _flow("one-publishing-step")
    report = agent_loader._insert_publish_gates(doc, "one")
    assert [r["node"] for r in report] == ["publish"]
    assert PREFIX + "record_link" not in doc["$referenced_components"]


# --- the refusals: each ends the load, so that version does not mount ---------------------------------------------


def _refused(doc: dict) -> str:
    with pytest.raises(agent_loader.PublishGateError) as exc:
        agent_loader._insert_publish_gates(doc, "refusal")
    return str(exc.value)


@pytest.mark.parametrize("value", ["true", 1, 0, None, {}, [True], "false"])
def test_a_malformed_flag_refuses(value):
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"]["publishes"] = value
    assert "PUBLISHES_MALFORMED" in _refused(doc)


@pytest.mark.parametrize("where", ["the flow root", "a node of a nested subflow"])
def test_a_malformed_flag_on_the_root_or_in_a_subflow_refuses(where):
    doc = _flow("one-publishing-step")
    if where == "the flow root":
        doc["metadata"]["cinatra"]["publishes"] = "true"
    else:
        inner = _flow("two-publishing-steps")
        for n in inner["$referenced_components"].values():
            n.get("metadata", {}).get("cinatra", {}).pop("publishes", None)
        inner["id"] = inner["name"] = "inner_flow"
        inner["$referenced_components"]["between"]["metadata"]["cinatra"]["publishes"] = 1
        doc["$referenced_components"]["inner_flow"] = inner
    assert "PUBLISHES_MALFORMED" in _refused(doc)


def test_a_malformed_flag_on_a_node_that_does_not_publish_refuses_too():
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["record_link"]["metadata"]["cinatra"]["publishes"] = "no"
    assert "PUBLISHES_MALFORMED" in _refused(doc)


@pytest.mark.parametrize(
    "kind",
    ["StartNode", "EndNode", "InputMessageNode", "OutputMessageNode", "BranchingNode", "SomethingNew", None, 5,
     ["ApiNode"]],
)
def test_true_on_a_node_that_cannot_be_the_publishing_action_refuses(kind):
    doc = _flow("one-publishing-step")
    node = doc["$referenced_components"]["publish"]
    if kind is None:
        node.pop("component_type")
    else:
        node["component_type"] = kind
    assert "PUBLISHES_MISPLACED" in _refused(doc)


def test_true_on_the_flow_root_refuses():
    doc = _flow("one-publishing-step")
    doc["metadata"]["cinatra"]["publishes"] = True
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    assert "PUBLISHES_MISPLACED" in _refused(doc)


def test_true_inside_a_nested_subflow_refuses():
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    inner = _flow("two-publishing-steps")
    inner["id"] = inner["name"] = "inner_flow"
    doc["$referenced_components"]["inner_flow"] = inner
    assert "PUBLISHES_MISPLACED" in _refused(doc)


def test_true_on_a_root_component_that_is_not_a_listed_node_refuses():
    doc = _flow("one-publishing-step")
    doc["nodes"] = [n for n in doc["nodes"] if _ref(n) != "publish"]
    assert "PUBLISHES_MISPLACED" in _refused(doc)


@pytest.mark.parametrize("where", ["top-level key", "nested id", "listed node ref", "start node", "edge end"])
def test_a_pack_id_with_the_reserved_prefix_refuses(where):
    doc = _flow("one-publishing-step")
    if where == "top-level key":
        doc["$referenced_components"][PREFIX + "x"] = _node(PREFIX + "x", "ApiNode")
    elif where == "nested id":
        inner = _flow("two-publishing-steps")
        for n in inner["$referenced_components"].values():
            n.get("metadata", {}).get("cinatra", {}).pop("publishes", None)
        inner["$referenced_components"]["between"]["id"] = PREFIX + "between"
        doc["$referenced_components"]["inner_flow"] = inner
    elif where == "listed node ref":
        doc["nodes"].append({"$component_ref": PREFIX + "y"})
    elif where == "start node":
        doc["start_node"] = {"$component_ref": PREFIX + "z"}
    else:
        doc["control_flow_connections"][0]["to_node"] = {"$component_ref": PREFIX + "z"}
    assert "RESERVED_NODE_ID" in _refused(doc)


def test_the_reserved_prefix_refuses_even_when_nothing_is_declared():
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    doc["$referenced_components"][PREFIX + "x"] = _node(PREFIX + "x", "ApiNode")
    assert "RESERVED_NODE_ID" in _refused(doc)


def test_a_publishing_node_with_no_incoming_control_edge_refuses():
    doc = _flow("one-publishing-step")
    doc["control_flow_connections"] = [
        e for e in doc["control_flow_connections"] if _ref(e["to_node"]) != "publish"
    ]
    assert "PUBLISH_GATE_NO_ENTRY" in _refused(doc)


@pytest.mark.parametrize("shape", ["no edge list", "a null edge list"])
def test_a_flow_with_no_control_edges_at_all_refuses(shape):
    doc = _flow("one-publishing-step")
    if shape == "no edge list":
        del doc["control_flow_connections"]
    else:
        doc["control_flow_connections"] = None
    assert "PUBLISH_GATE_NO_ENTRY" in _refused(doc)


@pytest.mark.parametrize("which", ["control_flow_connections", "data_flow_connections"])
@pytest.mark.parametrize("value", [{}, "edges", 0])
def test_an_edge_list_that_is_not_a_list_refuses(which, value):
    doc = _flow("one-publishing-step")
    doc[which] = value
    assert f"PUBLISH_GATE_UNSUPPORTED: the flow's {which} is not a list" in _refused(doc)


@pytest.mark.parametrize("shape", ["no edge into the node", "no edge list", "an empty edge list", "a null edge list"])
def test_a_publishing_node_with_no_data_edge_in_refuses(shape):
    """The stop would surface nothing, and a flow with no data edge list may be
    wired by name, which the pass cannot read."""
    doc = _flow("one-publishing-step")
    if shape == "no edge into the node":
        doc["data_flow_connections"] = [
            e for e in doc["data_flow_connections"] if _ref(e["destination_node"]) != "publish"
        ]
    elif shape == "no edge list":
        del doc["data_flow_connections"]
    elif shape == "a null edge list":
        doc["data_flow_connections"] = None
    else:
        doc["data_flow_connections"] = []
    assert "no data edge feeds it" in _refused(doc)


def test_the_start_node_set_to_the_publishing_node_refuses():
    doc = _flow("one-publishing-step")
    doc["start_node"] = {"$component_ref": "publish"}
    assert "referenced outside the root flow" in _refused(doc)


def test_a_nested_definition_that_reuses_the_publishing_node_id_refuses():
    doc = _flow("one-publishing-step")
    inner = _flow("two-publishing-steps")
    for n in inner["$referenced_components"].values():
        n.get("metadata", {}).get("cinatra", {}).pop("publishes", None)
    inner["$referenced_components"]["publish"] = _node("publish", "ApiNode")
    doc["$referenced_components"]["inner_flow"] = inner
    assert "a nested definition reuses the id of node 'publish'" in _refused(doc)


def test_true_on_an_inline_node_in_the_root_node_list_refuses():
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    doc["nodes"].append(_node("inline", "ApiNode", {"publishes": True}))
    assert "PUBLISHES_MISPLACED" in _refused(doc)


def test_a_node_list_that_is_not_a_list_refuses_a_declaration():
    doc = _flow("one-publishing-step")
    doc["nodes"] = {"nodes": doc["nodes"]}
    assert "PUBLISHES_MISPLACED" in _refused(doc)


@pytest.mark.parametrize("which", ["control_flow_connections", "data_flow_connections"])
def test_an_edge_the_pass_cannot_read_refuses(which):
    doc = _flow("one-publishing-step")
    doc[which].append({"$component_ref": "some_edge"})
    assert "PUBLISH_GATE_UNSUPPORTED" in _refused(doc)


@pytest.mark.parametrize("field,value", [("source_output", 5), ("destination_input", None)])
def test_a_data_edge_with_a_name_that_is_not_a_string_refuses(field, value):
    doc = _flow("one-publishing-step")
    _df_into(doc, "publish")[0][field] = value
    assert "PUBLISH_GATE_UNSUPPORTED: data edge #" in _refused(doc)


def test_an_edge_end_that_is_not_a_reference_refuses():
    doc = _flow("one-publishing-step")
    doc["control_flow_connections"][0]["to_node"] = {"component_type": "ApiNode", "id": "inline"}
    assert "PUBLISH_GATE_UNSUPPORTED" in _refused(doc)


def test_a_publishing_node_referenced_outside_the_root_flow_refuses():
    """A subflow that lists the publishing node would run it without the gate."""
    doc = _flow("one-publishing-step")
    inner = _flow("two-publishing-steps")
    for n in inner["$referenced_components"].values():
        n.get("metadata", {}).get("cinatra", {}).pop("publishes", None)
    inner["nodes"].append({"$component_ref": "publish"})
    doc["$referenced_components"]["inner_flow"] = inner
    assert "PUBLISH_GATE_UNSUPPORTED" in _refused(doc)


@pytest.mark.parametrize("title", ["post-text", "1st", "", "a b"])
def test_an_input_the_gate_could_not_surface_refuses(title):
    doc = _flow("one-publishing-step")
    _df_into(doc, "publish")[0]["destination_input"] = title
    assert "PUBLISH_GATE_UNSUPPORTED" in _refused(doc)


def test_a_refusal_names_the_node_but_no_value():
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"]["publishes"] = "secret-looking-value"
    text = _refused(doc)
    assert "'publish'" in text and "secret-looking-value" not in text


def test_a_node_id_is_quoted_on_one_line_and_cut_at_120_characters():
    q = agent_loader._quote_node_id
    assert q("x" * 120) == repr("x" * 120)
    assert q("x" * 121) == repr("x" * 120 + "...")
    for raw in ("a\nb", "a\u2028b", "a\u2029b", "a\rb"):
        assert all(c not in q(raw) for c in ("\n", "\u2028", "\u2029", "\r"))
    assert q("a\nb") == "'a\\nb'"


def test_a_node_id_that_is_not_a_string_is_never_printed():
    q = agent_loader._quote_node_id
    for value in ({"token": "secret-looking-value"}, ["secret-looking-value"], 12345):
        assert "secret-looking-value" not in q(value) and "12345" not in q(value)
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    inline = _node("inline", "ApiNode", {"publishes": "x"})
    inline["id"] = {"token": "secret-looking-value"}
    doc["nodes"].append(inline)
    text = _refused(doc)
    assert "PUBLISHES_MALFORMED" in text and "secret-looking-value" not in text


# --- the mount pipeline: the pass runs before the gate reconcile ---------------------------------------------------


class _Stop(Exception):
    pass


class _CapturingLoader:
    def __init__(self) -> None:
        self.text: str | None = None

    def load_json(self, text: str):
        self.text = text
        raise _Stop()


def _mount(tmp_path: Path, doc: dict) -> _CapturingLoader:
    raw = json.dumps(doc).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    loader = _CapturingLoader()
    with pytest.raises(_Stop):
        agent_loader._mount_one_sync(
            loader, "vendor", "slug", oas, hashlib.sha256(raw).hexdigest(), "http://wayflow.invalid"
        )
    return loader


def test_the_mount_inserts_the_gate_and_the_reconcile_makes_it_surface_values(tmp_path):
    loader = _mount(tmp_path, _flow("one-publishing-step"))
    loaded = json.loads(loader.text)
    gate = loaded["$referenced_components"][PREFIX + "publish"]
    # The reconcile ran AFTER the insertion: the gate is the pin-accepted form,
    # and its template renders every surfaced value, a falsy one included.
    assert gate["component_type"] == "PluginInputMessageNode"
    assert "inputs" not in gate
    assert gate["message_template"] == _exact_template(_publish_titles())


def _publish_titles() -> list:
    titles = [e["destination_input"] for e in _df_into(_flow("one-publishing-step"), "publish")]
    assert len(titles) == len(set(titles)) == 6
    return titles


def _exact_template(titles: list) -> str:
    return "{" + ", ".join(
        '"' + t + '": {% if ' + t + " is none %}null{% else %}{{ " + t + " | tojson }}{% endif %}" for t in titles
    ) + "}"


def test_the_publish_gate_surfaces_falsy_values_and_a_pack_gate_keeps_its_template():
    """The reconcile gives the exact-value template only to a gate whose id
    takes the reserved prefix; the same gate under a pack id keeps the
    template of every pack gate (a falsy value reads null there)."""
    doc = _flow("one-publishing-step")
    agent_loader._insert_publish_gates(doc, "one")
    gid = PREFIX + "publish"
    pack_gate = copy.deepcopy(doc["$referenced_components"][gid])
    pack_gate["id"] = pack_gate["name"] = "pack_gate"
    agent_loader._reconcile_input_message_gates(doc, "one")
    titles = _publish_titles()
    assert doc["$referenced_components"][gid]["message_template"] == _exact_template(titles)
    other = {"pack_gate": pack_gate}
    agent_loader._reconcile_input_message_gates(other, "one")
    assert other["pack_gate"]["message_template"] == "{" + ", ".join(
        '"' + t + '": {% if ' + t + " %}{{ " + t + " | tojson }}{% else %}null{% endif %}" for t in titles
    ) + "}"


def test_the_mount_refuses_a_malformed_declaration_before_the_runtime_sees_it(tmp_path):
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"]["publishes"] = "true"
    raw = json.dumps(doc).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    loader = _CapturingLoader()
    with pytest.raises(agent_loader.PublishGateError):
        agent_loader._mount_one_sync(
            loader, "vendor", "slug", oas, hashlib.sha256(raw).hexdigest(), "http://wayflow.invalid"
        )
    assert loader.text is None


def test_the_mount_of_a_flow_with_no_declaration_hands_the_runtime_no_gate(tmp_path):
    doc = _flow("one-publishing-step")
    doc["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    loader = _mount(tmp_path, doc)
    assert PREFIX not in loader.text
    # No pass changed the document, so the runtime gets the pack's own text.
    assert loader.text == agent_loader._substitute_placeholders(json.dumps(doc))


def _renamed(doc: dict, old: str, new: str) -> dict:
    refs = doc["$referenced_components"]
    refs[new] = refs.pop(old)
    refs[new]["id"] = refs[new]["name"] = new
    for end in (
        [n for n in doc["nodes"]]
        + [e[k] for e in doc["control_flow_connections"] for k in ("from_node", "to_node")]
        + [e[k] for e in doc["data_flow_connections"] for k in ("source_node", "destination_node")]
    ):
        if end.get("$component_ref") == old:
            end["$component_ref"] = new
    return doc


def test_every_mount_log_line_quotes_and_cuts_the_node_and_gate_ids(tmp_path, capsys):
    """The whole captured output of a gated mount: the publish-gates line, the
    gate-reconcile line and the output-schema line (the publishing node here
    calls the LLM bridge) each print the ids quoted on one line and cut at 120
    characters, and no line prints a raw newline of an id or an uncut id."""
    odd = "pub\nlish" + "x" * 130
    doc = _renamed(_flow("one-publishing-step"), "publish", odd)
    doc["$referenced_components"][odd]["url"] = "https://example.invalid/api/llm-bridge"
    capsys.readouterr()
    _mount(tmp_path, doc)
    out = capsys.readouterr().out
    for marker in ("publish gates vendor/slug", "HITL gate reconcile vendor/slug",
                   "bridge output_schema derived vendor/slug"):
        line = next(x for x in out.splitlines() if marker in x)
        assert "pub\\nlish" in line and "..." in line
    assert "pub\nlish" not in out and "x" * 113 not in out


@pytest.mark.parametrize("line", ["WARNING", "NOTE"])
def test_the_output_schema_warning_and_note_lines_quote_and_cut_the_node_id(line, capsys):
    """The two other lines of the output-schema pass that name a node: the
    WARNING for an output with no usable title, and the NOTE for an object
    output that declares no members. Each prints the id repr-escaped on one
    line (a newline and U+2028 in the id included) and cut at 120 characters."""
    odd = "pub\nlish " + "x" * 130
    outputs = (
        [{"title": "ok", "type": "string"}, {"type": "string"}]
        if line == "WARNING"
        else [{"title": "draft", "type": "object"}]
    )
    doc = {
        "component_type": "Flow",
        "id": "flow",
        "name": "flow",
        "$referenced_components": {
            odd: {
                "component_type": "ApiNode",
                "id": odd,
                "name": odd,
                "url": "https://example.invalid/api/llm-bridge",
                "data": {"user": "{{ idea }}"},
                "outputs": outputs,
            }
        },
    }
    capsys.readouterr()
    agent_loader._derive_bridge_output_schemas(doc, "vendor/slug")
    out = capsys.readouterr().out
    lines = out.splitlines()
    assert len(lines) == 1 and f"] {line}: vendor/slug: bridge ApiNode " in lines[0]
    assert repr(odd[:120] + "...") in lines[0]
    assert "x" * 112 not in out


def test_a_mount_with_a_context_injection_records_the_gated_document(tmp_path, monkeypatch):
    """With a context-subflow injection, the composed document the debug view
    reads holds the gate, and its fingerprint is that of the document loaded."""

    class _Server:
        def serve_agent(self, agent, url):
            self.agent = agent

    class _Loader:
        def load_json(self, text):
            self.text = text
            return type("_Agent", (), {})()

    monkeypatch.setattr(
        agent_loader, "inject_context_subflows", lambda d, label, records=None: (copy.deepcopy(d), [{"slot": "s"}])
    )
    monkeypatch.setattr(agent_loader, "A2AServer", _Server)
    monkeypatch.setattr(agent_loader, "_discover_a2a_asgi_app", lambda server, label: object())
    raw = json.dumps(_flow("one-publishing-step")).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    loader = _Loader()
    mounted = agent_loader._mount_one_sync(
        loader, "vendor", "slug", oas, hashlib.sha256(raw).hexdigest(), "http://wayflow.invalid"
    )
    gate = mounted.composed_oas["$referenced_components"][PREFIX + "publish"]
    assert gate["component_type"] == "PluginInputMessageNode"
    composed = json.dumps(mounted.composed_oas)
    assert mounted.composed_sha256 == hashlib.sha256(composed.encode("utf-8")).hexdigest()
    assert json.loads(loader.text) == json.loads(agent_loader._substitute_placeholders(composed))


# --- A2: the loaded flow is no longer API-only, and a run stops at the gate ----------------------------------------


def _load(doc: dict):
    return AgentSpecLoader().load_json(agent_loader._substitute_placeholders(json.dumps(doc)))


def _preloaded(name: str) -> dict:
    doc = _flow(name)
    agent_loader._insert_publish_gates(doc, name)
    agent_loader._reconcile_input_message_gates(doc, name)
    return doc


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize("name", sorted(FLOWS))
def test_the_loaded_flow_is_no_longer_api_only(name):
    assert agent_loader._is_apinode_only_flow(_load(_flow(name))) is True  # today: API-only
    flow = _load(_preloaded(name))
    assert agent_loader._is_apinode_only_flow(flow) is False
    gate_steps = {
        name: type(step).__name__ for name, step in flow.steps.items() if name.startswith(PREFIX)
    }
    assert gate_steps == {PREFIX + s: "InputMessageStep" for s in FLOWS[name]["publishingSteps"]}


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
def test_a_gated_flow_mounts_through_serve_agent_without_the_api_only_bypass(tmp_path, monkeypatch, capsys):
    """The real mount: the real loader and A2AServer.serve_agent, with the
    production API-only bypass installed (and undone after the test). The gated
    flow is served without the bypass; the same flow with no declaration needs it."""
    from wayflowcore.agentserver.server import A2AServer as server_cls  # type: ignore[import-not-found]

    monkeypatch.setattr(
        server_cls, "serve_agent", getattr(server_cls.serve_agent, "__wrapped__", server_cls.serve_agent)
    )
    agent_loader._patch_serve_agent_flow_validation()

    def mount(doc: dict, slug: str):
        raw = json.dumps(doc).encode("utf-8")
        oas = tmp_path / f"{slug}.json"
        oas.write_bytes(raw)
        return agent_loader._mount_one_sync(
            AgentSpecLoader(), "vendor", slug, oas, hashlib.sha256(raw).hexdigest(), "http://wayflow.invalid"
        )

    capsys.readouterr()
    gated = mount(_flow("one-publishing-step"), "gated")
    out = capsys.readouterr().out
    assert "publish gates vendor/gated" in out and "validation bypassed" not in out
    assert agent_loader._is_apinode_only_flow(gated.server.agent) is False
    plain = _flow("one-publishing-step")
    plain["$referenced_components"]["publish"]["metadata"]["cinatra"].pop("publishes")
    mount(plain, "plain")
    assert "validation bypassed" in capsys.readouterr().out


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
def test_a_run_stops_at_the_gate_before_the_publishing_call_and_names_the_gate():
    """`announce` is the first step after start. Its URL cannot be reached, so a
    call would raise; the run must yield at the gate first, and the step the
    runtime signs in its gate claim is the gate the host derives."""
    flow = _load(_preloaded("two-publishing-steps"))
    conversation = flow.start_conversation(inputs={"message": "hello", "cinatra_run_id": "run-1"})
    status = conversation.execute()
    assert isinstance(status, UserMessageRequestStatus)
    assert agent_loader._find_yielding_step_id(status, conversation) == PREFIX + "announce"
    surfaced = json.loads(conversation.get_messages()[-1].content)
    assert surfaced == {"message": "hello"}


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize(
    ("answered", "expected_calls", "waiting_at"),
    [
        (0, [], "announce"),
        (1, ["/announce", "/between"], "post"),
        (2, ["/announce", "/between", "/post"], None),
    ],
)
def test_each_publishing_call_is_made_only_after_the_answer_at_its_own_gate(
    monkeypatch, answered, expected_calls, waiting_at
):
    """One run with two publishing steps. The host resumes a gate when its card is allowed and sends
    nothing when it is declined, so the run makes neither that call nor a later one."""
    import httpx  # wayflowcore brings it

    calls: list[str] = []

    def answer(request):
        calls.append(request.url.path)
        return httpx.Response(200, json={"announced": "done", "note": "a note", "postedUrl": "/p"})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *args, **kwargs: real_client(*args, **{**kwargs, "transport": httpx.MockTransport(answer)}),
    )
    conversation = _load(_preloaded("two-publishing-steps")).start_conversation(
        inputs={"message": "hello", "cinatra_run_id": "run-1"}
    )
    status = conversation.execute()
    for _ in range(answered):
        conversation.append_user_message("[Publish approved]")
        status = conversation.execute()
    assert calls == expected_calls
    if waiting_at is None:
        assert not isinstance(status, UserMessageRequestStatus)
    else:
        assert isinstance(status, UserMessageRequestStatus)
        assert agent_loader._find_yielding_step_id(status, conversation) == PREFIX + waiting_at


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
def test_a_run_surfaces_an_empty_value_at_the_gate_as_it_is():
    """An empty string handed to the publishing node reads as an empty
    string at the pause, not as null."""
    flow = _load(_preloaded("two-publishing-steps"))
    conversation = flow.start_conversation(inputs={"message": "", "cinatra_run_id": "run-1"})
    status = conversation.execute()
    assert isinstance(status, UserMessageRequestStatus)
    assert agent_loader._find_yielding_step_id(status, conversation) == PREFIX + "announce"
    assert json.loads(conversation.get_messages()[-1].content) == {"message": ""}


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
def test_the_publish_gate_renders_falsy_values_exactly_with_the_pinned_renderer():
    """The gate's template, rendered by the runtime's own render, gives back
    false, 0, "", [], {} and null exactly; its inputs stay optional."""
    from wayflowcore._utils._templating_helpers import render_template  # type: ignore[import-not-found]

    doc = _preloaded("one-publishing-step")
    gid = PREFIX + "publish"
    tpl = doc["$referenced_components"][gid]["message_template"]
    titles = _publish_titles()
    for values in ([False, 0, "", [], {}, None], [True, 7, "text", ["a"], {"k": "v"}, 0.5]):
        inputs = dict(zip(titles, values))
        rendered = json.loads(render_template(tpl, inputs))
        # json.dumps tells false from 0, which a dict comparison does not.
        assert json.dumps(rendered, sort_keys=True) == json.dumps(inputs, sort_keys=True)
    gate = _load(doc).steps[gid]
    assert sorted(d.name for d in gate.input_descriptors) == sorted(titles)
    assert all(d.has_default for d in gate.input_descriptors)


# --- the whole run of each pack that carries one (cinatra#7511, stage B; run_scenario.py) ----------------------------

_RUN = {
    "answers": ["yes"],
    "steps": {"compose": {"answer": {}}, "file": {"tool": "made_up_file", "answer": {}}},
    "outsideCalls": [{"step": "send", "tool": "made_up_send", "input": {"to": "room", "body": {"title": "New"}}}],
}
_SENT = {"to": "room", "body": '{"title": "New"}'}
_WRITTEN = {"send": {"to": "room", "body": "{{ body }}"}}
_PUT_TOGETHER = {"send": {"to": "room", "body": '{"title": {{ title | tojson }}}'}}
_STOP = json.dumps(_SENT)


def _call(step: str = "send", tool: str = "made_up_send", sent: dict = _SENT) -> tuple:
    return ("call", step, tool, sent)


def _record(before=(), stop=_STOP, after=(_call(),), end="completed") -> list:
    inside = [("call", "compose", None, None), ("call", "file", "made_up_file", {})]
    return [*inside, *before, ("stop", stop), *after, ("end", end)]


def _body(text: str) -> tuple:
    return (_call(sent={"to": "room", "body": text}),)


_WITH_STATUS = '{"title": "New", "status": "draft"}'


def _expecting(*bodies) -> dict:
    """The run, expecting one call of "send" for each body."""
    first = _RUN["outsideCalls"][0]
    return {**_RUN, "answers": ["yes"] * len(bodies),
            "outsideCalls": [{**first, "input": {"to": "room", "body": body}} for body in bodies]}


def _writes(body: str) -> dict:
    return {"send": {"to": "room", "body": body}}


def _case(written: str, shown: dict, sent: str, expected=None) -> tuple:
    return (_expecting(sent if expected is None else expected),
            _record(stop=json.dumps(shown), after=_body(sent)), _writes(written))


_STATUS_RUN = _expecting(json.loads(_WITH_STATUS))
_UMLAUT = {"note": "\u00dcbersicht", "page": "\u00c4rger"}
_TWICE = [*_record(stop=json.dumps({"body": "one"}), after=_body("one"))[:-1],
          ("stop", json.dumps({"body": "two"})), *_body("two"), ("end", "completed")]


@pytest.mark.parametrize(
    ("scenario", "record", "written", "problem"),
    [
        pytest.param(_RUN, _record(), _WRITTEN, None, id="as the scenario says"),
        pytest.param(_RUN, _record(stop='{"title": "New"}'), _PUT_TOGETHER, None, id="a text the step puts together"),
        pytest.param(_STATUS_RUN, _record(stop=json.dumps({"body": _WITH_STATUS}), after=_body(_WITH_STATUS)),
                     _WRITTEN, None, id="a status field the scenario expects"),
        pytest.param(*_case("{{ count }}", {"count": 7}, "7"), None, id="a whole number as text"),
        pytest.param(*_case("p-{{ x }}{# {{ y }} #}", {"x": "one"}, "p-one"), None, id="fixed text around a value"),
        pytest.param(*_case('{"note": "\u00dcbersicht", "page": {{ page | tojson }}}', {"page": "\u00c4rger"},
                            json.dumps(_UMLAUT), _UMLAUT), None, id="an umlaut in fixed JSON text"),
        pytest.param({**_RUN, "steps": {**_RUN["steps"], "slot": {"answer": {}}}},
                     _record(before=(("call", "slot", None, None),)), _WRITTEN, None, id="a context slot"),
        pytest.param(_expecting("one", "two"), _TWICE, _writes("{{ body }}"), None, id="two calls of one step"),
        pytest.param(*_case("p-{{ x }}", {"x": "two"}, "p-one"), "does not carry",
                     id="fixed text around another value"),
        pytest.param(*_case("{{ x | upper }}", {"x": "one"}, "ONE"), "a form the host does not read",
                     id="a form the host refuses"),
        pytest.param(*_case("{{ id }}", {"id": 2**53}, str(2**53)), "a form the host does not read",
                     id="a whole number too large to hold exactly"),
        pytest.param(_RUN, _record(before=(_call(),), after=()), _WRITTEN, "before a person's answer",
                     id="the write before the stop"),
        pytest.param(_RUN, _record(before=(_call(step="early"),)), _WRITTEN, "before a person's answer",
                     id="the tool from another step before the stop"),
        pytest.param(_RUN, _record(stop='{"pageTitle": "New"}'), _WRITTEN, "does not carry",
                     id="the stop does not show a value"),
        pytest.param(_RUN, _record(stop='{"title": "Other"}'), _PUT_TOGETHER, "does not carry",
                     id="a text put together around a value not shown"),
        pytest.param(_RUN, _record(after=_body('{"title": "Other"}')), _WRITTEN, "does not carry",
                     id="a value other than the one shown"),
        pytest.param(_RUN, _record(after=_body('{"title": "Other"}')), _PUT_TOGETHER, "expected send",
                     id="a value other than the expected one"),
        pytest.param(_RUN, _record(after=(_call(), _call())), _WRITTEN, "made: 2, expected: 1", id="a second call"),
        pytest.param(_RUN, _record(after=()), _WRITTEN, "made: 0, expected: 1", id="no outside call"),
        pytest.param(_RUN, _record(after=_body(_WITH_STATUS)), _WRITTEN, "status field body.status",
                     id="a status field"),
        pytest.param(_RUN, _record(before=(_call("other", "made_up_other", {}),)), _WRITTEN, "does not expect",
                     id="a step the scenario does not answer"),
        pytest.param(_RUN, _record(before=(_call("file", "made_up_other", {}),)), _WRITTEN, "does not expect",
                     id="another tool at a known step"),
        pytest.param(_RUN, _record(after=(("stop", _STOP), _call())), _WRITTEN, "stops of the run: 2",
                     id="a stop the scenario does not answer"),
        pytest.param(_RUN, _record(end="failed"), _WRITTEN, "not completed", id="the run does not complete"),
        pytest.param({**_RUN, "outsideCalls": []}, _record(), _WRITTEN, "names no outside call",
                     id="a scenario without an outside call"),
    ],
)
def test_the_reading_of_a_recorded_run(scenario, record, written, problem):
    problems = run_scenario.judge(scenario, record, written)
    if problem is None:
        assert problems == []
    else:
        assert any(problem in found for found in problems), problems


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize(
    ("header", "path", "step", "answers"),
    [
        pytest.param("X-Cinatra-Step-Node", "/api/agents/passthrough", "send", [{"n": 1}, {"n": 2}],
                     id="two calls of one step"),
        pytest.param("X-Cinatra-Context-Node", "/api/context-resolve", "slot", [{"n": 3}], id="a context slot"),
    ],
)
def test_the_stand_in_answers_a_step_by_the_id_its_call_carries(header, path, step, answers):
    import httpx  # wayflowcore brings it

    calls = [{"step": "send", "tool": "made_up_send", "answer": {"n": n}} for n in (1, 2)]
    stand_in = run_scenario.StandIn({"steps": {"slot": {"answer": {"n": 3}}}, "outsideCalls": calls})
    request = lambda: httpx.Request("POST", "http://host.invalid" + path, headers={header: step}, json={})
    assert [stand_in.answer(request()).json() for _ in answers] == answers
    assert [recorded[1] for recorded in stand_in.record] == [step] * len(answers)


@pytest.mark.skipif(
    AgentSpecLoader is None or not os.environ.get("CINATRA_AGENTS_DIR"),
    reason="needs wayflowcore and the packs (the mount guard has both)",
)
def test_the_whole_run_of_each_carried_scenario_calls_out_only_after_the_answer(monkeypatch, tmp_path):
    packs = run_scenario.carriers(Path(os.environ["CINATRA_AGENTS_DIR"]))
    assert packs, f"no pack carries {run_scenario.SCENARIO.as_posix()}, so no whole run was read"
    problems = [
        f"{pack.parent.name}/{pack.name}: {problem}"
        for number, pack in enumerate(packs)
        for problem in run_scenario.check(pack, monkeypatch, tmp_path / str(number))
    ]
    assert not problems, "\n".join(problems)
