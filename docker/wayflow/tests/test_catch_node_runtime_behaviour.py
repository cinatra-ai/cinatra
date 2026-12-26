"""cinatra#6415: what the pinned runtime library's catch node does (observed, pinned).

Stage 2 of cinatra#6415 will wrap a step its agent declared optional in the
runtime library's catch node (wayflowcore 26.1.2 ``CatchExceptionStep``, written
in a flow as ``PluginCatchExceptionNode`` with the wrapped flow under ``flow``).
Three behaviours could not be read from its source with certainty; these tests
run the pinned library and assert what it does, so a version change that alters
one of them fails here. Every flow is built with the library, written out as a
flow document and loaded back (``AgentSpecExporter`` / ``AgentSpecLoader``), so
the node that runs is the ``PluginCatchExceptionNode`` a flow document holds.
Only the network is replaced: the step's own ``httpx.AsyncClient`` gets a
transport that answers as the test says.

1. A PAUSE INSIDE THE WRAPPED FLOW. A question to a person (an input message)
   inside the catch node pauses the run as usual; the answer resumes it inside
   the catch node, and the run then goes on with the normal branch.

2. A PERSON'S STOP. The host stops a run only in its own records: no cancel is
   sent to the flow runtime (the runtime's A2A worker does not implement
   ``cancel_task``: it raises NotImplementedError). The running flow learns of
   the stop only when its next host call is refused (the model bridge answers
   403 ``run_source_mismatch`` for a run that is no longer running). That
   refusal reaches the step as a plain ``RuntimeError``, which a catch-all
   catch node SWALLOWS: the run goes on with the next step and the defaults.
   UNSAFE for stage 2 as a catch-all wrapper; stage 2 must catch only the
   failures the declaration tolerates (``except_on`` names exception classes)
   and let a refusal of a stopped run through. An ``asyncio`` cancellation of
   the running task (``CancelledError``, not an ``Exception``) is NOT caught.

3. AN OUTPUT WITHOUT A DECLARED DEFAULT. After a caught failure each output of
   the wrapped flow gets its declared default; an output without one gets its
   type's empty value ("" for text, 0, false, [], an object of empty values,
   null for a value of any type, which the outputs then leave out), silently. A declared default is used as is.

Run (inside the wayflow image): python -m pytest -q tests/test_catch_node_runtime_behaviour.py
"""
from __future__ import annotations

import asyncio
from typing import Any, Callable, List

import pytest

pytest.importorskip("wayflowcore")

import httpx  # noqa: E402 — wayflowcore brings it
from wayflowcore.agentspec import AgentSpecExporter, AgentSpecLoader  # noqa: E402
from wayflowcore.controlconnection import ControlFlowEdge  # noqa: E402
from wayflowcore.dataconnection import DataFlowEdge  # noqa: E402
from wayflowcore.executors.executionstatus import (  # noqa: E402
    FinishedStatus,
    UserMessageRequestStatus,
)
from wayflowcore.flow import Flow  # noqa: E402
from wayflowcore.property import (  # noqa: E402
    AnyProperty,
    BooleanProperty,
    IntegerProperty,
    ListProperty,
    ObjectProperty,
    Property,
    StringProperty,
)
from wayflowcore.steps import (  # noqa: E402
    ApiCallStep,
    CatchExceptionStep,
    InputMessageStep,
    OutputMessageStep,
)

BRIDGE_URL = "http://cinatra-app.test:3000/api/llm-bridge"
STOPPED_RUN_ANSWER = {"error": "Executing source could not be verified", "code": "run_source_mismatch"}


