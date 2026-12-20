"""cinatra#6415 stage 1: the flow runtime refuses to load a flow that declares an optional step.

An agent may declare on a step of its own flow ``metadata.cinatra.optional``
(the compiler checks it: checkOptionalSteps in
packages/agents/src/validate-oas-runtime-invariants.ts). Stage 2 will
wrap such a step in the runtime library's catch node at load time. Until then
``agent_loader._refuse_optional_steps`` refuses the mount, so no agent can
declare it and silently keep today's stop-the-run behaviour:

  - a component that carries ``metadata.cinatra.optional``, at any depth the
    nesting keys reach: OPTIONAL_NOT_YET_SUPPORTED;
  - a catch node the flow wrote itself (PluginCatchExceptionNode,
    CatchExceptionNode), or an id or a ``$referenced_components`` key with the
    reserved prefix ``cinatra_optional_`` (only the loader's wrapping may write
    them; the compiler's OAS-RUNTIME-018): OPTIONAL_RESERVED.

A step's payload is not read, and the text names node ids only.

The publish stop is not bypassed by the declaration: the run goes on with the
step's one normal next step, so when that step publishes, the gate the loader
puts in front of it is on the optional step's only outgoing control edge.

The pure pass needs no wayflowcore.

Run (inside the wayflow image): python -m pytest -q tests/test_optional_step_refusal.py
"""
from __future__ import annotations

import copy
import hashlib
import json

import pytest

import agent_loader  # type: ignore[import-not-found]

DECL = {"tolerates": ["could_not_run"], "defaults": {"cues": ""}}


def _edge(a: str, b: str) -> dict:
    return {"component_type": "ControlFlowEdge", "name": f"{a}_to_{b}", "from_node": {"$component_ref": a}, "to_node": {"$component_ref": b}}


def _api(node_id: str, cinatra: dict | None = None) -> dict:
    node = {
        "component_type": "ApiNode",
        "id": node_id,
        "name": node_id,
        "url": "{{CINATRA_BASE_URL}}/api/llm-bridge",
        "http_method": "POST",
        "data": {},
        "inputs": [{"title": "cues", "type": "string"}],
        "outputs": [{"title": "cues", "type": "string"}],
    }
    if cinatra is not None:
        node["metadata"] = {"cinatra": cinatra}
    return node


def _flow(read_cinatra: dict | None = None, publish_next: bool = False) -> dict:
    """start -> read_site -> post -> end; read_site's `cues` feeds post."""
    post = _api("post", {"riskClass": "write", "publishes": True} if publish_next else {"riskClass": "read_only"})
    return {
        "agentspec_version": "26.1.2",
        "component_type": "Flow",
        "id": "optional-flow",
        "name": "optional-flow",
        "inputs": [],
        "outputs": [],
        "start_node": {"$component_ref": "start"},
        "nodes": [{"$component_ref": n} for n in ("start", "read_site", "post", "end")],
        "control_flow_connections": [_edge("start", "read_site"), _edge("read_site", "post"), _edge("post", "end")],
        "data_flow_connections": [
            {
                "component_type": "DataFlowEdge",
                "name": "read_site_cues_to_post_cues",
                "source_node": {"$component_ref": "read_site"},
                "source_output": "cues",
                "destination_node": {"$component_ref": "post"},
                "destination_input": "cues",
            }
        ],
        "$referenced_components": {
            "start": {"component_type": "StartNode", "id": "start", "name": "start", "inputs": [], "outputs": []},
            "read_site": _api("read_site", read_cinatra if read_cinatra is not None else {"riskClass": "read_only"}),
            "post": post,
            "end": {"component_type": "EndNode", "id": "end", "name": "end", "outputs": []},
        },
    }


def _refusal(doc: dict) -> str:
    with pytest.raises(agent_loader.OptionalStepError) as exc:
        agent_loader._refuse_optional_steps(doc, "vendor/slug")
    return str(exc.value)


