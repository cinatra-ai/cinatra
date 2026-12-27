"""cinatra#5989 — a run that waits at a question goes on from the step that asked when the flow runtime restarts before
the answer.

The runtime is the real service (`python agent_loader.py`) in a process of its own. It is stopped and started again
between the question and the answer; the host is a small HTTP server in the test that keeps the route's contract
(src/app/api/agents/waiting-conversation/route.ts) and records the calls of the flow's own steps.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

import httpx
import pytest

from agent_loader import (
    CINATRA_ANSWER_MESSAGE_KEY,
    CINATRA_TASK_REFUSAL_SENTINEL,
    CONVERSATION_UNKNOWN_REFUSAL,
)

LOADER = Path(__file__).resolve().parent.parent / "agent_loader.py"
VENDOR, SLUG = "cinatra", "restart-5989"
KEPT_PATH = "/api/agents/waiting-conversation"
BRIDGE_TOKEN = "bridge-token-5989"
SENSITIVE_VALUE = "sensitive-header-value-5989"
STEP_ANSWER = "answer of the step before the question"
FLOW_CHANGED = "flow_changed"


class FakeHost:
    """The host: the one row per conversation, and the calls it got."""

    def __init__(self) -> None:
        self.rows: Dict[str, Dict[str, Any]] = {}
        self.kept: List[str] = []
        self.steps: List[Tuple[str, Dict[str, str], Any]] = []
        self.down = False
        host = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _answer(self, status: int, body: Any = None) -> None:
                data = b"" if body is None else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _handle(self) -> None:
                text = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
                headers = {name.lower(): value for name, value in self.headers.items()}
                if self.path != KEPT_PATH:
                    host.steps.append((self.path, headers, json.loads(text or "null")))
                    return self._answer(200, {"answer": STEP_ANSWER})
                if host.down:
                    return self._answer(503, {"error": "unavailable"})
                context_id = headers["x-cinatra-a2a-context-id"]
                if headers.get("x-cinatra-bridge-token") != BRIDGE_TOKEN or not headers[
                    "x-cinatra-run-token"
                ].startswith(f"token-of-{context_id}"):
                    return self._answer(403, {"error": "run_mismatch"})
                flow = headers["x-cinatra-flow-sha256"]
                if self.command == "PUT":
                    host.kept.append(text)
                    host.rows[context_id] = {"flow": flow, "task": headers["x-cinatra-a2a-task-id"], "text": text}
                    return self._answer(204)
                row = host.rows.pop(context_id, None)
                if row is None:
                    return self._answer(200, {"outcome": "none"})
                if row["flow"] != flow:
                    return self._answer(200, {"outcome": "changed"})
                return self._answer(200, {"outcome": "found", "conversation": row["text"]})

            do_PUT = do_POST = _handle

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def called(self, path: str) -> List[Tuple[Dict[str, str], Any]]:
        return [(headers, body) for at, headers, body in self.steps if at == path]


class Runtime:
    """The real service as a process."""

    def __init__(self, host: FakeHost, agents: Path, log: Path) -> None:
        self.host, self.agents, self.log = host, agents, log
        self.process: Optional[subprocess.Popen[bytes]] = None

    def start(self) -> None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        env = {
            **os.environ,
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "CINATRA_AGENTS_DIR": str(self.agents),
            "CINATRA_BASE_URL": self.host.url,
            "CINATRA_BRIDGE_TOKEN": BRIDGE_TOKEN,
            "CINATRA_CONTEXT_ATTEST_KEY": "attest-key-5989",
            "CINATRA_AGENT_STATE_DIR": str(self.agents.parent),
        }
        with self.log.open("ab") as out:
            self.process = subprocess.Popen([sys.executable, str(LOADER)], env=env, stdout=out, stderr=out)
        for _ in range(240):
            try:
                if httpx.get(f"{self.url}/agents/{VENDOR}/{SLUG}/.well-known/agent-card.json").status_code == 200:
                    return
            except httpx.TransportError:
                pass
            assert self.process.poll() is None, self.log.read_text()[-3000:]
            time.sleep(0.25)
        raise AssertionError(self.log.read_text()[-3000:])

    def stop(self) -> None:
        if self.process is not None:
            self.process.kill()
            self.process.wait()
            self.process = None

    def restart(self) -> None:
        self.stop()
        self.start()

    def send(self, context_id: str, text: str, *, answer: bool) -> Dict[str, Any]:
        token = f"token-of-{context_id}-{'answer' if answer else 'start'}"
        message: Dict[str, Any] = {
            "kind": "message",
            "role": "user",
            "messageId": str(uuid.uuid4()),
            "contextId": context_id,
            "parts": [{"kind": "text", "text": text}],
        }
        if answer:
            message["metadata"] = {CINATRA_ANSWER_MESSAGE_KEY: True, "__cinatra_run_token__": token}
        else:
            message["parts"][0]["text"] = json.dumps({**json.loads(text), "__cinatra_run_token__": token})
        response = httpx.post(
            f"{self.url}/agents/{VENDOR}/{SLUG}/",
            json={
                "jsonrpc": "2.0",
                "id": "1",
                "method": "message/send",
                "params": {
                    "message": message,
                    "configuration": {"blocking": True, "acceptedOutputModes": ["application/json"]},
                },
            },
            timeout=60,
        )
        assert response.status_code == 200, response.text
        return response.json()["result"]


def _string(title: str) -> Dict[str, str]:
    return {"title": title, "type": "string"}


def _api_node(name: str, data: Dict[str, str], inputs: List[str], headers: Dict[str, str]) -> Dict[str, Any]:
    return {
        "component_type": "ApiNode",
        "id": name,
        "name": name,
        "url": "{{CINATRA_BASE_URL}}/steps/" + name,
        "http_method": "POST",
        "headers": {"Content-Type": "application/json", **headers},
        "sensitive_headers": {"X-Sensitive": SENSITIVE_VALUE},
        "data": data,
        "inputs": [_string(title) for title in inputs],
        "outputs": [_string("answer")],
    }


def _flow(*, start_input: str = "topic", closing: str = "Closing.", headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """Start, a step with an answer of its own, a question, a step that uses that answer, a closing message, end."""
    chain = ["start", "before", "ask", "after", "closing", "end"]

    def data_edge(source: str, output: str, target: str, name: str) -> Dict[str, Any]:
        return {
            "component_type": "DataFlowEdge",
            "id": f"{source}-{output}-{target}",
            "name": f"{source}-{output}-{target}",
            "source_node": {"$component_ref": source},
            "source_output": output,
            "destination_node": {"$component_ref": target},
            "destination_input": name,
        }

    return {
        "agentspec_version": "26.1.0",
        "component_type": "Flow",
        "id": "restart-flow",
        "name": "restart-5989",
        "metadata": {"cinatra": {"packageName": f"@{VENDOR}/{SLUG}"}},
        "inputs": [_string(start_input)],
        "start_node": {"$component_ref": "start"},
        "nodes": [{"$component_ref": node} for node in chain],
        "control_flow_connections": [
            {
                "component_type": "ControlFlowEdge",
                "id": f"{a}-{b}",
                "name": f"{a}-{b}",
                "from_node": {"$component_ref": a},
                "to_node": {"$component_ref": b},
            }
            for a, b in zip(chain, chain[1:])
        ],
        "data_flow_connections": [
            data_edge("start", start_input, "before", "given"),
            data_edge("before", "answer", "after", "earlier"),
            data_edge("ask", "reply", "after", "reply"),
        ],
        "$referenced_components": {
            "start": {"component_type": "StartNode", "id": "start", "name": "start", "inputs": [_string(start_input)]},
            "before": _api_node("before", {"given": "{{given}}"}, ["given"], headers or {}),
            "ask": {"component_type": "InputMessageNode", "id": "ask", "name": "ask", "outputs": [_string("reply")]},
            "after": _api_node(
                "after", {"earlier": "{{earlier}}", "reply": "{{reply}}"}, ["earlier", "reply"], {}
            ),
            "closing": {"component_type": "OutputMessageNode", "id": "closing", "name": "closing", "message": closing},
            "end": {"component_type": "EndNode", "id": "end", "name": "end"},
        },
    }


def _install(agents: Path, flow: Dict[str, Any]) -> None:
    slug_dir = agents / VENDOR / SLUG
    (slug_dir / "cinatra").mkdir(parents=True, exist_ok=True)
    text = json.dumps(flow)
    (slug_dir / "cinatra" / "oas.json").write_text(text, encoding="utf-8")
    marker = {
        "packageName": f"@{VENDOR}/{SLUG}",
        "packageVersion": "1.0.0",
        "oasSha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "publishedAt": "2026-12-17T00:00:00+00:00",
    }
    (slug_dir / ".cinatra-published.json").write_text(json.dumps(marker), encoding="utf-8")


@pytest.fixture
def host() -> Iterator[FakeHost]:
    served = FakeHost()
    yield served
    served.server.shutdown()
    served.server.server_close()


@pytest.fixture
def runtime(host: FakeHost, tmp_path: Path) -> Iterator[Runtime]:
    service = Runtime(host, tmp_path / "agents", tmp_path / "runtime.log")
    yield service
    service.stop()


def _start_waiting_run(runtime: Runtime, **start: str) -> str:
    context_id = f"ctx-{uuid.uuid4()}"
    task = runtime.send(context_id, json.dumps(start or {"topic": "the topic"}), answer=False)
    assert task["status"]["state"] == "input-required", task
    return context_id


def _agent_parts(task: Dict[str, Any], kind: str) -> List[Any]:
    return [
        part[kind]
        for message in task.get("history", [])
        if message["role"] == "agent"
        for part in message["parts"]
        if part["kind"] == kind
    ]


def _assert_refused(task: Dict[str, Any], code: str) -> None:
    assert task["status"]["state"] == "failed", task
    assert {CINATRA_TASK_REFUSAL_SENTINEL: code} in _agent_parts(task, "data")


def test_a_restart_between_the_question_and_the_answer_goes_on_from_the_step_that_asked(
    host: FakeHost, runtime: Runtime
) -> None:
    _install(runtime.agents, _flow())
    runtime.start()
    context_id = _start_waiting_run(runtime)
    runtime.restart()
    task = runtime.send(context_id, "the reply", answer=True)

    assert task["status"]["state"] == "completed", task
    assert "Closing." in _agent_parts(task, "text")
    # No step before the question ran again; the step after it got the answer, the earlier step's result and the
    # sensitive header, which the kept text never holds.
    assert len(host.called("/steps/before")) == 1
    [(headers, body)] = host.called("/steps/after")
    assert body == {"earlier": STEP_ANSWER, "reply": "the reply"}
    assert headers["x-sensitive"] == SENSITIVE_VALUE
    # Kept only while the run waited, without a credential in it, and nothing of it in the service's output.
    assert host.rows == {}
    [kept] = host.kept
    assert STEP_ANSWER in kept
    output = runtime.log.read_text()
    for secret in (BRIDGE_TOKEN, "token-of-", SENSITIVE_VALUE, "attest-key-5989"):
        assert secret not in kept
        assert secret not in output
    assert STEP_ANSWER not in output


def test_a_question_that_shows_no_text_still_names_the_step_that_asked(host: FakeHost, runtime: Runtime) -> None:
    """The application ends a run of a publishing agent whose pause names no step (cinatra#4860)."""
    _install(runtime.agents, _flow())
    runtime.start()
    context_id = f"ctx-{uuid.uuid4()}"
    task = runtime.send(context_id, json.dumps({"topic": "the topic"}), answer=False)

    assert task["status"]["state"] == "input-required", task
    [message] = [message for message in task["history"] if message["role"] == "agent"]
    assert message["messageId"] == f"cinatra-gate-node-{task['id']}"
    assert message["parts"] == []
    signed = hmac.new(b"attest-key-5989", f"g1\n{context_id}\n{task['id']}\nask".encode(), hashlib.sha256)
    assert message["metadata"] == {
        "cinatra_gate_node": {"node": "ask", "attestation": f"g1:{signed.hexdigest()}"}
    }
    task = runtime.send(context_id, "the reply", answer=True)
    assert task["status"]["state"] == "completed", task
    assert [body["reply"] for _, body in host.called("/steps/after")] == ["the reply"]


def test_an_agent_installed_again_with_the_same_flow_goes_on_from_the_step_that_asked(
    host: FakeHost, runtime: Runtime
) -> None:
    def reload() -> Dict[str, Any]:
        response = httpx.post(
            f"{runtime.url}/.internal/reload-agents", headers={"X-Cinatra-Bridge-Token": BRIDGE_TOKEN}, timeout=60
        )
        assert response.status_code == 200, response.text
        return response.json()

    _install(runtime.agents, _flow())
    runtime.start()
    context_id = _start_waiting_run(runtime)
    shutil.rmtree(runtime.agents / VENDOR / SLUG)
    assert reload()["removed"] == [f"{VENDOR}/{SLUG}"]
    _install(runtime.agents, _flow())
    assert reload()["added"] == [f"{VENDOR}/{SLUG}"]
    task = runtime.send(context_id, "the reply", answer=True)
    assert task["status"]["state"] == "completed", task
    assert len(host.called("/steps/before")) == len(host.called("/steps/after")) == 1


def test_a_changed_flow_ends_the_run_with_its_own_reason(host: FakeHost, runtime: Runtime) -> None:
    _install(runtime.agents, _flow())
    runtime.start()
    context_id = _start_waiting_run(runtime)
    runtime.stop()
    _install(runtime.agents, _flow(closing="Another closing."))
    runtime.start()
    _assert_refused(runtime.send(context_id, "the reply", answer=True), FLOW_CHANGED)
    assert len(host.called("/steps/before")) == 1
    assert host.called("/steps/after") == []


@pytest.mark.parametrize(
    ("flow", "start", "why"),
    [
        (_flow(start_input="api_key"), {"api_key": "typed-key-5989"}, "credential_named_value"),
        (_flow(headers={"Authorization": "Bearer plain-header-5989"}), {"topic": "the topic"}, "auth_header"),
    ],
)
def test_a_conversation_with_a_credential_is_never_handed_over(
    host: FakeHost, runtime: Runtime, flow: Dict[str, Any], start: Dict[str, str], why: str
) -> None:
    _install(runtime.agents, flow)
    runtime.start()
    context_id = _start_waiting_run(runtime, **start)
    assert host.kept == []
    assert f"not kept ({why})" in runtime.log.read_text()
    runtime.restart()
    _assert_refused(runtime.send(context_id, "the reply", answer=True), CONVERSATION_UNKNOWN_REFUSAL)
    assert len(host.called("/steps/before")) == 1
    assert host.called("/steps/after") == []


def test_without_a_restart_the_run_goes_on_also_when_the_host_keeps_nothing(host: FakeHost, runtime: Runtime) -> None:
    _install(runtime.agents, _flow())
    runtime.start()
    first = _start_waiting_run(runtime)
    assert list(host.rows) == [first]
    assert runtime.send(first, "the reply", answer=True)["status"]["state"] == "completed"
    assert host.rows == {}  # taken by the answer, although this process knew the conversation
    host.down = True
    second = _start_waiting_run(runtime)
    assert runtime.send(second, "the reply", answer=True)["status"]["state"] == "completed"
    # The sensitive header is also there after a question without a restart.
    assert [headers.get("x-sensitive") for headers, _ in host.called("/steps/after")] == [SENSITIVE_VALUE] * 2


# What may be kept, on the parsed text alone: "Flow" and "ApiCallStep" are the types the flow's own definition has.
DEFINITION = {"Flow", "ApiCallStep"}


@pytest.mark.parametrize(
    ("state", "why"),
    [
        ({"inputs": {"topic": "x", "allocationToken": "a content hash", "api_key": ""}}, None),
        ({"input_output_key_values": {"start#$#$#$access_token": "x"}}, "credential_named_value"),
        ({"inputs": {"settings": [{"apiKey": "x"}]}}, "credential_named_value"),
        ({"messages": [{"content": '{"given": {"password": "x"}}'}]}, "credential_named_value"),
        ({"_component_type": "A2AAgentConversation"}, "waits_inside_another_agent"),
        ({"_component_type": "Flow", "steps": {"token": {"type": "string"}}}, None),
        ({"_component_type": "ApiCallStep", "json_body": {"mcp_server_url": "http://host/mcp", "token": "{{token}}"}}, None),
        ({"_component_type": "ApiCallStep", "json_body": {"token": "x"}}, "credential_named_value"),
        ({"_component_type": "ApiCallStep", "headers": {"X-Service-Key": "", "X-Api-Key": "x"}}, "auth_header"),
        ({"_component_type": "ApiCallStep", "cookies": {"session": "x"}}, "cookies"),
        ({"_component_type": "ApiCallStep", "url": "https://user:pass@example.org/"}, "url_credential"),
    ],
)
def test_what_may_be_kept(state: Dict[str, Any], why: Optional[str]) -> None:
    from waiting_conversation import _state_refusal

    assert _state_refusal({"_component_type": "FlowConversation", "state": state}, DEFINITION) == why


@pytest.mark.parametrize(
    ("nodes", "expected"),
    [
        ([{"component_type": "ApiNode", "id": "a", "sensitive_headers": {"X": "1"}}, {"component_type": "ApiNode", "id": "b"}],
         {"a": {"X": "1"}}),
        ([{"component_type": "RemoteTool", "id": "t", "sensitive_headers": {"X": "1"}}], None),
        ([{"component_type": "ApiNode", "id": "a", "sensitive_headers": {"X": "1"}}, {"component_type": "ApiNode", "id": "a"}], None),
    ],
)
def test_sensitive_headers_are_put_on_again_or_the_run_is_not_kept(nodes: List[Any], expected: Any) -> None:
    from types import SimpleNamespace

    from waiting_conversation import sensitive_headers_by_step

    flow = SimpleNamespace(_cinatra_executed_source={"declarationSource": json.dumps({"nodes": nodes})})
    assert sensitive_headers_by_step(flow, lambda text: text) == expected


def test_a_flow_step_that_calls_the_route_gets_no_bridge_token() -> None:
    # The paths whose calls from a flow get the token only as that route's own step (test_bridge_token.py); the kept
    # conversation has no such step.
    from agent_loader import _HOST_ROUTE_PATHS, _HOST_ROUTE_WRITTEN_URLS

    assert KEPT_PATH in _HOST_ROUTE_PATHS
    assert not any(KEPT_PATH in url for url in _HOST_ROUTE_WRITTEN_URLS)