def _wrapped(inner: Flow, read: str) -> Flow:
    """start -> catch node (catch-all) -> after -> end; `after` shows the value of `read`."""
    catch = CatchExceptionStep(flow=inner, catch_all_exceptions=True, name="optional_step")
    after = OutputMessageStep(message_template="after:{{value}}", name="after")
    flow = Flow(
        begin_step=catch,
        steps={"optional_step": catch, "after": after},
        control_flow_edges=[
            ControlFlowEdge(catch, after),
            ControlFlowEdge(catch, after, source_branch=CatchExceptionStep.DEFAULT_EXCEPTION_BRANCH),
            ControlFlowEdge(after, None),
        ],
        data_flow_edges=[DataFlowEdge(catch, read, after, "value")],
    )
    return AgentSpecLoader().load_json(AgentSpecExporter().to_json(flow))


def _network(monkeypatch: pytest.MonkeyPatch, answer: Callable[[httpx.Request], Any]) -> List[str]:
    calls: List[str] = []
    real = httpx.AsyncClient

    def counted(request: httpx.Request) -> Any:
        calls.append(str(request.url))
        return answer(request)

    class _Client(real):  # type: ignore[misc, valid-type]
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            kwargs["transport"] = httpx.MockTransport(counted)
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", _Client)
    return calls


def _model_step(output: Property, **kwargs: Any) -> ApiCallStep:
    return ApiCallStep(
        url=BRIDGE_URL,
        method="POST",
        json_body={"step": "read"},
        output_values_json={output.name: ".value"},
        output_descriptors=[output],
        allow_insecure_http=True,
        name="read",
        **kwargs,
    )


def test_the_flow_document_holds_the_wrapped_flow_under_flow():
    ask = InputMessageStep(message_template="q?", name="ask")
    document = AgentSpecExporter().to_json(
        Flow.from_steps([CatchExceptionStep(flow=Flow.from_steps([ask], name="inner"), catch_all_exceptions=True)])
    )
    import json

    node = [c for c in json.loads(document)["$referenced_components"].values() if c.get("component_type") == "PluginCatchExceptionNode"]
    assert len(node) == 1
    assert node[0]["flow"]["component_type"] == "Flow"  # written in place
    assert node[0]["branches"] == ["default_exception_branch", "next"]


# --- 1. a pause inside the wrapped flow ----------------------------------------------------------------------------


def test_a_pause_inside_the_wrapped_flow_pauses_the_run_and_the_answer_resumes_it():
    ask = InputMessageStep(message_template="Which page?", name="ask")
    flow = _wrapped(Flow.from_steps([ask], name="inner"), InputMessageStep.USER_PROVIDED_INPUT)
    conversation = flow.start_conversation()
    assert isinstance(conversation.execute(), UserMessageRequestStatus)
    conversation.append_user_message("the home page")
    status = conversation.execute()
    assert isinstance(status, FinishedStatus)
    assert status.output_values["output_message"] == "after:the home page"
    assert status.output_values["exception_name"] == ""


# --- 2. a person's stop --------------------------------------------------------------------------------------------


def test_the_refused_call_of_a_stopped_run_is_caught_like_any_failure(monkeypatch):
    """UNSAFE as a catch-all: the stop is swallowed and the run goes on."""
    calls = _network(monkeypatch, lambda request: httpx.Response(403, json=STOPPED_RUN_ANSWER))
    flow = _wrapped(Flow.from_steps([_model_step(StringProperty(name="cues"))], name="inner"), "cues")
    status = flow.start_conversation().execute()
    assert isinstance(status, FinishedStatus)
    assert status.output_values["exception_name"] == "RuntimeError"
    assert "run_source_mismatch" in status.output_values["exception_payload_name"]
    assert status.output_values["output_message"] == "after:"  # the next step ran, with the empty value
    assert len(calls) == 3  # the library's own tries; the 403 is not final for it


