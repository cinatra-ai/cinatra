"""cinatra#6415 stage 2: a step its agent declared optional fails, and the run goes on.

Made-up flows run in the pinned runtime library, through the loader's own
passes (the reserved-construct refusal and ``_wrap_optional_steps``), the
loader's ``_load_flow_text`` and the loader's ApiCallStep patch. Only the
network is replaced: one transport answers the step's call and the host's
record route (``agent_loader.OPTIONAL_STEP_FAILURE_PATH``) as each test says.
The task's context id, execution attempt and mount binding are set as the
patched ``run_task`` sets them, with the wrapped text as the declaration source.

  - a call that could not run (the service answered 5xx, the network was down)
    is recorded with the host, and the run goes on with the step's next step,
    which receives the declared default;
  - a declared ``reported_failure`` (the bridge's STEP_DECLARED_FAILURE) is
    recorded and tolerated the same way; undeclared, it stops the run and
    nothing is recorded;
  - a failure the host does not record (it refuses a run that no longer runs)
    stops the run;
  - the refusal of a stopped run's call is never tolerated;
  - the record carries the failing call's signed step identity, the kind, a
    short code and a plain sentence, never an answer's body;
  - a child agent's declaration inside a parent behaves the same, and a parent
    declares a whole child on its FlowNode.

Run (inside the wayflow image): python -m pytest -q tests/test_optional_step_runtime.py
"""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import warnings
from pathlib import Path
from types import MappingProxyType
from typing import Any, Callable, Dict, Iterator, List, Optional

import pytest

pytest.importorskip("wayflowcore")

import httpx  # noqa: E402 — wayflowcore brings it

import agent_loader  # noqa: E402

APP = "http://cinatra-app.test:3000"
TOKEN = "optional-step-test-token"
ATTEST_KEY = "optional-step-test-key"
CONTEXT_ID = "optional-step-ctx-6415"
ATTEMPT = "attempt-6415"
BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge"
STOPPED_RUN = {"error": "Executing source could not be verified", "code": "run_source_mismatch"}
DECLARED_FAILURE = {
    "error": "The step answered a failure",
    "code": "STEP_DECLARED_FAILURE",
    "stepErrorCode": "site_unreadable",
    "message": "The page could not be read.",
}


class _Host:
    """Answers the step's calls (`step`) and the record route (`record`), and keeps every request."""

    def __init__(self) -> None:
        self.step: Callable[[httpx.Request], httpx.Response] = lambda r: httpx.Response(200, json={"cues": "site cues"})
        self.record_status = 204
        self.requests: List[httpx.Request] = []
        self.transport = httpx.MockTransport(self._answer)

    def _answer(self, request: httpx.Request) -> httpx.Response:
        request.read()
        self.requests.append(request)
        if request.url.path == agent_loader.OPTIONAL_STEP_FAILURE_PATH:
            return httpx.Response(self.record_status)
        return self.step(request)

    def records(self) -> List[httpx.Request]:
        return [r for r in self.requests if r.url.path == agent_loader.OPTIONAL_STEP_FAILURE_PATH]

    def calls(self) -> List[httpx.Request]:
        return [r for r in self.requests if r.url.path != agent_loader.OPTIONAL_STEP_FAILURE_PATH]


@pytest.fixture
def host(monkeypatch: pytest.MonkeyPatch) -> Iterator[_Host]:
    from wayflowcore.steps import ApiCallStep

    fake = _Host()
    real_client = httpx.AsyncClient

    def client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = fake.transport
        return real_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", client)
    pristine = ApiCallStep._execute_request
    while getattr(pristine, "__cinatra_patched__", False):
        pristine = pristine.__wrapped__
    monkeypatch.setattr(ApiCallStep, "_execute_request", pristine)
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", TOKEN)
    monkeypatch.setenv("CINATRA_BASE_URL", APP)
    monkeypatch.setenv("CINATRA_CONTEXT_ATTEST_KEY", ATTEST_KEY)
    agent_loader._patch_api_call_step_bridge_token()
    yield fake


# --- made-up flows ----------------------------------------------------------------------------------------------


def _edge(a: str, b: str) -> Dict[str, Any]:
    return {"component_type": "ControlFlowEdge", "name": f"{a}>{b}", "from_node": {"$component_ref": a}, "to_node": {"$component_ref": b}}


def _data(a: str, out: str, b: str, inp: str) -> Dict[str, Any]:
    return {"component_type": "DataFlowEdge", "name": f"{a}.{out}>{b}.{inp}", "source_node": {"$component_ref": a},
            "source_output": out, "destination_node": {"$component_ref": b}, "destination_input": inp}