def test_a_declaration_on_a_root_step_refuses_the_load():
    text = _refusal(_flow({"riskClass": "read_only", "optional": DECL}))
    assert "OPTIONAL_NOT_YET_SUPPORTED" in text and "'read_site'" in text


def test_a_declaration_in_a_nested_child_flow_refuses_the_load():
    doc = _flow()
    child = copy.deepcopy(_flow({"riskClass": "read_only", "optional": DECL}))
    child["id"] = child["name"] = "child_flow"
    doc["$referenced_components"]["child_flow"] = child
    doc["$referenced_components"]["read_site"] = {
        "component_type": "FlowNode", "id": "read_site", "name": "read_site", "subflow": {"$component_ref": "child_flow"},
    }
    assert "OPTIONAL_NOT_YET_SUPPORTED" in _refusal(doc)


def test_a_malformed_declaration_refuses_too():
    assert "OPTIONAL_NOT_YET_SUPPORTED" in _refusal(_flow({"riskClass": "read_only", "optional": "yes"}))


@pytest.mark.parametrize("kind", ["PluginCatchExceptionNode", "CatchExceptionNode"])
def test_a_catch_node_the_flow_wrote_refuses(kind):
    doc = _flow()
    doc["$referenced_components"]["guard"] = {"component_type": kind, "id": "guard", "name": "guard"}
    text = _refusal(doc)
    assert "OPTIONAL_RESERVED" in text and "'guard'" in text


@pytest.mark.parametrize("where", ["key", "id"])
def test_the_reserved_prefix_refuses(where):
    doc = _flow()
    node = _api("plain")
    if where == "key":
        doc["$referenced_components"]["cinatra_optional__x"] = node
    else:
        node["id"] = "cinatra_optional__x"
        doc["$referenced_components"]["plain"] = node
    assert "OPTIONAL_RESERVED" in _refusal(doc)


def test_the_key_inside_a_step_payload_is_not_a_declaration():
    doc = _flow()
    doc["$referenced_components"]["read_site"]["data"] = {"metadata": {"cinatra": {"optional": DECL}}, "id": "cinatra_optional__in_payload"}
    agent_loader._refuse_optional_steps(doc, "vendor/slug")  # no refusal


def test_a_flow_without_a_declaration_is_untouched():
    doc = _flow()
    before = copy.deepcopy(doc)
    agent_loader._refuse_optional_steps(doc, "vendor/slug")
    assert doc == before


def test_the_text_names_node_ids_only():
    doc = _flow({"riskClass": "read_only", "optional": {"tolerates": ["could_not_run"], "defaults": {"cues": "secret-looking-value"}}})
    assert "secret-looking-value" not in _refusal(doc)


class _CapturingLoader:
    def __init__(self) -> None:
        self.text: str | None = None

    def load_json(self, text: str):  # pragma: no cover — the refusal comes first
        self.text = text
        raise AssertionError("the runtime must not see the flow")


def test_the_mount_fails_before_the_runtime_sees_the_flow(tmp_path):
    raw = json.dumps(_flow({"riskClass": "read_only", "optional": DECL})).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    loader = _CapturingLoader()
    with pytest.raises(agent_loader.OptionalStepError, match="OPTIONAL_NOT_YET_SUPPORTED"):
        agent_loader._mount_one_sync(
            loader, "vendor", "slug", oas, hashlib.sha256(raw).hexdigest(), "http://wayflow.invalid"
        )
    assert loader.text is None


def test_the_publish_stop_stays_on_the_optional_steps_only_next_edge():
    """The run continues at the optional step's normal next step; when that step
    publishes, the gate is in front of it, so no publish stop is bypassed."""
    doc = _flow({"riskClass": "read_only", "optional": DECL}, publish_next=True)
    report = agent_loader._insert_publish_gates(doc, "vendor/slug")
    gate = agent_loader.PUBLISH_GATE_ID_PREFIX + "post"
    assert [r["gate"] for r in report] == [gate]
    out_of_read = [e for e in doc["control_flow_connections"] if e["from_node"]["$component_ref"] == "read_site"]
    assert [e["to_node"]["$component_ref"] for e in out_of_read] == [gate]