def test_except_on_catches_only_the_named_exception_class(monkeypatch):
    """The construct stage 2 needs: a catch node that names exception classes in
    `except_on` (no catch-all) lets every other class through. Both a 500 answer
    and the stopped run's 403 reach the step as a plain RuntimeError, so stage 2
    has to raise its own classes for the failures a declaration tolerates."""
    _network(monkeypatch, lambda request: httpx.Response(403, json=STOPPED_RUN_ANSWER))
    inner = Flow.from_steps([_model_step(StringProperty(name="cues"))], name="inner")
    catch = CatchExceptionStep(flow=inner, except_on={"ValueError": "tolerated"}, name="optional_step")
    after = OutputMessageStep(message_template="after:{{value}}", name="after")
    flow = Flow(
        begin_step=catch,
        steps={"optional_step": catch, "after": after},
        control_flow_edges=[ControlFlowEdge(catch, after), ControlFlowEdge(catch, after, source_branch="tolerated"), ControlFlowEdge(after, None)],
        data_flow_edges=[DataFlowEdge(catch, "cues", after, "value")],
    )
    flow = AgentSpecLoader().load_json(AgentSpecExporter().to_json(flow))
    with pytest.raises(Exception) as caught:
        flow.start_conversation().execute()
    assert "run_source_mismatch" in str(caught.value)


def test_a_cancelled_task_is_not_caught():
    async def scenario() -> None:
        entered = asyncio.Event()

        async def hang(request: httpx.Request) -> httpx.Response:
            entered.set()
            await asyncio.sleep(3600)
            raise AssertionError("unreachable")

        real = httpx.AsyncClient

        class _Client(real):  # type: ignore[misc, valid-type]
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                kwargs["transport"] = httpx.MockTransport(hang)
                super().__init__(*args, **kwargs)

        httpx.AsyncClient = _Client  # type: ignore[misc]
        try:
            flow = _wrapped(Flow.from_steps([_model_step(StringProperty(name="cues"))], name="inner"), "cues")
            conversation = flow.start_conversation()
            task = asyncio.create_task(conversation.execute_async())
            await entered.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert not any("after:" in str(m.content) for m in conversation.get_messages())
        finally:
            httpx.AsyncClient = real  # type: ignore[misc]

    asyncio.run(scenario())


def test_the_runtime_a2a_worker_implements_no_cancel():
    from wayflowcore.agentserver.a2a import _worker

    workers = [
        cls for cls in vars(_worker).values()
        if isinstance(cls, type) and "cancel_task" in vars(cls) and cls.__module__ == _worker.__name__
    ]
    assert workers, "the runtime's A2A worker module no longer defines cancel_task"
    for cls in workers:
        with pytest.raises(NotImplementedError):
            asyncio.run(cls.cancel_task(object.__new__(cls), {"id": "t"}))  # type: ignore[arg-type]


# --- 3. an output without a declared default -----------------------------------------------------------------------


@pytest.mark.parametrize(
    "output, expected",
    [
        (StringProperty(name="value_out"), ""),
        (IntegerProperty(name="value_out"), 0),
        (BooleanProperty(name="value_out"), False),
        (ListProperty(name="value_out", item_type=StringProperty()), []),
        (ObjectProperty(name="value_out", properties={"colour": StringProperty()}), {"colour": ""}),
        (AnyProperty(name="value_out"), None),
        (StringProperty(name="value_out", default_value="no cues"), "no cues"),
    ],
)
def test_after_a_caught_failure_an_output_gets_its_default_or_its_types_empty_value(monkeypatch, output, expected):
    _network(monkeypatch, lambda request: httpx.Response(500, json={}))
    flow = _wrapped(Flow.from_steps([_model_step(output, num_retry_on_bad_http_request=0)], name="inner"), "value_out")
    status = flow.start_conversation().execute()
    assert isinstance(status, FinishedStatus)
    assert status.output_values["exception_name"] == "RuntimeError"
    if expected is None:
        # A value of any type gets null, which the outputs leave out; the next step reads null.
        assert "value_out" not in status.output_values
        assert status.output_values["output_message"] == "after:None"
    else:
        assert status.output_values["value_out"] == expected
