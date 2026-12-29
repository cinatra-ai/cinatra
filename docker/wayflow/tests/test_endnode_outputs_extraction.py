"""End-node extraction with stub status shapes and a real two-end flow.

The synthetic A2A DataPart message that ``_patched_run_task`` appends on
FinishedStatus carries the extracted dict under
``__cinatra_endnode_outputs__`` so the Cinatra dispatcher can persist
structured EndNode outputs into ``agent_runs.step_results[0].output_data``
without parsing the lossy text history.
"""
from __future__ import annotations

from dataclasses import dataclass
from importlib.util import find_spec
from types import SimpleNamespace
from typing import Any, Dict, Optional

import pytest

from agent_loader import (
    CINATRA_ENDNODE_OUTPUT_NAMES,
    CINATRA_ENDNODE_OUTPUTS_SENTINEL,
    _extract_endnode_outputs,
    _extract_endnode_outputs_with_names,
    _is_jsonable,
)


if find_spec("wayflowcore") is not None:
    from .test_bridge_declared_failure_no_retry import bridge, mounted  # noqa: F401


# ---------------------------------------------------------------------------
# Stub fixtures — keep contract tests independent of wayflowcore imports.
# ---------------------------------------------------------------------------


@dataclass
class _FakeStatus:
    output_values: Optional[Dict[str, Any]] = None
    complete_step_name: Optional[str] = None
    complete_step: Any = None  # for the fallback path


@dataclass
class _FakeFlowRun:
    output_values: Optional[Dict[str, Any]] = None


@dataclass
class _FakeConversation:
    flow_run: Any = None


@dataclass
class _FakeFlow:
    output_descriptors_dict: Optional[Dict[str, Any]] = None
    steps: Any = None


def _end(*names: Any) -> Any:
    return SimpleNamespace(output_descriptors=[SimpleNamespace(name=name) for name in names])


# ---------------------------------------------------------------------------
# Sentinel constant — matches the TS-side
# `packages/agents/src/execution.ts:CINATRA_ENDNODE_OUTPUTS_SENTINEL`.
# Keep both sides in sync.
# ---------------------------------------------------------------------------


def test_sentinel_constant_value() -> None:
    assert CINATRA_ENDNODE_OUTPUTS_SENTINEL == "__cinatra_endnode_outputs__"
    assert CINATRA_ENDNODE_OUTPUT_NAMES == "__cinatra_endnode_output_names__"


# ---------------------------------------------------------------------------
# Canonical path: FinishedStatus.output_values.
# ---------------------------------------------------------------------------


def test_extracts_from_status_output_values_canonical() -> None:
    status = _FakeStatus(output_values={"transcript": "Hello", "kind": "audio"})
    conversation = _FakeConversation()
    flow = _FakeFlow(output_descriptors_dict={"transcript": None, "kind": None})
    result = _extract_endnode_outputs(status, conversation, flow)
    assert result == {"transcript": "Hello", "kind": "audio"}


def test_names_include_unserializable_and_missing_outputs() -> None:
    status = _FakeStatus(output_values={"result": object(), "id": "42", "internal": True}, complete_step_name="end")
    flow = _FakeFlow({"result": None, "missing": None, "id": None}, steps={"end": _end("id", "result")})
    outputs, names = _extract_endnode_outputs_with_names(status, _FakeConversation(), flow)
    assert outputs == {"id": "42"}
    assert names == ["id", "missing", "result"]


def test_names_without_descriptors_are_unknown() -> None:
    conversation = _FakeConversation(flow_run=_FakeFlowRun(output_values={"result": object(), "id": "42"}))
    status = _FakeStatus(complete_step_name="end")
    flow = _FakeFlow(steps={"end": _end("id", "result")})
    outputs, names = _extract_endnode_outputs_with_names(status, conversation, flow)
    assert outputs == {"id": "42"}
    assert names is None


class _BrokenFlow:
    @property
    def output_descriptors_dict(self):
        raise RuntimeError("unavailable")


def test_unreadable_flow_descriptors_raise_to_caller() -> None:
    status = _FakeStatus(output_values={"id": "42", "extra": True}, complete_step_name="end")
    with pytest.raises(RuntimeError, match="unavailable"):
        _extract_endnode_outputs_with_names(status, _FakeConversation(), _BrokenFlow())