def _model_step(node_id: str, optional: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    cinatra: Dict[str, Any] = {"riskClass": "read_only", "tools": []}
    if optional is not None:
        cinatra["optional"] = optional
    return {
        "component_type": "ApiNode", "id": node_id, "name": node_id, "url": BRIDGE, "http_method": "POST",
        "data": {"system": "Read the page for style cues.", "user": "{{ site }}"},
        "inputs": [{"title": "site", "type": "string"}],
        "outputs": [{"title": "cues", "type": "string"}],
        "metadata": {"cinatra": cinatra},
    }


def _flow(fid: str, middle: Dict[str, Dict[str, Any]], read_from: str, prefix: str = "") -> Dict[str, Any]:
    """start -> <middle, in order> -> end; `site` feeds every middle step, the end reads `cues` from `read_from`."""
    start, end = prefix + "start", prefix + "end"
    order = [start, *middle, end]
    return {
        "component_type": "Flow", "id": fid, "name": fid,
        "inputs": [{"title": "site", "type": "string"}],
        "outputs": [{"title": "cues", "type": "string"}],
        "start_node": {"$component_ref": start},
        "nodes": [{"$component_ref": n} for n in order],
        "control_flow_connections": [_edge(a, b) for a, b in zip(order, order[1:])],
        "data_flow_connections": [_data(start, "site", m, "site") for m in middle] + [_data(read_from, "cues", end, "cues")],
        "$referenced_components": {
            start: {"component_type": "StartNode", "id": start, "name": start,
                    "inputs": [{"title": "site", "type": "string"}], "outputs": [{"title": "site", "type": "string"}]},
            **middle,
            end: {"component_type": "EndNode", "id": end, "name": end,
                  "inputs": [{"title": "cues", "type": "string"}], "outputs": [{"title": "cues", "type": "string"}]},
        },
    }


def _one_step_flow(optional: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    return dict(_flow("made-up-6415", {"read_site": _model_step("read_site", optional)}, "read_site"), agentspec_version="26.1.2")


def _declared(*kinds: str, default: str = "no cues") -> Dict[str, Any]:
    return {"tolerates": list(kinds), "defaults": {"cues": default}, "reason": "The picture can do without the site's look."}


def _child_inside_parent(child_optional: Optional[Dict[str, Any]], parent_optional: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """A parent whose step `use_child` is a FlowNode that runs the child agent's flow."""
    child = _flow("child-6415", {"child_read": _model_step("child_read", child_optional)}, "child_read", prefix="child_")
    node: Dict[str, Any] = {
        "component_type": "FlowNode", "id": "use_child", "name": "use_child", "subflow": {"$component_ref": "child-6415"},
        "inputs": [{"title": "site", "type": "string"}], "outputs": [{"title": "cues", "type": "string"}],
    }
    if parent_optional is not None:
        node["metadata"] = {"cinatra": {"riskClass": "read_only", "optional": parent_optional}}
    parent = _flow("parent-6415", {"use_child": node}, "use_child")
    parent["$referenced_components"]["child-6415"] = child
    return dict(parent, agentspec_version="26.1.2")


def _run(doc: Dict[str, Any]) -> Any:
    """Mount `doc` as the loader does and run it once with `site` set; return the finished status or raise."""
    from wayflowcore.agentspec import AgentSpecLoader

    doc = copy.deepcopy(doc)
    agent_loader._refuse_reserved_optional_constructs(doc, "vendor/made-up")
    agent_loader._wrap_optional_steps(doc, "vendor/made-up")
    text = json.dumps(doc)
    binding = MappingProxyType({
        "sourceSha256": hashlib.sha256(b"authored").hexdigest(),
        "executedSourceSha256": hashlib.sha256(text.encode()).hexdigest(),
        "declarationSourceSha256": hashlib.sha256(text.encode()).hexdigest(),
        "declarationSource": text,
    })
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        flow, _ = agent_loader._load_flow_text(AgentSpecLoader(), text)

        async def go() -> Any:
            marks = [
                (agent_loader._WAYFLOW_CONTEXT_ID, agent_loader._WAYFLOW_CONTEXT_ID.set(CONTEXT_ID)),
                (agent_loader._WAYFLOW_EXECUTION_ATTEMPT, agent_loader._WAYFLOW_EXECUTION_ATTEMPT.set(ATTEMPT)),
                (agent_loader._WAYFLOW_EXECUTED_SOURCE, agent_loader._WAYFLOW_EXECUTED_SOURCE.set(binding)),
            ]
            try:
                return await flow.start_conversation({"site": "https://example.test"}).execute_async()
            finally:
                for var, mark in reversed(marks):
                    var.reset(mark)

        return asyncio.run(go())


def _record_of(host: _Host) -> Dict[str, Any]:
    (record,) = host.records()
    return {"body": json.loads(record.content), "headers": record.headers}


# --- a call that could not run ----------------------------------------------------------------------------------


@pytest.mark.parametrize("status", [500, 503, 429])
def test_an_error_answer_is_recorded_and_the_run_goes_on_with_the_default(host: _Host, status: int) -> None:
    host.step = lambda r: httpx.Response(status, json={"error": "secret-looking-body"})
    finished = _run(_one_step_flow(_declared("could_not_run")))
    assert finished.output_values["cues"] == "no cues"
    record = _record_of(host)
    assert record["body"] == {"kind": "could_not_run", "code": f"http_{status}",
                              "sentence": "The step could not run: the service answered with an error."}
    assert "secret-looking-body" not in json.dumps(record["body"])
    headers = record["headers"]
    assert headers["X-Cinatra-Bridge-Token"] == TOKEN
    assert headers["X-Cinatra-A2A-Context-Id"] == CONTEXT_ID
    assert headers["X-Cinatra-Step-Node"] == "read_site"
    assert headers["X-Cinatra-Execution-Attempt"] == ATTEMPT
    assert headers["X-Cinatra-Step-Attestation"].startswith("s2:")


def test_no_model_service_that_can_do_the_step_is_recorded_and_tolerated(host: _Host) -> None:
    """The bridge's 503 CAPABILITY_UNSATISFIABLE (no compatible provider) is a call that could not run."""
    host.step = lambda r: httpx.Response(503, json={"code": "CAPABILITY_UNSATISFIABLE", "message": "Install a connector."})
    finished = _run(_one_step_flow(_declared("could_not_run")))
    assert finished.output_values["cues"] == "no cues"
    assert _record_of(host)["body"]["code"] == "capability_unsatisfiable"


def test_without_a_declaration_no_model_service_still_stops_with_its_sentence(host: _Host) -> None:
    host.step = lambda r: httpx.Response(503, json={"code": "CAPABILITY_UNSATISFIABLE", "message": "Install a connector."})
    with pytest.raises(RuntimeError, match="Install a connector."):
        _run(_one_step_flow(None))
    assert host.records() == []


def test_a_network_that_is_down_is_recorded_and_tolerated(host: _Host) -> None:
    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    host.step = down
    finished = _run(_one_step_flow(_declared("could_not_run")))
    assert finished.output_values["cues"] == "no cues"
    assert _record_of(host)["body"]["code"] == "network_unavailable"


def test_a_successful_call_runs_as_before_and_records_nothing(host: _Host) -> None:
    finished = _run(_one_step_flow(_declared("could_not_run")))
    assert finished.output_values["cues"] == "site cues"
    assert host.records() == []


# --- a step that ran and reported that it could not do its work --------------------------------------------------


def test_a_declared_reported_failure_is_recorded_and_tolerated(host: _Host) -> None:
    host.step = lambda r: httpx.Response(422, json=DECLARED_FAILURE)
    finished = _run(_one_step_flow(_declared("could_not_run", "reported_failure")))
    assert finished.output_values["cues"] == "no cues"
    assert len(host.calls()) == 1, "a reported failure is not asked again"
    assert _record_of(host)["body"] == {"kind": "reported_failure", "code": "site_unreadable",
                                        "sentence": "The page could not be read."}


def test_an_answer_without_the_declared_outputs_is_tolerated_as_a_reported_failure(host: _Host) -> None:
    """cinatra#7092: a website reading whose answer does not hold its outputs gives no cues; it does not end
    the whole run of an agent that declared the reading optional."""
    said = 'The step stopped: its answer does not fit the declared output "items": items is missing.'
    host.step = lambda r: httpx.Response(422, json={"error": "x", "code": "STEP_OUTPUT_MISMATCH", "message": said})
    finished = _run(_one_step_flow(_declared("could_not_run", "reported_failure")))
    assert finished.output_values["cues"] == "no cues"
    assert len(host.calls()) == 1
    assert _record_of(host)["body"] == {"kind": "reported_failure", "code": "output_mismatch", "sentence": said}


_OPEN_ANSWERS = [
    pytest.param(step["declared"], answer.get("handedOn", answer["answer"]), id=f"{step['step']}: {answer['what']}")
    for step in json.loads((Path(__file__).parent / "fixtures" / "open_output_steps.json").read_text(encoding="utf-8"))
    for answer in step["answers"]
]


@pytest.mark.parametrize(("declared", "answer"), _OPEN_ANSWERS)
def test_the_flow_hands_on_an_answer_without_its_optional_fields(host: _Host, declared: Any, answer: Any) -> None:
    """cinatra#7092: the bridge lets an open step leave out a field its agent does not require. The pinned
    declarations, in the runtime library: the step's outputs reach the end of the flow as the bridge gave them."""
    step = {**_model_step("read_site"), "outputs": declared}
    doc = dict(_flow("made-up-7092", {"read_site": step}, "read_site"), agentspec_version="26.1.2", outputs=declared)
    doc["$referenced_components"]["end"].update(inputs=declared, outputs=declared)
    doc["data_flow_connections"] = [_data("start", "site", "read_site", "site")] + [
        _data("read_site", output["title"], "end", output["title"]) for output in declared
    ]
    host.step = lambda r: httpx.Response(200, json=answer)
    finished = _run(doc)
    assert finished.output_values == answer
    assert len(host.calls()) == 1


def test_an_undeclared_reported_failure_stops_the_run_and_records_nothing(host: _Host) -> None:
    host.step = lambda r: httpx.Response(422, json=DECLARED_FAILURE)
    with pytest.raises(agent_loader.StepDeclaredFailureError):
        _run(_one_step_flow(_declared("could_not_run")))
    assert host.records() == []


def test_a_lookalike_of_the_bridge_route_is_never_tolerated_as_a_reported_failure(host: _Host) -> None:
    """A read whose url merely ends with the bridge path is no model step: its 422 STEP_DECLARED_FAILURE
    answer stops the run, unrecorded, even when the step declares reported_failure."""
    doc = _one_step_flow(_declared("could_not_run", "reported_failure"))
    step = doc["$referenced_components"]["read_site"]
    step.update(url="https://example.test/pages/api/llm-bridge", http_method="GET")
    host.step = lambda r: httpx.Response(422, json=DECLARED_FAILURE)
    with pytest.raises(RuntimeError) as stopped:
        _run(doc)
    assert type(stopped.value) is RuntimeError
    assert host.records() == []


# --- what stops the run -------------------------------------------------------------------------------------------


def test_a_failure_the_host_does_not_record_stops_the_run(host: _Host) -> None:
    host.step = lambda r: httpx.Response(503, json={})
    host.record_status = 403  # the host refuses: the run no longer runs
    with pytest.raises(RuntimeError) as stopped:
        _run(_one_step_flow(_declared("could_not_run")))
    assert type(stopped.value) is RuntimeError
    assert "could not be recorded" in str(stopped.value)
    assert len(host.records()) == 1


def test_the_refused_call_of_a_stopped_run_is_never_tolerated(host: _Host) -> None:
    host.step = lambda r: httpx.Response(403, json=STOPPED_RUN)
    with pytest.raises(RuntimeError) as stopped:
        _run(_one_step_flow(_declared("could_not_run", "reported_failure")))
    assert "run_source_mismatch" in str(stopped.value)
    assert host.records() == []


def test_the_same_failure_of_a_step_that_is_not_optional_stops_the_run_unchanged(host: _Host) -> None:
    host.step = lambda r: httpx.Response(503, json={})
    with pytest.raises(RuntimeError) as stopped:
        _run(_one_step_flow(None))
    assert not isinstance(stopped.value, agent_loader.OptionalStepCouldNotRun)
    assert "503" in str(stopped.value)
    assert host.records() == []


# --- nested flows -------------------------------------------------------------------------------------------------


def test_a_childs_declaration_travels_with_it_into_the_parent(host: _Host) -> None:
    host.step = lambda r: httpx.Response(503, json={})
    finished = _run(_child_inside_parent(_declared("could_not_run", default="child default"), None))
    assert finished.output_values["cues"] == "child default"
    assert _record_of(host)["headers"]["X-Cinatra-Step-Node"] == "child_read"


def test_a_parent_declares_a_whole_child_on_its_flow_node(host: _Host) -> None:
    host.step = lambda r: httpx.Response(422, json=DECLARED_FAILURE)
    finished = _run(_child_inside_parent(None, _declared("could_not_run", "reported_failure", default="parent default")))
    assert finished.output_values["cues"] == "parent default"
    assert _record_of(host)["body"]["kind"] == "reported_failure"


def test_a_reported_failure_the_child_does_not_tolerate_is_caught_by_the_parent_that_does(host: _Host) -> None:
    host.step = lambda r: httpx.Response(422, json=DECLARED_FAILURE)
    finished = _run(_child_inside_parent(_declared("could_not_run", default="child default"),
                                         _declared("could_not_run", "reported_failure", default="parent default")))
    assert finished.output_values["cues"] == "parent default"
    assert len(host.records()) == 1


def test_a_failure_in_a_nested_child_that_nobody_declared_stops_the_run(host: _Host) -> None:
    host.step = lambda r: httpx.Response(503, json={})
    with pytest.raises(RuntimeError):
        _run(_child_inside_parent(None, None))
    assert host.records() == []
