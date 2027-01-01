"""cinatra#6415: the flow runtime wraps a step its agent declared optional, and refuses every misuse.

An agent may declare on a step of its own flow ``metadata.cinatra.optional``
(the compiler checks it: checkOptionalSteps in
packages/agents/src/validate-oas-runtime-invariants.ts). At mount the loader
wraps such a step in the runtime library's catch node
(``agent_loader._wrap_optional_steps``):

  - the catch node ``cinatra_optional_<node>`` takes the step's place in its
    flow; the step runs inside it (start -> step -> end), and every output the
    flow reads carries its declared default;
  - the catch node names only the failures the declaration tolerates
    (``except_on``): the loader's own class for a call that could not run, and
    the bridge's declared failure only when ``reported_failure`` is declared;
  - both of its branches lead to the step's one normal next step;
  - a child agent's declaration is wrapped inside the child's flow, wherever
    that flow is used; a parent declares a whole child on the FlowNode.

The loader refuses (``OptionalStepError``) what the compile refuses, as far as
it can read it, and what it cannot wrap with certainty (OPTIONAL_UNSUPPORTED);
an author never writes the catch construct itself (OPTIONAL_RESERVED).

The publish stop is not bypassed by the declaration: the run goes on with the
step's one normal next step, so when that step publishes, the gate the loader
puts in front of it is on both ways out of the catch node.

The pure passes need no wayflowcore; ``tests/test_optional_step_runtime.py``
runs wrapped flows in the pinned runtime.

Run (inside the wayflow image): python -m pytest -q tests/test_optional_step_refusal.py
"""
from __future__ import annotations

import copy
import hashlib
import json

import pytest

import agent_loader  # type: ignore[import-not-found]
import waiting_calls  # type: ignore[import-not-found]

DECL = {"tolerates": ["could_not_run"], "defaults": {"cues": ""}}
BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge"
WRAP = agent_loader.OPTIONAL_STEP_ID_PREFIX + "read_site"


def _edge(a: str, b: str) -> dict:
    return {"component_type": "ControlFlowEdge", "name": f"{a}_to_{b}", "from_node": {"$component_ref": a}, "to_node": {"$component_ref": b}}


def _api(node_id: str, cinatra: dict | None = None, url: str = BRIDGE, method: str = "POST") -> dict:
    node = {
        "component_type": "ApiNode",
        "id": node_id,
        "name": node_id,
        "url": url,
        "http_method": method,
        "data": {},
        "inputs": [{"title": "cues", "type": "string"}],
        "outputs": [{"title": "cues", "type": "string"}],
    }
    if cinatra is not None:
        node["metadata"] = {"cinatra": cinatra}
    return node


def _read_only(**extra: object) -> dict:
    return {"riskClass": "read_only", "tools": [], **extra}