@pytest.mark.skipif(find_spec("wayflowcore") is None, reason="requires wayflowcore")
def test_finished_task_omits_end_part_when_flow_descriptors_raise(
    bridge: Any, mounted: Any, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    import agent_loader
    from .test_bridge_declared_failure_no_retry import ROUTE_RESPONSE, SECOND_ANSWER, _model_step_chain_flow

    bridge.script = [(200, ROUTE_RESPONSE), (200, {"reply": SECOND_ANSWER})]
    run = mounted(_model_step_chain_flow())

    # Substitute the broken flow only during extraction, after the real flow has run.
    def extract(status, conversation, assistant):
        return _extract_endnode_outputs_with_names(status, conversation, _BrokenFlow())

    monkeypatch.setattr(agent_loader, "_extract_endnode_outputs_with_names", extract)
    assert run.send("start") == "completed"
    assert "end-node outputs extraction failed" in capsys.readouterr().out
    assert all(
        CINATRA_ENDNODE_OUTPUTS_SENTINEL not in part.get("data", {})
        for message in run.result["history"]
        for part in message.get("parts", [])
    )


def test_reached_end_declares_a_second_output_absent_from_raw_values() -> None:
    status = _FakeStatus(output_values={"id": "42"}, complete_step_name="end")
    flow = _FakeFlow({"id": None}, steps={"end": _end("result", "id")})
    assert _extract_endnode_outputs_with_names(status, _FakeConversation(), flow) == (
        {"id": "42"}, ["id", "result"]
    )


@pytest.mark.parametrize("name, steps", [
    (None, {"end": _end("id")}),
    ("unknown", {"end": _end("id")}),
    ("end", None),
    ("end", {"end": object()}),
    ("end", {"end": _end(42)}),
])
def test_unreadable_end_keeps_filtered_values(name, steps) -> None:
    status = _FakeStatus(output_values={"id": "42", "internal": True}, complete_step_name=name)
    flow = _FakeFlow({"id": None}, steps=steps)
    assert _extract_endnode_outputs_with_names(status, _FakeConversation(), flow) == ({"id": "42"}, None)


@pytest.mark.parametrize("values", [{"id": "42", "result": "answer"}, {}], ids=["outputs", "no_outputs"])
def test_real_flow_single_end(values) -> None:
    pytest.importorskip("wayflowcore")
    from pyagentspec.flows.edges import ControlFlowEdge, DataFlowEdge
    from pyagentspec.flows.flow import Flow
    from pyagentspec.flows.nodes import EndNode, StartNode
    from pyagentspec.property import Property
    from wayflowcore.agentspec import AgentSpecLoader

    outputs = [Property(json_schema={"title": key, "type": "string"}) for key in values]
    start = StartNode(name="start", inputs=outputs)
    end = EndNode(id="end", name="end", outputs=outputs)
    spec = Flow(
        name="single_end", start_node=start, nodes=[start, end],
        control_flow_connections=[ControlFlowEdge(name="finish", from_node=start, to_node=end)],
        data_flow_connections=[
            DataFlowEdge(name=key, source_node=start, source_output=key,
                         destination_node=end, destination_input=key)
            for key in values
        ],
    )
    flow = AgentSpecLoader().load_component(spec)
    conversation = flow.start_conversation(inputs=values)
    status = conversation.execute()
    assert status.complete_step_name == "end"
    assert _extract_endnode_outputs_with_names(status, conversation, flow) == (
        values, sorted(values) if values else None
    )


@pytest.mark.parametrize("end, names", [("ea", ["id"]), ("eb", ["id", "result"])])
def test_real_flow_uses_the_reached_ends_declarations(end, names) -> None:
    pytest.importorskip("wayflowcore")
    from pyagentspec.flows.edges import ControlFlowEdge, DataFlowEdge
    from pyagentspec.flows.flow import Flow
    from pyagentspec.flows.nodes import BranchingNode, EndNode, StartNode
    from pyagentspec.property import Property
    from wayflowcore.agentspec import AgentSpecLoader

    route, identifier, result = [
        Property(json_schema={"title": key, "type": "string"}) for key in ("route", "id", "result")
    ]
    start = StartNode(name="start", inputs=[route, identifier, result])
    branch = BranchingNode(name="branch", inputs=[route], mapping={"ea": "a"})
    ea = EndNode(id="ea", name="ea", outputs=[identifier])
    eb = EndNode(id="eb", name="eb", outputs=[identifier, result])
    spec = Flow(
        name="two_ends", start_node=start, nodes=[start, branch, ea, eb],
        control_flow_connections=[
            ControlFlowEdge(name="choose", from_node=start, to_node=branch),
            ControlFlowEdge(name="a", from_node=branch, from_branch="a", to_node=ea),
            ControlFlowEdge(name="b", from_node=branch, from_branch="default", to_node=eb),
        ],
        data_flow_connections=[
            DataFlowEdge(name=f"{node.name}_{key}", source_node=start, source_output=key,
                         destination_node=node, destination_input=key)
            for node, key in [(branch, "route"), (ea, "id"), (eb, "id"), (eb, "result")]
        ],
    )
    flow = AgentSpecLoader().load_component(spec)
    conversation = flow.start_conversation(inputs={"route": end, "id": "42", "result": "answer"})
    status = conversation.execute()
    assert status.complete_step_name == end
    assert set(flow.output_descriptors_dict) == {"id"}
    assert status.output_values == {"id": "42"}
    assert _extract_endnode_outputs_with_names(status, conversation, flow) == ({"id": "42"}, names)


def test_extracts_when_no_output_descriptors_dict_available() -> None:
    """No descriptor dict => no filtering applied (defensive)."""
    status = _FakeStatus(output_values={"transcript": "Hi", "extra": "shouldStay"})
    conversation = _FakeConversation()
    flow = _FakeFlow(output_descriptors_dict=None)
    result = _extract_endnode_outputs(status, conversation, flow)
    assert result == {"transcript": "Hi", "extra": "shouldStay"}


# ---------------------------------------------------------------------------
# Filtering: only declared keys survive when output_descriptors_dict is set.
# ---------------------------------------------------------------------------


def test_filters_to_declared_output_descriptor_keys() -> None:
    status = _FakeStatus(
        output_values={
            "transcript": "x",
            "kind": "audio",
            "internalState": "should-be-dropped",
        }
    )
    conversation = _FakeConversation()
    flow = _FakeFlow(output_descriptors_dict={"transcript": None, "kind": None})
    result = _extract_endnode_outputs(status, conversation, flow)
    assert result == {"transcript": "x", "kind": "audio"}
    assert "internalState" not in result


# ---------------------------------------------------------------------------
# Fallback paths: complete_step.values, conversation.flow_run.output_values.
# ---------------------------------------------------------------------------


def test_falls_back_to_complete_step_values() -> None:
    @dataclass
    class _CompleteStep:
        values: Optional[Dict[str, Any]] = None

    step = _CompleteStep(values={"transcript": "fallback", "internal": True})
    status = _FakeStatus(output_values=None, complete_step=step)
    conversation = _FakeConversation()
    flow = _FakeFlow(output_descriptors_dict={"transcript": None})
    assert _extract_endnode_outputs_with_names(status, conversation, flow) == ({"transcript": "fallback"}, None)


def test_falls_back_to_conversation_flow_run_output_values() -> None:
    status = _FakeStatus(output_values=None)
    flow_run = _FakeFlowRun(output_values={"transcript": "from_flow_run", "internal": True})
    conversation = _FakeConversation(flow_run=flow_run)
    flow = _FakeFlow(output_descriptors_dict={"transcript": None})
    assert _extract_endnode_outputs_with_names(status, conversation, flow) == ({"transcript": "from_flow_run"}, None)


def test_picks_canonical_path_over_fallbacks_when_present() -> None:
    """If status.output_values is non-empty, fallbacks must NOT win — even when present."""
    @dataclass
    class _CompleteStep:
        values: Optional[Dict[str, Any]] = None

    status = _FakeStatus(
        output_values={"transcript": "canonical"},
        complete_step=_CompleteStep(values={"transcript": "fallback"}),
    )
    conversation = _FakeConversation(flow_run=_FakeFlowRun(output_values={"transcript": "fallback2"}))
    flow = _FakeFlow(output_descriptors_dict={"transcript": None})
    result = _extract_endnode_outputs(status, conversation, flow)
    assert result == {"transcript": "canonical"}


# ---------------------------------------------------------------------------
# Empty / missing paths.
# ---------------------------------------------------------------------------


def test_returns_empty_dict_when_no_output_values_anywhere() -> None:
    status = _FakeStatus(output_values=None)
    conversation = _FakeConversation()
    flow = _FakeFlow(output_descriptors_dict={"transcript": None})
    result = _extract_endnode_outputs(status, conversation, flow)
    assert result == {}


def test_returns_empty_dict_when_output_values_is_empty_dict() -> None:
    status = _FakeStatus(output_values={})
    conversation = _FakeConversation()
    flow = _FakeFlow(output_descriptors_dict={"transcript": None})
    result = _extract_endnode_outputs(status, conversation, flow)
    assert result == {}


def test_returns_empty_dict_when_status_has_no_output_values_attr() -> None:
    """Defensive — status object with no relevant attrs at all."""
    class _MinimalStatus:  # noqa: D401 — fixture class
        pass

    flow = _FakeFlow(output_descriptors_dict={"transcript": None})
    result = _extract_endnode_outputs(_MinimalStatus(), _FakeConversation(), flow)
    assert result == {}


# ---------------------------------------------------------------------------
# JSONability filter — non-jsonable values get dropped silently.
# ---------------------------------------------------------------------------


def test_drops_non_jsonable_values_silently() -> None:
    class _NotJsonable:
        def __init__(self) -> None:
            self.x = 1

    status = _FakeStatus(
        output_values={
            "transcript": "ok",
            "byte_blob": b"raw bytes",
            "object": _NotJsonable(),
        }
    )
    flow = _FakeFlow(output_descriptors_dict={"transcript": None, "byte_blob": None, "object": None})
    result = _extract_endnode_outputs(status, _FakeConversation(), flow)
    assert result == {"transcript": "ok"}


def test_is_jsonable_truth_table() -> None:
    assert _is_jsonable(None) is True
    assert _is_jsonable(True) is True
    assert _is_jsonable(0) is True
    assert _is_jsonable(0.5) is True
    assert _is_jsonable("hello") is True
    assert _is_jsonable([1, "a", None]) is True
    assert _is_jsonable({"a": 1, "b": [None]}) is True
    # Non-jsonable
    assert _is_jsonable(b"bytes") is False
    assert _is_jsonable({1: "non-str-key"}) is False
    assert _is_jsonable({"k": object()}) is False
    assert _is_jsonable(set()) is False


# ---------------------------------------------------------------------------
# Nested structures — list/dict containers preserved verbatim.
# ---------------------------------------------------------------------------


def test_preserves_nested_lists_and_dicts() -> None:
    nested = {
        "items": [
            {"name": "alice", "url": "https://example.com/a"},
            {"name": "bob", "url": "https://example.com/b"},
        ],
        "failures": [],
        "extractionNotes": "n=2",
    }
    status = _FakeStatus(output_values=nested)
    flow = _FakeFlow(output_descriptors_dict={"items": None, "failures": None, "extractionNotes": None})
    result = _extract_endnode_outputs(status, _FakeConversation(), flow)
    assert result == nested


# ---------------------------------------------------------------------------
# Defensive: malformed shapes must NOT raise.
# ---------------------------------------------------------------------------


def test_does_not_raise_on_malformed_status_shape() -> None:
    @dataclass
    class _Weird:
        output_values: int = 42  # wrong type — should be ignored

    flow = _FakeFlow(output_descriptors_dict={"x": None})
    result = _extract_endnode_outputs(_Weird(), _FakeConversation(), flow)
    assert result == {}


def test_skips_non_string_keys() -> None:
    """Non-str dict keys in output_values are dropped (json-incompatible)."""
    status = _FakeStatus(output_values={"good": "v1", 42: "v2"})  # type: ignore[dict-item]
    flow = _FakeFlow(output_descriptors_dict=None)
    result = _extract_endnode_outputs(status, _FakeConversation(), flow)
    assert result == {"good": "v1"}
