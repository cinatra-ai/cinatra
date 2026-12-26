"""cinatra#5989 — an answer for a context the runtime has no conversation for is refused.

The runtime keeps its conversations in memory. When it restarts, or an agent is installed again, while a run waits at a
question, the conversation is gone. The host marks every answer it sends into a waiting run
(``CINATRA_ANSWER_MESSAGE_KEY`` in message metadata); the patched task runner refuses such an answer for a context it
has no conversation for, instead of starting the flow from its beginning: the task is stored failed with one agent
message carrying the refusal code, and the flow's start is never entered.

Driven through the real patched ``A2AAgentWorker.run_task`` over a real ``A2AServer`` with its in-memory store and a
two-step flow (a question, then an answer step), as the runtime serves it.
"""

from __future__ import annotations

import uuid
from typing import Any, Dict, List

import pytest

from agent_loader import (
    CINATRA_ANSWER_MESSAGE_KEY,
    CINATRA_TASK_REFUSAL_SENTINEL,
    CONVERSATION_UNKNOWN_REFUSAL,
    FLOW_CHANGED_REFUSAL,
    _patch_a2a_storage_scrub_run_token,
    _patch_wayflow_flow_skip_pre_execute,
)


def _served() -> tuple[Any, List[int]]:
    """A served two-step flow, with a counter of the times its conversation is started."""
    from wayflowcore.agentserver.server import A2AServer
    from wayflowcore.flow import Flow
    from wayflowcore.steps import InputMessageStep, OutputMessageStep

    _patch_a2a_storage_scrub_run_token()
    _patch_wayflow_flow_skip_pre_execute()
    flow = Flow.from_steps(
        [InputMessageStep("Which topic?"), OutputMessageStep("Thank you.")],
        name="answer-refusal-5989",
    )
    starts: List[int] = []
    original_start = flow.start_conversation

    def _counted_start(*args: Any, **kwargs: Any) -> Any:
        starts.append(1)
        return original_start(*args, **kwargs)

    object.__setattr__(flow, "start_conversation", _counted_start)
    server = A2AServer()
    server.serve_agent(flow, url="http://runtime.test/agents/cinatra/answer-refusal/")
    return server, starts


def _message(text: str, *, answer: bool) -> Dict[str, Any]:
    message: Dict[str, Any] = {
        "kind": "message",
        "role": "user",
        "message_id": str(uuid.uuid4()),
        "parts": [{"kind": "text", "text": text}],
    }
    if answer:
        message["metadata"] = {CINATRA_ANSWER_MESSAGE_KEY: True}
    return message


async def _run(server: Any, context_id: str, message: Dict[str, Any]) -> Dict[str, Any]:
    """Submit the message as the A2A app does, run the task through the patched runner, and read it back."""
    task = await server._storage.submit_task(context_id, message)
    await server._worker.run_task({"id": task["id"], "context_id": context_id, "message": message})
    stored = await server._storage.load_task(task["id"])
    assert stored is not None
    return stored


def _refusal_codes(task: Dict[str, Any]) -> List[Any]:
    return [
        part["data"].get(CINATRA_TASK_REFUSAL_SENTINEL)
        for message in task.get("history", [])
        if message.get("role") == "agent"
        for part in message.get("parts", [])
        if part.get("kind") == "data"
        and isinstance(part.get("data"), dict)
        and CINATRA_TASK_REFUSAL_SENTINEL in part["data"]
    ]


def test_the_keys_are_the_hosts_keys() -> None:
    # MUST equal src/lib/agent-run-token.ts CINATRA_ANSWER_MESSAGE_KEY, CINATRA_TASK_REFUSAL_SENTINEL,
    # CONVERSATION_UNKNOWN_REFUSAL and FLOW_CHANGED_REFUSAL.
    assert CINATRA_ANSWER_MESSAGE_KEY == "__cinatra_answer__"
    assert CINATRA_TASK_REFUSAL_SENTINEL == "__cinatra_task_refusal__"
    assert CONVERSATION_UNKNOWN_REFUSAL == "conversation_unknown"
    assert FLOW_CHANGED_REFUSAL == "flow_changed"


@pytest.mark.asyncio
async def test_an_answer_for_an_unknown_context_is_refused_and_never_starts_the_flow() -> None:
    server, starts = _served()
    task = await _run(server, f"ctx-{uuid.uuid4()}", _message("the topic", answer=True))
    assert task["status"]["state"] == "failed"
    assert _refusal_codes(task) == [CONVERSATION_UNKNOWN_REFUSAL]
    assert starts == []


@pytest.mark.asyncio
async def test_a_first_message_for_an_unknown_context_starts_the_flow_as_before() -> None:
    server, starts = _served()
    task = await _run(server, f"ctx-{uuid.uuid4()}", _message("start", answer=False))
    assert task["status"]["state"] == "input-required"
    assert _refusal_codes(task) == []
    assert starts == [1]


@pytest.mark.asyncio
async def test_an_answer_for_a_waiting_conversation_resumes_it_as_before() -> None:
    server, starts = _served()
    context_id = f"ctx-{uuid.uuid4()}"
    first = await _run(server, context_id, _message("start", answer=False))
    assert first["status"]["state"] == "input-required"
    answered = await _run(server, context_id, _message("the topic", answer=True))
    assert answered["status"]["state"] == "completed"
    assert _refusal_codes(answered) == []
    # The answer went on in the waiting conversation: the flow was started once, by the first message.
    assert starts == [1]