def _flow(read_cinatra: dict | None = None, publish_next: bool = False, fid: str = "optional-flow") -> dict:
    """start -> read_site -> post -> end; read_site's `cues` feeds post."""
    post = _api("post", {"riskClass": "write", "publishes": True} if publish_next else {"riskClass": "read_only"})
    return {
        "agentspec_version": "26.1.2",
        "component_type": "Flow",
        "id": fid,
        "name": fid,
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
    before = copy.deepcopy(doc)
    with pytest.raises(agent_loader.OptionalStepError) as exc:
        agent_loader._refuse_reserved_optional_constructs(doc, "vendor/slug")
        agent_loader._wrap_optional_steps(doc, "vendor/slug")
    assert doc == before, "a refused declaration changes nothing"
    return str(exc.value)


def _wrapped(doc: dict) -> list:
    agent_loader._refuse_reserved_optional_constructs(doc, "vendor/slug")
    return agent_loader._wrap_optional_steps(doc, "vendor/slug")


# --- the wrapping ---------------------------------------------------------------------------------------------------


def test_a_declared_root_step_is_wrapped_in_a_catch_node_that_names_only_could_not_run():
    doc = _flow(_read_only(optional={"tolerates": ["could_not_run"], "defaults": {"cues": "no cues"}}))
    report = _wrapped(doc)
    assert report == [{"node": "read_site", "wrapper": WRAP, "tolerates": ["could_not_run"], "outputs": ["cues"]}]
    refs = doc["$referenced_components"]
    catch = refs[WRAP]
    assert catch["component_type"] == "PluginCatchExceptionNode"
    assert catch["except_on"] == {agent_loader.OPTIONAL_COULD_NOT_RUN_CLASS: agent_loader.OPTIONAL_TOLERATED_BRANCH}
    assert catch["catch_all_exceptions"] is False
    assert catch["outputs"][0] == {"title": "cues", "type": "string", "default": "no cues"}
    # The step keeps its definition and runs inside the catch node, by reference.
    assert refs["read_site"]["id"] == "read_site"
    assert catch["flow"]["nodes"][1] == {"$component_ref": "read_site"}
    assert catch["flow"]["outputs"] == [{"title": "cues", "type": "string", "default": "no cues"}]
    # The catch node takes the step's place; both ways out lead to the step's next step.
    assert [n["$component_ref"] for n in doc["nodes"]] == ["start", WRAP, "post", "end"]
    out = [(e["from_node"]["$component_ref"], e.get("from_branch"), e["to_node"]["$component_ref"]) for e in doc["control_flow_connections"]]
    assert ("start", None, WRAP) in out
    assert (WRAP, None, "post") in out
    assert (WRAP, agent_loader.OPTIONAL_TOLERATED_BRANCH, "post") in out
    assert not any("read_site" in (a, b) for a, _, b in out)
    edge = doc["data_flow_connections"][0]
    assert edge["source_node"] == {"$component_ref": WRAP} and edge["source_output"] == "cues"


def test_a_declared_reported_failure_adds_the_bridges_declared_failure_to_the_catch():
    doc = _flow(_read_only(optional={"tolerates": ["reported_failure", "could_not_run"], "defaults": {"cues": ""}}))
    _wrapped(doc)
    assert doc["$referenced_components"][WRAP]["except_on"] == {
        agent_loader.OPTIONAL_COULD_NOT_RUN_CLASS: agent_loader.OPTIONAL_TOLERATED_BRANCH,
        agent_loader.OPTIONAL_REPORTED_FAILURE_CLASS: agent_loader.OPTIONAL_TOLERATED_BRANCH,
    }


def test_the_catch_names_the_loaders_own_classes():
    assert agent_loader.OPTIONAL_COULD_NOT_RUN_CLASS == agent_loader.OptionalStepCouldNotRun.__name__
    assert agent_loader.OPTIONAL_REPORTED_FAILURE_CLASS == agent_loader.StepDeclaredFailureError.__name__


def _child_flow(cinatra: dict) -> dict:
    child = _flow(cinatra, fid="child_flow")
    child.pop("agentspec_version")
    child["$referenced_components"]["post"]["metadata"] = {"cinatra": _read_only()}
    # The runtime builds one step per id, so the child's call has an id of its own.
    child["$referenced_components"]["post"]["id"] = "child_post"
    return child


def _parent_with_child(child: dict, flow_node_cinatra: dict | None = None) -> dict:
    """The parent's read_site is a FlowNode that embeds the child flow by reference."""
    doc = _flow()
    doc["$referenced_components"]["child_flow"] = child
    node = {
        "component_type": "FlowNode",
        "id": "read_site",
        "name": "read_site",
        "subflow": {"$component_ref": "child_flow"},
        "inputs": [{"title": "cues", "type": "string"}],
        "outputs": [{"title": "cues", "type": "string"}],
    }
    if flow_node_cinatra is not None:
        node["metadata"] = {"cinatra": flow_node_cinatra}
    doc["$referenced_components"]["read_site"] = node
    return doc


def test_a_childs_declaration_is_wrapped_inside_the_childs_flow():
    child = _child_flow(_read_only(optional=DECL))
    doc = _parent_with_child(child)
    report = _wrapped(doc)
    assert [r["node"] for r in report] == ["read_site"]
    # The child's own flow holds the catch node; the parent's FlowNode is untouched.
    assert WRAP in child["$referenced_components"]
    assert doc["$referenced_components"]["read_site"]["component_type"] == "FlowNode"
    assert [n["$component_ref"] for n in child["nodes"]] == ["start", WRAP, "post", "end"]


def test_a_parent_declares_a_whole_child_on_its_flow_node_and_both_are_wrapped():
    child = _child_flow(_read_only(optional=DECL))
    doc = _parent_with_child(child, {"riskClass": "read_only", "optional": DECL})
    report = _wrapped(doc)
    assert sorted(r["wrapper"] for r in report) == sorted([WRAP, WRAP + "__2"])
    parent_wrap = next(k for k in doc["$referenced_components"] if k.startswith(agent_loader.OPTIONAL_STEP_ID_PREFIX))
    assert doc["$referenced_components"][parent_wrap]["flow"]["nodes"][1] == {"$component_ref": "read_site"}
    assert len({r["wrapper"] for r in report}) == 2, "every wrapper id is new"


def test_the_scopes_the_runtime_reads_are_the_wrapped_calls():
    child = _child_flow(_read_only(optional=DECL))
    doc = _parent_with_child(child, {"riskClass": "read_only", "optional": {"tolerates": ["could_not_run", "reported_failure"], "defaults": {"cues": ""}}})
    _wrapped(doc)
    scopes = agent_loader._optional_scopes_in(json.dumps(doc))
    # The child's model step is inside both wrappers, its next call inside the parent's; the
    # parent's wrapper also catches a reported failure.
    assert dict(scopes) == {"read_site": True, "child_post": True}
    plain = _flow()
    assert dict(agent_loader._optional_scopes_in(json.dumps(plain))) == {}


def test_a_flow_without_a_declaration_is_untouched():
    doc = _flow()
    before = copy.deepcopy(doc)
    assert _wrapped(doc) == []
    assert doc == before


def test_the_key_inside_a_step_payload_is_not_a_declaration():
    doc = _flow()
    doc["$referenced_components"]["read_site"]["data"] = {"metadata": {"cinatra": {"optional": DECL}}, "id": "cinatra_optional__in_payload"}
    before = copy.deepcopy(doc)
    assert _wrapped(doc) == []
    assert doc == before


def test_the_publish_stop_stays_on_both_ways_out_of_the_optional_step():
    """The run continues at the optional step's normal next step; when that step
    publishes, the gate is in front of it, so no publish stop is bypassed."""
    doc = _flow(_read_only(optional=DECL), publish_next=True)
    report = agent_loader._insert_publish_gates(doc, "vendor/slug")
    gate = agent_loader.PUBLISH_GATE_ID_PREFIX + "post"
    assert [r["gate"] for r in report] == [gate]
    _wrapped(doc)
    out_of_wrap = [e for e in doc["control_flow_connections"] if e["from_node"]["$component_ref"] == WRAP]
    assert len(out_of_wrap) == 2
    assert all(e["to_node"] == {"$component_ref": gate} for e in out_of_wrap)


class _CapturingLoader:
    def __init__(self) -> None:
        self.text: str | None = None

    def load_json(self, text: str):
        self.text = text
        raise RuntimeError("stop here: the test reads the text the runtime was given")


def test_the_mount_hands_the_runtime_the_wrapped_flow(tmp_path):
    raw = json.dumps(_flow(_read_only(optional=DECL))).encode("utf-8")
    oas = tmp_path / "oas.json"
    oas.write_bytes(raw)
    loader = _CapturingLoader()
    with pytest.raises(RuntimeError, match="stop here"):
        agent_loader._mount_one_sync(loader, "vendor", "slug", oas, hashlib.sha256(raw).hexdigest(), "http://wayflow.invalid")
    mounted = json.loads(loader.text)
    assert mounted["$referenced_components"][WRAP]["component_type"] == "PluginCatchExceptionNode"


# --- the refusals ---------------------------------------------------------------------------------------------------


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


@pytest.mark.parametrize(
    "declaration, code",
    [
        ("yes", "OPTIONAL_MALFORMED"),
        ({"tolerates": ["reported_failure"], "defaults": {"cues": ""}}, "OPTIONAL_MALFORMED"),
        ({"tolerates": ["could_not_run"], "defaults": {"cues": ""}, "extra": 1}, "OPTIONAL_MALFORMED"),
        ({"tolerates": ["could_not_run"], "defaults": {}}, "OPTIONAL_DEFAULTS"),
        ({"tolerates": ["could_not_run"], "defaults": {"cues": "", "other": 1}}, "OPTIONAL_DEFAULTS"),
    ],
)
def test_a_declaration_of_another_shape_refuses(declaration, code):
    assert code in _refusal(_flow(_read_only(optional=declaration)))


def test_the_flow_root_cannot_declare_it():
    doc = _flow()
    doc["metadata"] = {"cinatra": {"optional": DECL}}
    assert "OPTIONAL_MISPLACED" in _refusal(doc)


def test_a_component_no_flow_lists_refuses():
    doc = _flow()
    doc["$referenced_components"]["loose"] = _api("loose", _read_only(optional=DECL))
    assert "OPTIONAL_MISPLACED" in _refusal(doc)


def test_an_agent_node_cannot_be_optional():
    doc = _flow()
    doc["$referenced_components"]["read_site"] = {
        "component_type": "AgentNode", "id": "read_site", "name": "read_site", "agent": {"$component_ref": "a"},
        "metadata": {"cinatra": _read_only(optional=DECL)},
    }
    assert "OPTIONAL_MISPLACED" in _refusal(doc)


def test_a_step_that_publishes_refuses():
    assert "OPTIONAL_PUBLISHES" in _refusal(_flow(_read_only(publishes=True, optional=DECL)))


@pytest.mark.parametrize(
    "node",
    [
        _api("read_site", {"riskClass": "write", "optional": DECL}),
        _api("read_site", {"optional": DECL, "tools": []}),
        _api("read_site", _read_only(optional=DECL), url="https://example.invalid/read", method="POST"),
        # S1: a url that merely ends with the bridge path is not a model step; it is a call that is not a GET.
        _api("read_site", _read_only(optional=DECL), url="https://example.invalid/api/llm-bridge", method="PUT"),
    ],
    ids=["risk-class", "no-risk-class", "post-call", "lookalike-bridge-url"],
)
def test_a_step_that_cannot_be_proven_to_only_read_refuses(node):
    doc = _flow()
    doc["$referenced_components"]["read_site"] = node
    assert "OPTIONAL_NOT_READ_ONLY" in _refusal(doc)


def test_optional_model_step_needs_no_tool_list():
    doc = _flow({"riskClass": "read_only", "optional": DECL})
    assert [r["node"] for r in _wrapped(doc)] == ["read_site"]


def test_a_get_call_to_another_service_is_wrapped():
    doc = _flow()
    doc["$referenced_components"]["read_site"] = _api("read_site", _read_only(optional=DECL), url="https://example.invalid/page", method="get")
    assert [r["node"] for r in _wrapped(doc)] == ["read_site"]


def test_a_reference_that_resolves_nowhere_refuses():
    """S2: a held reference that no scope resolves is refused, never skipped."""
    child = _child_flow(_read_only())
    child["nodes"].append({"$component_ref": "nowhere"})
    doc = _parent_with_child(child, {"riskClass": "read_only", "optional": DECL})
    assert "resolves nowhere" in _refusal(doc)


def test_a_component_of_an_unknown_kind_inside_refuses():
    """S3: only known component kinds; an unknown one is refused, not judged by a deny list."""
    child = _child_flow(_read_only())
    child["$referenced_components"]["post"] = {"component_type": "SomeFutureNode", "id": "post", "name": "post"}
    doc = _parent_with_child(child, {"riskClass": "read_only", "optional": DECL})
    assert "of a kind an optional step cannot hold" in _refusal(doc)


def test_a_template_node_inside_is_wrapped():
    """S3: a template node only renders text from its inputs and writes nothing, so a step may hold one."""
    child = _child_flow(_read_only())
    child["$referenced_components"]["post"] = {
        "component_type": "PluginTemplateNode", "id": "child_post", "name": "post", "template": "{{ cues }}",
        "inputs": [{"title": "cues", "type": "string"}], "outputs": [{"title": "text", "type": "string"}],
    }
    doc = _parent_with_child(child, {"riskClass": "read_only", "optional": DECL})
    assert [r["node"] for r in _wrapped(doc)] == ["read_site"]


def test_a_question_inside_refuses():
    child = _child_flow(_read_only())
    child["$referenced_components"]["post"] = {"component_type": "InputMessageNode", "id": "post", "name": "post"}
    doc = _parent_with_child(child, {"riskClass": "read_only", "optional": DECL})
    assert "OPTIONAL_WAITS" in _refusal(doc)


@pytest.mark.parametrize("edges", [0, 2])
def test_a_step_without_exactly_one_next_step_refuses(edges):
    doc = _flow(_read_only(optional=DECL))
    cf = [e for e in doc["control_flow_connections"] if e["from_node"]["$component_ref"] != "read_site"]
    cf += [_edge("read_site", "post")] * edges
    doc["control_flow_connections"] = cf
    assert "OPTIONAL_NEXT_STEP" in _refusal(doc)


def test_a_step_listed_in_two_places_refuses():
    child = _child_flow(_read_only())
    doc = _parent_with_child(child)
    shared = _api("shared", _read_only(optional={"tolerates": ["could_not_run"], "defaults": {}}))
    doc["$referenced_components"]["shared"] = shared
    child["$referenced_components"].pop("post")
    for flow in (doc, child):
        flow["nodes"].insert(2, {"$component_ref": "shared"})
        flow["control_flow_connections"].append(_edge("shared", "end"))
    assert "OPTIONAL_UNSUPPORTED" in _refusal(doc)


def test_a_call_inside_the_step_that_the_flow_also_uses_outside_refuses():
    child = _child_flow(_read_only())
    doc = _parent_with_child(child, {"riskClass": "read_only", "optional": DECL})
    # A second FlowNode runs the same child flow outside the optional step.
    doc["$referenced_components"]["again"] = {
        "component_type": "FlowNode", "id": "again", "name": "again", "subflow": {"$component_ref": "child_flow"},
        "inputs": [{"title": "cues", "type": "string"}], "outputs": [],
    }
    doc["nodes"].insert(3, {"$component_ref": "again"})
    doc["control_flow_connections"] = [
        e for e in doc["control_flow_connections"] if e["from_node"]["$component_ref"] != "post"
    ] + [_edge("post", "again"), _edge("again", "end")]
    text = _refusal(doc)
    assert "OPTIONAL_UNSUPPORTED" in text and "also used outside it" in text


def test_the_text_names_node_ids_only():
    doc = _flow(_read_only(optional={"tolerates": ["could_not_run"], "defaults": {"cues": "secret-looking-value", "other": 1}}))
    assert "secret-looking-value" not in _refusal(doc)


def test_the_wrapped_fixture_the_host_reads_is_the_loaders_own_output():
    """tests/__fixtures__/optional-step-wrapped-6415.json holds a made-up flow (a declared root
    model step, and a declared FlowNode around a child agent that declares its own model
    step) and what the loader makes of it: this pass, then the waiting step behind each AI
    step (cinatra#6469). The host reads the wrapped document
    (packages/agents/src/__tests__/optional-step-stage2-6415.test.ts), so the two cannot drift."""
    from pathlib import Path

    fixture = json.loads((Path(__file__).parent / "__fixtures__" / "optional-step-wrapped-6415.json").read_text())
    doc = copy.deepcopy(fixture["authored"])
    _wrapped(doc)
    steps = waiting_calls.insert_waiting_steps(doc, "made-up", agent_loader._signed_ai_steps(doc))
    assert steps == ["read_site", "child_read"]
    assert doc == fixture["wrapped"]
