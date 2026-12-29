"""cinatra#6050: a flow that branches back to its reading step asks again.

A step that asks a person to pick from a list may declare a retry value. The host answers the pause with exactly that
value when the person presses Try again, and the flow's own branching step sends it back to the step that reads the
list. This file settles what that rests on, with the runtime as it serves a run: the flow is mounted from disk by
``build_parent_app`` and driven with ``message/send``, and only the host's answer to the reading step is replaced.

  - the input step is entered again as a new task, with a claim signed for that task;
  - its message is rendered again, from the second read;
  - only the steps on the loop run again;
  - any other answer goes on, and reaches the flow's end as it was given.

``fixtures/choice_retry_run.json`` holds the flow, the answers of each read and the messages the runtime publishes for
them. The host's test of the same run (packages/agents, choice-retry-run-6050) compiles the same flow and draws the
same messages.

The runtime is not changed for it: every test here passes without the host's part.

Run (inside the wayflow image): python -m pytest -q tests/test_choice_retry_loop.py
"""
# red-first-pin: test_the_retry_value_enters_the_input_step_again_with_the_second_read[rows]
# red-first-pin: test_the_retry_value_enters_the_input_step_again_with_the_second_read[empty]
# red-first-pin: test_the_retry_value_enters_the_input_step_again_with_the_second_read[failed again]
# red-first-pin: test_the_loop_is_taken_as_often_as_the_retry_value_is_answered
# red-first-pin: test_a_pick_after_a_retry_goes_on_and_reads_nothing_again

from __future__ import annotations

import hashlib
import hmac
import json
import warnings
from pathlib import Path
from typing import Any, Dict, Iterator, List

import pytest

pytest.importorskip("wayflowcore")

import httpx  # noqa: E402 - wayflowcore brings it

import agent_loader  # noqa: E402

RUN = json.loads((Path(__file__).resolve().parent / "fixtures" / "choice_retry_run.json").read_text(encoding="utf-8"))
CASES = {case["name"]: case for case in RUN["cases"]}
CHOICE = RUN["flow"]["$referenced_components"]["pick_quill"]["metadata"]["cinatra"]["choice"]
PICK = json.dumps({"selected": [{"id": "q-2", "title": "Swan"}]})
KEY = "choice-retry-test-key"
CONTEXT = "choice-retry-ctx"


class _Run:
    """One conversation with the mounted flow, and the requests its reading step sent."""

    def __init__(self, client: Any, label: str, reads: List[Any]) -> None:
        self._client = client
        self._label = label
        self._reads = list(reads)
        self.requests: List[httpx.Request] = []
        self.sent = 0

    def answer_read(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return httpx.Response(200, json={"rows": self._reads[len(self.requests) - 1]})

    def send(self, text: str) -> Dict[str, Any]:
        self.sent += 1
        metadata = {agent_loader.CINATRA_ANSWER_MESSAGE_KEY: True} if self.sent > 1 else {}
        answer = self._client.post(
            f"/agents/{self._label}/",
            json={
                "jsonrpc": "2.0",
                "id": str(self.sent),
                "method": "message/send",
                "params": {
                    "configuration": {"blocking": True, "acceptedOutputModes": ["text"]},
                    "message": {
                        "kind": "message",
                        "role": "user",
                        "messageId": f"m-{self.sent}",
                        "contextId": CONTEXT,
                        "parts": [{"kind": "text", "text": text}],
                        "metadata": metadata,
                    },
                },
            },
        )
        assert answer.status_code == 200, answer.text
        return answer.json()["result"]


@pytest.fixture
def start(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[Any]:
    """A callable that mounts the flow with the answers of its reads."""
    from starlette.testclient import TestClient

    monkeypatch.setenv("CINATRA_BASE_URL", "http://cinatra-app.test:3000")
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "choice-retry-token")
    monkeypatch.setenv("CINATRA_CONTEXT_ATTEST_KEY", KEY)
    source = tmp_path / "example-org" / "quill-agent" / "cinatra" / "oas.json"
    source.parent.mkdir(parents=True)
    source.write_text(json.dumps(RUN["flow"]), encoding="utf-8")
    real_client = httpx.AsyncClient
    opened: List[Any] = []

    def mount(reads: List[Any]) -> _Run:
        app = agent_loader.build_parent_app(tmp_path)
        client = TestClient(app)
        client.__enter__()
        opened.append(client)
        assert app.state.registry._active, "the flow did not mount"
        (label,) = app.state.registry._active
        run = _Run(client, label, reads)

        def on_the_stand_in(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
            return real_client(*args, **{**kwargs, "transport": httpx.MockTransport(run.answer_read)})

        monkeypatch.setattr(httpx, "AsyncClient", on_the_stand_in)
        return run

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        yield mount
        for client in opened:
            client.__exit__(None, None, None)


def _pause(task: Dict[str, Any]) -> Dict[str, Any]:
    """The message a pause published, with its claim checked against that pause's own task."""
    assert task["status"]["state"] == "input-required", task
    last = [m for m in task["history"] if m["role"] == "agent"][-1]
    signed = f"g1\n{task['contextId']}\n{task['id']}\npick_quill".encode("utf-8")
    assert last["metadata"]["cinatra_gate_node"] == {
        "node": "pick_quill",
        "attestation": "g1:" + hmac.new(KEY.encode("utf-8"), signed, hashlib.sha256).hexdigest(),
    }
    return json.loads("".join(p["text"] for p in last["parts"] if p["kind"] == "text"))


@pytest.mark.parametrize("name", sorted(CASES))
def test_the_retry_value_enters_the_input_step_again_with_the_second_read(start: Any, name: str) -> None:
    case = CASES[name]
    run = start(case["reads"])

    first = run.send("start")
    assert _pause(first) == case["pauses"][0]
    assert len(run.requests) == 1

    second = run.send(CHOICE["retryValue"])
    assert _pause(second) == case["pauses"][1]
    assert len(run.requests) == 2
    # A new task in the same conversation: an answer names the pause it is for.
    assert second["id"] != first["id"]
    assert second["contextId"] == first["contextId"] == CONTEXT


def test_the_loop_is_taken_as_often_as_the_retry_value_is_answered(start: Any) -> None:
    rows = CASES["rows"]
    run = start([rows["reads"][0]] * 3 + [rows["reads"][1]])
    tasks = [run.send("start")] + [run.send(CHOICE["retryValue"]) for _ in range(3)]
    assert [_pause(t) for t in tasks] == [rows["pauses"][0]] * 3 + [rows["pauses"][1]]
    assert len({t["id"] for t in tasks}) == 4


def test_a_pick_after_a_retry_goes_on_and_reads_nothing_again(start: Any) -> None:
    run = start(CASES["rows"]["reads"])
    run.send("start")
    run.send(CHOICE["retryValue"])
    done = run.send(PICK)
    assert done["status"]["state"] == "completed"
    assert len(run.requests) == 2
    data = [
        part["data"]
        for message in done["history"]
        for part in message["parts"]
        if part["kind"] == "data"
    ]
    assert [part[agent_loader.CINATRA_ENDNODE_OUTPUTS_SENTINEL] for part in data] == [{"picked": PICK}]
    assert data[0][agent_loader.CINATRA_ENDNODE_OUTPUT_NAMES] == ["picked"]
