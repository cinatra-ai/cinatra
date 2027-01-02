"""cinatra#5989 — a run that waits at a question goes on from the step that asked when the flow runtime restarts before
the answer.

The runtime is the real service (`python agent_loader.py`) in a process of its own. It is stopped and started again
between the question and the answer; the host is a small HTTP server in the test that keeps the route's contract
(src/app/api/agents/waiting-conversation/route.ts) and records the calls of the flow's own steps.
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import hmac
import json
import os
import re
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

import regenerate_segment
import waiting_calls
from agent_loader import (
    CINATRA_ANSWER_MESSAGE_KEY,
    CINATRA_TASK_REFUSAL_SENTINEL,
    CONVERSATION_UNKNOWN_REFUSAL,
    _signed_ai_steps,
    _step_proof,
    _written_api_node_urls,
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


# --- cinatra#6469: a waiting step after each AI step ------------------------------------------------------------------
#
# The same real service. The application answers the AI steps and the question whether a step left waiting calls.

ATTEMPT = "attempt-6469"
RUN_TOKEN = "run-token-6469"
#: The headers of a signed identity, beside the step and its own signature.
SOURCE_BOUND = ("raw-source", "executed-source", "declaration-source", "execution-attempt", "step-call", "step-call-attestation",
                "publish-decision", "publish-decision-attestation")
BRIDGE = "/api/llm-bridge"
#: The application's own route (src/app/api/agents/waiting-calls/route.ts), which answers a POST only.
QUESTION = "/api/agents/waiting-calls"
#: A call of a step that is no AI step.
SAVE = "/api/agents/passthrough"
#: What a task says whose AI step left waiting calls.
REFUSED = [{CINATRA_TASK_REFUSAL_SENTINEL: waiting_calls.STEP_LEFT_WAITING_CALLS_REFUSAL}]


def _signed_as_the_application_reads_it(headers: Dict[str, str]) -> bool:
    """As verifySourceBoundRunStep (src/lib/agent-run-token.ts) reads the identity of a step."""
    written = re.fullmatch(r"s2:(0|[1-9][0-9]*):([0-9a-f]{64})", headers.get("x-cinatra-step-attestation", ""))
    context, step, attempt, *sources = [headers.get(f"x-cinatra-{name}", "") for name in (
        "a2a-context-id", "step-node", "execution-attempt", "raw-source", "executed-source", "declaration-source")]
    if not written or not all(0 < len(value) <= 512 for value in (context, step, attempt)) or not all(re.fullmatch("[0-9a-f]{64}", source) for source in sources):
        return False
    expiry, signature = written.groups()
    signed = "\n".join(["s2", context, step, attempt, *sources, expiry])

    def own(text: str) -> str:
        return hmac.new(b"attest-key-5989", text.encode(), hashlib.sha256).hexdigest()

    if not -60 <= int(expiry) - time.time() <= 600 or signature != own(signed):
        return False
    # Beside it: the visit of the step and the publish decision, each signed together with the value above.
    for name, version in (("step-call", "s4"), ("publish-decision", "s3")):
        value, proof = headers.get(f"x-cinatra-{name}"), headers.get(f"x-cinatra-{name}-attestation")
        beside = own("\n".join([version, context, step, attempt, *sources, value or "", signature, expiry]))
        if (value, proof) != (None, None) and (not value or len(value) > 512 or proof != f"{version}:{expiry}:{beside}"):
            return False
    return True


class Application:
    """Answers each AI step with a text that names it, and records every call. `answers`: what the question gets, in
    order, then `waiting: false`. What a call carries is checked in one test, `..._is_the_signed_identity_of_the_ai_step`."""

    def __init__(self) -> None:
        self.calls: List[Tuple[str, Dict[str, str], Any]] = []
        self.answers: List[Tuple[int, Any]] = []
        #: How long the answer to a question waits for a call SAVE, and whether one came in that time.
        self.hold_answer = 0.0
        self.saved_before_the_answer = False
        saved = threading.Event()
        application = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _handle(self) -> None:
                text = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
                # A header sent twice reads as the application reads it: both values, in one text.
                headers = {name.lower(): ", ".join(self.headers.get_all(name) or []) for name in self.headers}
                if self.path in (BRIDGE, QUESTION, SAVE):
                    application.calls.append((self.path, headers, json.loads(text) if self.path == BRIDGE else text))
                status, body = 204, None
                if self.path == BRIDGE:
                    status, body = 200, {"text": f"text of {headers.get('x-cinatra-step-node', 'a step')}"}
                elif self.path == QUESTION:
                    application.saved_before_the_answer |= saved.wait(application.hold_answer)
                    status, body = application.answers.pop(0) if application.answers else (200, {"waiting": False})
                elif self.path == SAVE:
                    saved.set()
                    status, body = 200, {}
                data = b"" if body is None else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_POST = _handle

            def do_PUT(self) -> None:
                if self.path in (BRIDGE, QUESTION):
                    self.send_error(405)
                else:
                    self._handle()

        self.server = ThreadingHTTPServer(("localhost", 0), Handler)
        self.url = f"http://localhost:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def order(self) -> List[Tuple[str, str]]:
        """What was called, in order: the AI step's call or the question after it, and the step it was for, or a call SAVE."""
        return [("save", "") if path == SAVE else ("ai" if path == BRIDGE else "question", headers["x-cinatra-step-node"])
                for path, headers, _ in self.calls]


@pytest.fixture
def application() -> Iterator[Application]:
    served = Application()
    yield served
    served.server.shutdown()
    served.server.server_close()
    assert served.answers == []  # Each answer a test wrote was given.
    # Every question, a repeated one too, has the bridge token, no body and the signed identity of the AI step called
    # before it. That call is signed too, its visit included.
    called: Dict[str, str] = {}
    for path, headers, body in served.calls:
        if path == BRIDGE:
            called = headers
        elif path == QUESTION:
            for call in (called, headers):
                assert call["x-cinatra-bridge-token"] == BRIDGE_TOKEN and _signed_as_the_application_reads_it(call), call
            assert called["x-cinatra-step-call"] and called["x-cinatra-step-call-attestation"]
            assert (body, headers["content-length"], headers.get("transfer-encoding")) == ("", "0", None)
            for name in ("a2a-context-id", "step-node", "execution-attempt", "raw-source", "executed-source", "declaration-source"):
                assert headers[f"x-cinatra-{name}"] == called[f"x-cinatra-{name}"], name


@pytest.fixture
def ai_runtime(application: Application, tmp_path: Path) -> Iterator[Runtime]:
    service = Runtime(application, tmp_path / "agents", tmp_path / "runtime.log")  # type: ignore[arg-type]
    yield service
    service.stop()


# --- made-up flows ---------------------------------------------------------------------------------------------------


def _text(title: str) -> Dict[str, str]:
    return {"title": title, "type": "string"}


def _ref(node: str) -> Dict[str, str]:
    return {"$component_ref": node}


def _edge(a: str, b: str, branch: Optional[str] = None) -> Dict[str, Any]:
    return {"component_type": "ControlFlowEdge", "name": f"{a}>{b}", "from_node": _ref(a), "from_branch": branch, "to_node": _ref(b)}


def _data(a: str, out: str, b: str, name: str) -> Dict[str, Any]:
    return {"component_type": "DataFlowEdge", "name": f"{a}.{out}>{b}.{name}", "source_node": _ref(a), "source_output": out,
            "destination_node": _ref(b), "destination_input": name}


def _ai_step(name: str) -> Dict[str, Any]:
    return {"component_type": "ApiNode", "id": name, "name": name, "url": "{{CINATRA_BASE_URL}}" + BRIDGE, "http_method": "POST",
            "data": {"user": "{{given}}"}, "inputs": [_text("given")], "outputs": [_text("text")]}


def _ai_flow(middle: Dict[str, Dict[str, Any]], data: List[Dict[str, Any]], last: str, fid: str = "made-up-6469", prefix: str = "") -> Dict[str, Any]:
    """start -> <middle, in order> -> end; the end reads `text` of `last`."""
    start, end = prefix + "start", prefix + "end"
    chain = [start, *middle, end]
    return {
        "agentspec_version": "26.1.0", "component_type": "Flow", "id": fid, "name": fid,
        "metadata": {"cinatra": {"packageName": f"@{VENDOR}/{SLUG}"}},
        "inputs": [_text("topic")], "outputs": [_text("text")], "start_node": _ref(start),
        "nodes": [_ref(node) for node in chain],
        "control_flow_connections": [_edge(a, b) for a, b in zip(chain, chain[1:])],
        "data_flow_connections": [*data, _data(last, "text", end, "text")],
        "$referenced_components": {
            start: {"component_type": "StartNode", "id": start, "name": start, "inputs": [_text("topic")]},
            **middle,
            end: {"component_type": "EndNode", "id": end, "name": end, "outputs": [_text("text")]},
        },
    }


def _two_ai_steps() -> Dict[str, Any]:
    return _ai_flow({"draft": _ai_step("draft"), "polish": _ai_step("polish")},
                 [_data("start", "topic", "draft", "given"), _data("draft", "text", "polish", "given")], "polish")


def _with_a_question() -> Dict[str, Any]:
    ask = {"component_type": "InputMessageNode", "id": "ask", "name": "ask", "outputs": [_text("reply")]}
    return _ai_flow({"draft": _ai_step("draft"), "ask": ask, "polish": _ai_step("polish")},
                 [_data("start", "topic", "draft", "given"), _data("ask", "reply", "polish", "given")], "polish")


def _nested(kind: str) -> Dict[str, Any]:
    """A flow whose step `child` runs a flow with one AI step."""
    inner = _ai_flow({"inner_ai": _ai_step("inner_ai")}, [_data("inner_start", "topic", "inner_ai", "given")], "inner_ai", "inner", "inner_")
    child: Dict[str, Any] = {"component_type": kind, "id": "child", "name": "child", "inputs": [_text("topic")], "outputs": [_text("text")]}
    held: Any = [_ref("inner")] if "ParallelFlow" in kind else _ref("inner")
    key = {"ParallelFlowNode": "subflows", "ExtendedParallelFlowNode": "flows", "ExtendedMapNode": "flow", "ExtendedParallelMapNode": "flow"}
    child[key.get(kind, "subflow")] = held
    outer = _ai_flow({"child": child}, [_data("start", "topic", "child", "topic")], "child")
    outer["$referenced_components"]["inner"] = {k: v for k, v in inner.items() if k not in ("agentspec_version", "metadata")}
    return outer


def _binding(ai_runtime: Runtime) -> Dict[str, str]:
    answer = httpx.get(f"{ai_runtime.url}/.internal/composed-oas/{VENDOR}/{SLUG}", headers={"X-Cinatra-Bridge-Token": BRIDGE_TOKEN})
    return answer.json()["selectedSourceBinding"]


def _send(ai_runtime: Runtime, context_id: str, text: str, metadata: Dict[str, Any], method: str = "message/send") -> httpx.Response:
    message = {"kind": "message", "role": "user", "messageId": str(uuid.uuid4()), "contextId": context_id,
               "parts": [{"kind": "text", "text": text}], "metadata": {"__cinatra_run_token__": RUN_TOKEN, **metadata}}
    return httpx.post(f"{ai_runtime.url}/agents/{VENDOR}/{SLUG}/", timeout=60, json={
        "jsonrpc": "2.0", "id": "1", "method": method,
        "params": {"message": message, "configuration": {"blocking": True, "acceptedOutputModes": ["application/json"]}}})


def _start(ai_runtime: Runtime, context_id: str = "ctx-6469", attempt: Optional[str] = ATTEMPT) -> Dict[str, Any]:
    named = {} if attempt is None else {"__cinatra_execution_attempt__": attempt}
    return _send(ai_runtime, context_id, json.dumps({"topic": "the topic"}), named).json()["result"]


# --- runs of the real service ----------------------------------------------------------------------------------------


def test_a_flow_that_asks_nobody_runs_to_its_end_and_each_ai_step_is_asked_about(application: Application, ai_runtime: Runtime) -> None:
    _install(ai_runtime.agents, _two_ai_steps())
    ai_runtime.start()
    task = _start(ai_runtime)
    assert task["status"]["state"] == "completed", task
    assert application.order() == [("ai", "draft"), ("question", "draft"), ("ai", "polish"), ("question", "polish")]
    # What the person and the application see is what the flow itself said: its output, and no message of the added steps.
    assert _agent_parts(task, "text") == []
    assert len([message for message in task["history"] if message["role"] == "agent"]) == 1
    [outputs] = _agent_parts(task, "data")
    assert outputs["__cinatra_endnode_outputs__"] == {"text": "text of polish"}
    assert [body["user"] for path, _, body in application.calls if path == BRIDGE] == ["the topic", "text of draft"]


def test_the_question_is_the_signed_identity_of_the_ai_step(application: Application, ai_runtime: Runtime) -> None:
    _install(ai_runtime.agents, _two_ai_steps())
    ai_runtime.start()
    _start(ai_runtime)
    calls = application.calls
    assert [path for path, _, _ in calls] == [BRIDGE, QUESTION] * 2
    # The package on disk and the document the runtime gives the application.
    binding = _binding(ai_runtime)
    sources = [hashlib.sha256((ai_runtime.agents / VENDOR / SLUG / "cinatra" / "oas.json").read_bytes()).hexdigest(),
               binding["executedSourceSha256"], hashlib.sha256(binding["declarationSource"].encode()).hexdigest()]
    for step, pair in (("draft", calls[:2]), ("polish", calls[2:])):
        for _, headers, _ in pair:
            assert headers["x-cinatra-bridge-token"] == BRIDGE_TOKEN
            assert [headers[f"x-cinatra-{name}"] for name in (
                "a2a-context-id", "step-node", "execution-attempt", "raw-source", "executed-source", "declaration-source",
            )] == ["ctx-6469", step, ATTEMPT, *sources]
            assert _signed_as_the_application_reads_it(headers)
        (_, call, _), (_, question, body) = pair
        assert call["x-cinatra-run-token"] == RUN_TOKEN
        assert call["x-cinatra-step-call"] and call["x-cinatra-step-call-attestation"]  # Their signature is read above.
        assert (body, question["content-length"], question.get("transfer-encoding")) == ("", "0", None)


def test_a_flow_with_a_question_stops_at_its_own_question_only_and_goes_on_with_the_answer(application: Application, ai_runtime: Runtime) -> None:
    doc = _with_a_question()
    doc["control_flow_connections"][1]["from_branch"] = "next"
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    task = _start(ai_runtime)
    assert task["status"]["state"] == "input-required", task
    [claim] = [m["metadata"]["cinatra_gate_node"] for m in task["history"] if "cinatra_gate_node" in (m.get("metadata") or {})]
    assert claim["node"] == "ask"
    task = _send(ai_runtime, "ctx-6469", "yes", {"__cinatra_answer__": True, "__cinatra_execution_attempt__": "attempt-resumed"}).json()["result"]
    assert task["status"]["state"] == "completed", task
    assert application.order() == [("ai", "draft"), ("question", "draft"), ("ai", "polish"), ("question", "polish")]
    assert [headers["x-cinatra-execution-attempt"] for _, headers, _ in application.calls] == [ATTEMPT] * 2 + ["attempt-resumed"] * 2
    assert [body["user"] for path, _, body in application.calls if path == BRIDGE] == ["the topic", "yes"]


@pytest.mark.parametrize("left", [None, 1, 2], ids=["no step left a call", "the step left one", "the filing step left one"])
def test_a_step_that_is_run_again_with_the_step_that_files_its_answer_is_asked_about_too(
    application: Application, ai_runtime: Runtime, left: Optional[int]
) -> None:
    """Both are AI steps here: each keeps the waiting step behind it. The step after them does not run again."""
    _install(ai_runtime.agents, _ai_flow(
        {name: _ai_step(name) for name in ("draft", "polish", "title")},
        [_data("start", "topic", "draft", "given"), _data("draft", "text", "polish", "given"), _data("polish", "text", "title", "given")],
        "title"))
    ai_runtime.start()
    _start(ai_runtime)
    mounted = application.calls[0][1]["x-cinatra-raw-source"]
    application.calls.clear()
    application.answers = [] if left is None else [(200, {"waiting": step == left}) for step in range(1, left + 1)]
    kept = {"draft": json.dumps({"given": "the topic"}), "polish": "{}"}
    request = {"step": "draft", "artifactNode": "polish", "noteInput": "given", "noteStartOutput": "topic", "flowSha256": mounted,
               "snapshots": [{"node": n, "inputs_json": t, "sha256": hashlib.sha256(t.encode()).hexdigest()} for n, t in kept.items()]}
    task = _send(ai_runtime, "ctx-again", json.dumps({"topic": "shorter"}),
                 {"__cinatra_execution_attempt__": "attempt-again", regenerate_segment.REGENERATE_SEGMENT_METADATA_KEY: request}).json()["result"]
    assert task["status"]["state"] == ("completed" if left is None else "failed"), task
    if left is not None:
        assert _agent_parts(task, "data") == REFUSED
    asked = left or 2
    assert application.order() == [("ai", "draft"), ("question", "draft"), ("ai", "polish"), ("question", "polish")][: 2 * asked]
    assert [body["user"] for path, _, body in application.calls if path == BRIDGE] == ["shorter", "text of draft"][:asked]
    assert {(headers["x-cinatra-a2a-context-id"], headers["x-cinatra-execution-attempt"]) for _, headers, _ in application.calls} == {("ctx-again", "attempt-again")}


@pytest.mark.parametrize("waits, metadata", [
    (False, {}), (True, {}), (False, {"example": {"component_type": "widget", "id": "cinatra_waiting_calls__draft"}}),
], ids=["no call waits", "a call waits", "data that looks like the added step"])
def test_a_step_that_is_run_again_alone_is_asked_about_too(
    application: Application, ai_runtime: Runtime, waits: bool, metadata: Dict[str, Any]
) -> None:
    doc = _two_ai_steps()
    doc["$referenced_components"]["draft"]["metadata"] = metadata
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    _start(ai_runtime)
    mounted = application.calls[0][1]["x-cinatra-raw-source"]
    application.calls.clear()
    application.answers = [(200, {"waiting": waits})]
    kept = json.dumps({"given": "the topic"})
    request = {"step": "draft", "artifactNode": "draft", "noteInput": "given", "noteStartOutput": "topic", "flowSha256": mounted,
               "snapshots": [{"node": "draft", "inputs_json": kept, "sha256": hashlib.sha256(kept.encode()).hexdigest()}]}
    task = _send(ai_runtime, "ctx-again", json.dumps({"topic": "shorter"}),
                 {"__cinatra_execution_attempt__": "attempt-again", regenerate_segment.REGENERATE_SEGMENT_METADATA_KEY: request}).json()["result"]
    assert task["status"]["state"] == ("failed" if waits else "completed"), task
    assert application.order() == [("ai", "draft"), ("question", "draft")]
    assert application.calls[0][2]["user"] == "shorter"
    assert {(headers["x-cinatra-a2a-context-id"], headers["x-cinatra-execution-attempt"]) for _, headers, _ in application.calls} == {("ctx-again", "attempt-again")}
    if waits:
        assert _agent_parts(task, "data") == REFUSED


@pytest.mark.parametrize("step", [1, 2])
def test_a_step_that_left_calls_ends_the_task_with_its_code_and_nothing_runs_after_it(application: Application, ai_runtime: Runtime, step: int) -> None:
    _install(ai_runtime.agents, _two_ai_steps())
    ai_runtime.start()
    application.answers = [(200, {"waiting": False})] * (step - 1) + [(200, {"waiting": True})]
    task = _start(ai_runtime)
    assert task["status"]["state"] == "failed", task
    assert _agent_parts(task, "data") == REFUSED
    assert application.order() == [("ai", "draft"), ("question", "draft"), ("ai", "polish"), ("question", "polish")][: 2 * step]


@pytest.mark.parametrize(("answer", "state", "saved"), [
    ((200, {"waiting": False}), "completed", 1), ((200, {"waiting": True}), "failed", 0), ((403, {"error": "run_not_running"}), "failed", 0),
])
def test_a_call_behind_an_ai_step_is_made_only_after_the_answer_no(application: Application, ai_runtime: Runtime, answer: Any, state: str, saved: int) -> None:
    save = {"component_type": "ApiNode", "id": "save", "name": "save", "url": "{{CINATRA_BASE_URL}}" + SAVE, "http_method": "POST", "data": {}}
    doc = _ai_flow({"draft": _ai_step("draft"), "save": save}, [_data("start", "topic", "draft", "given")], "draft")
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    application.answers, application.hold_answer = [answer], 1.0
    assert _start(ai_runtime)["status"]["state"] == state
    assert not application.saved_before_the_answer
    assert application.order() == [("ai", "draft"), ("question", "draft"), *[("save", "")] * saved]


@pytest.mark.parametrize("waits", [False, True])
def test_an_answer_after_two_failures_of_the_application_counts(application: Application, ai_runtime: Runtime, waits: bool) -> None:
    _install(ai_runtime.agents, _two_ai_steps())
    ai_runtime.start()
    application.answers = [(500, {"error": "unavailable"}), (503, None), (200, {"waiting": waits})]
    task = _start(ai_runtime)
    asked = [("ai", "draft"), *[("question", "draft")] * 3]
    if waits:
        assert (task["status"]["state"], _agent_parts(task, "data")) == ("failed", REFUSED), task
        assert application.order() == asked
    else:
        assert task["status"]["state"] == "completed", task
        assert application.order() == [*asked, ("ai", "polish"), ("question", "polish")]


@pytest.mark.parametrize(
    ("answers", "asked"),
    [
        ([(500, {"error": "unavailable"})] * 3, 3),
        ([(503, {"waiting": False})] * 3, 3),
        ([(403, {"error": "run_not_running"})], 1),
        ([(403, {"waiting": False})], 1),
        ([(404, None)], 1),
        ([(200, {"waiting": 0})], 1),
        ([(200, {})], 1),
        ([(200, None)], 1),
        ([(200, {"waiting": "no"})], 1),
        ([(200, [False])], 1),
        ([(204, None)], 1),
    ],
)
def test_the_run_does_not_go_on_without_an_answer(application: Application, ai_runtime: Runtime, answers: List[Any], asked: int) -> None:
    _install(ai_runtime.agents, _two_ai_steps())
    ai_runtime.start()
    application.answers = list(answers)
    task = _start(ai_runtime)
    assert task["status"]["state"] == "failed", task
    assert _agent_parts(task, "data") == []
    assert application.order() == [("ai", "draft"), *[("question", "draft")] * asked]


def test_a_task_that_names_no_attempt_runs_as_before(application: Application, ai_runtime: Runtime) -> None:
    """Its AI steps carry no signed identity, and the application records a waiting call under one only."""
    _install(ai_runtime.agents, _two_ai_steps())
    ai_runtime.start()
    assert _start(ai_runtime, attempt=None)["status"]["state"] == "completed"
    assert [path for path, _, _ in application.calls] == [BRIDGE, BRIDGE]
    assert not [name for _, headers, _ in application.calls for name in (*SOURCE_BOUND, "step-node", "step-attestation") if f"x-cinatra-{name}" in headers]


@pytest.mark.parametrize("waits", [False, True])
@pytest.mark.parametrize("held", ["a Flow by its name", "an ExtendedFlow by its name", "a Flow in place"])
def test_a_flow_inside_a_flow_is_asked_about_too(application: Application, ai_runtime: Runtime, held: str, waits: bool) -> None:
    doc = _nested("FlowNode")
    refs = doc["$referenced_components"]
    if held == "an ExtendedFlow by its name":
        refs["inner"]["component_type"] = "ExtendedFlow"
    elif held == "a Flow in place":
        refs["child"]["subflow"] = refs.pop("inner")
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    application.answers = [(200, {"waiting": waits})]
    task = _start(ai_runtime)
    assert task["status"]["state"] == ("failed" if waits else "completed"), task
    assert application.order() == [("ai", "inner_ai"), ("question", "inner_ai")]
    if waits:
        assert _agent_parts(task, "data") == REFUSED


@pytest.mark.parametrize("waits", [False, True])
def test_a_step_behind_a_flow_inside_the_flow_runs_only_when_that_flow_left_no_call(application: Application, ai_runtime: Runtime, waits: bool) -> None:
    """The composed form: the AI step of a sub-agent, and an AI step of the agent itself behind the sub-agent."""
    nested = _nested("FlowNode")["$referenced_components"]
    doc = _ai_flow({"child": nested["child"], "after": _ai_step("after")},
                   [_data("start", "topic", "child", "topic"), _data("child", "text", "after", "given")], "after")
    doc["$referenced_components"]["inner"] = nested["inner"]
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    application.answers = [(200, {"waiting": waits})]
    task = _start(ai_runtime)
    inner = [("ai", "inner_ai"), ("question", "inner_ai")]
    if waits:
        assert (task["status"]["state"], _agent_parts(task, "data")) == ("failed", REFUSED), task
        assert application.order() == inner
    else:
        assert task["status"]["state"] == "completed", task
        assert application.order() == [*inner, ("ai", "after"), ("question", "after")]


@pytest.mark.parametrize("waits", [False, True])
def test_an_ai_step_whose_name_is_not_its_id_is_asked_about_under_its_id(application: Application, ai_runtime: Runtime, waits: bool) -> None:
    doc = _two_ai_steps()
    for name in ("draft", "polish"):
        doc["$referenced_components"][name]["id"] = f"{name}-id"
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    application.answers = [(200, {"waiting": False}), (200, {"waiting": waits})]
    task = _start(ai_runtime)
    assert application.order() == [("ai", "draft-id"), ("question", "draft-id"), ("ai", "polish-id"), ("question", "polish-id")]
    assert task["status"]["state"] == ("failed" if waits else "completed"), task
    if waits:
        assert _agent_parts(task, "data") == REFUSED


@pytest.mark.parametrize("waits", [False, True])
def test_an_optional_ai_step_is_asked_about_and_its_wrapper_does_not_tolerate_a_waiting_call(application: Application, ai_runtime: Runtime, waits: bool) -> None:
    doc = _two_ai_steps()
    doc["$referenced_components"]["draft"]["metadata"] = {
        "cinatra": {"riskClass": "read_only", "optional": {"tolerates": ["could_not_run"], "defaults": {"text": "nothing"}}}}
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    wrapper = json.loads(_bound(ai_runtime))["$referenced_components"]["cinatra_optional_draft"]
    assert wrapper["component_type"] == "PluginCatchExceptionNode"
    assert [node["$component_ref"] for node in wrapper["flow"]["nodes"]][1:3] == ["draft", "cinatra_waiting_calls__draft"]
    application.answers = [(200, {"waiting": waits})]
    task = _start(ai_runtime)
    assert task["status"]["state"] == ("failed" if waits else "completed"), (task, ai_runtime.log.read_text()[-3000:])
    assert application.order() == [("ai", "draft"), ("question", "draft"), ("ai", "polish"), ("question", "polish")][: 2 if waits else 4]
    assert [body["user"] for path, _, body in application.calls if path == BRIDGE] == ["the topic", "text of draft"][: 1 if waits else 2]
    if waits:
        assert _agent_parts(task, "data") == REFUSED


def test_an_ai_step_that_two_flows_share_is_asked_about_in_both(application: Application, ai_runtime: Runtime) -> None:
    doc = _nested("FlowNode")
    refs = doc["$referenced_components"]
    shared = refs["inner"]["$referenced_components"].pop("inner_ai")
    refs["inner_ai"] = shared
    doc["nodes"].insert(1, _ref("inner_ai"))
    doc["control_flow_connections"][0] = _edge("start", "inner_ai")
    doc["control_flow_connections"].append(_edge("inner_ai", "child"))
    doc["data_flow_connections"].append(_data("start", "topic", "inner_ai", "given"))
    _, placed = _placed(doc)
    assert json.dumps(placed).count('"id": "cinatra_waiting_calls__inner_ai"') == 1
    _install(ai_runtime.agents, doc)
    ai_runtime.start()
    task = _start(ai_runtime)
    assert task["status"]["state"] == "completed", task
    assert application.order() == [("ai", "inner_ai"), ("question", "inner_ai")] * 2
    assert len({headers["x-cinatra-step-call"] for path, headers, _ in application.calls if path == BRIDGE}) == 2


_OTHER_FORMS = [
    "in place", "twice in place", "in place in an edge", "by another name", "by a second name too", "listed twice",
    "in the table of another component", "beside a name in the list", "beside a name in an edge", "by a bare name in the list", "by a bare name in an edge",
    "by a name of its name in an edge", "by its id in an edge",
    "in an edge only",
]


def _in_another_form(form: str) -> Dict[str, Any]:
    """A flow in a flow with the one AI step `inner_ai`, written in a form that is not supported."""
    doc = _nested("FlowNode")
    inner = doc["$referenced_components"]["inner"]
    table, nodes, leaving = inner["$referenced_components"], inner["nodes"], inner["control_flow_connections"][1]
    step = table["inner_ai"]
    if form in ("in place", "twice in place"):
        nodes[1:2] = [table.pop("inner_ai"), copy.deepcopy(step)][: 2 if form.startswith("twice") else 1]
    elif form == "in place in an edge":
        leaving["from_node"] = copy.deepcopy(step)
    elif form in ("by another name", "by a second name too"):
        table["other_name"] = _ref("inner_ai")
        nodes[1:2] = [_ref("inner_ai"), _ref("other_name")][0 if form.endswith("too") else 1 :]
    elif form == "listed twice":
        nodes.insert(2, _ref("inner_ai"))
    elif form == "in the table of another component":
        doc["$referenced_components"]["child"]["$referenced_components"] = {"inner_ai": table.pop("inner_ai")}
    elif form == "beside a name in the list":
        nodes[1] = {**_ref("inner_ai"), "$referenced_components": {"inner_ai": table.pop("inner_ai")}}
    elif form == "beside a name in an edge":
        leaving["from_node"] = {**_ref("inner_ai"), "$referenced_components": {"other": {**step, "id": "other"}}}
    elif form == "by a bare name in the list":
        nodes[1] = "inner_ai"
    elif form == "by a bare name in an edge":
        leaving["from_node"] = "inner_ai"
    elif form == "by a name of its name in an edge":
        table["other_name"] = _ref("inner_ai")
        leaving["from_node"] = _ref("other_name")
    elif form == "by its id in an edge":  # every other place uses its name
        table["named"], nodes[1] = table.pop("inner_ai"), _ref("named")
        inner["control_flow_connections"][0]["to_node"] = _ref("named")
        inner["data_flow_connections"] = [_data("inner_start", "topic", "named", "given"), _data("named", "text", "inner_end", "text")]
    else:
        assert form == "in an edge only"
        del nodes[1]
    return doc


def _bound(ai_runtime: Runtime) -> str:
    """The document the runtime runs, as the application gets it."""
    return _binding(ai_runtime)["declarationSource"]


def test_a_second_load_of_the_same_flow_gives_the_application_the_same_document(application: Application, ai_runtime: Runtime) -> None:
    """The application reads from this document whether the agent changed (review-waiver-store.ts readAgentFlowDigest)."""
    _install(ai_runtime.agents, _with_a_question())
    ai_runtime.start()
    first = _bound(ai_runtime)
    assert first.count('"id": "cinatra_waiting_calls__') == 2
    ai_runtime.restart()
    assert _bound(ai_runtime) == first
    assert httpx.post(f"{ai_runtime.url}/.internal/reload-agents", headers={"X-Cinatra-Bridge-Token": BRIDGE_TOKEN}, timeout=60).status_code == 200
    assert _bound(ai_runtime) == first


@pytest.mark.parametrize(("kind", "said"), [
    ("MapNode", "AI_STEP_IN_MAP_STEP: the AI step 'inner_ai' runs inside the map step 'child'"),
    ("ParallelMapNode", "AI_STEP_IN_MAP_STEP: the AI step 'inner_ai' runs inside the map step 'child'"),
    ("ParallelFlowNode", "AI_STEP_IN_PARALLEL_STEP: the AI step 'inner_ai' runs inside the parallel step 'child'"),
    ("an AI step in place", "AI_STEP_NOT_BY_ONE_NAME: the AI step 'inner_ai' of the flow 'inner' is written in a form that is not supported"),
    ("a reserved name beside the name of an optional step", "RESERVED_NODE_ID: the name 'cinatra_waiting_calls__own' begins with 'cinatra_waiting_calls'"),
    ("a reserved id at the name of an optional step", "RESERVED_NODE_ID: the name 'cinatra_waiting_calls__draft' begins with 'cinatra_waiting_calls'"),
    ("something beside the name of an optional step", "AI_STEP_NOT_BY_ONE_NAME: the AI step 'draft' of the flow 'made-up-6469' is written in a form that is not supported"),
    ("a branch the AI step does not have", "does not have a branch named `failure` in its branches"),
])
def test_an_agent_that_is_refused_fails_alone(application: Application, ai_runtime: Runtime, kind: str, said: str) -> None:
    """And the report of a reload, which the application shows at an installation and at the start of a run, says why.
    The last one is a refusal of the runtime library itself, which the added steps do not take away. What stands at the
    name of an optional step is refused as the package wrote it, before another pass takes it away."""
    _install(ai_runtime.agents, _two_ai_steps())
    beside = ai_runtime.agents / VENDOR / "beside-6469"
    (ai_runtime.agents / VENDOR / SLUG).rename(beside)
    refused = _nested(kind) if kind.endswith("Node") else _two_ai_steps()
    if kind == "a branch the AI step does not have":
        refused["control_flow_connections"][1]["from_branch"] = "failure"
    elif kind == "an AI step in place":
        refused = _in_another_form("in place")
    elif kind.endswith("the name of an optional step"):
        own = {"component_type": "InputMessageNode", "id": "cinatra_waiting_calls__own", "name": "own", "outputs": [_text("own")]}
        refused["nodes"][1].update({
            "a reserved name beside the name of an optional step": {"$referenced_components": {"own": own}},
            "a reserved id at the name of an optional step": {"id": "cinatra_waiting_calls__draft"},
            "something beside the name of an optional step": {"extra": 1},
        }[kind])
        refused["$referenced_components"]["draft"]["metadata"] = {
            "cinatra": {"riskClass": "read_only", "optional": {"tolerates": ["could_not_run"], "defaults": {"text": "nothing"}}}}
    _install(ai_runtime.agents, refused)
    (ai_runtime.agents / VENDOR / SLUG).rename(ai_runtime.agents / VENDOR / "refused-6469")
    _install(ai_runtime.agents, _two_ai_steps())
    for slug, doc in (("beside-6469", _two_ai_steps()), ("refused-6469", refused)):
        doc["metadata"]["cinatra"]["packageName"] = f"@{VENDOR}/{slug}"
        place = ai_runtime.agents / VENDOR / slug
        text = json.dumps(doc)
        (place / "cinatra" / "oas.json").write_text(text, encoding="utf-8")
        marker = json.loads((place / ".cinatra-published.json").read_text(encoding="utf-8"))
        marker.update(packageName=f"@{VENDOR}/{slug}", oasSha256=hashlib.sha256(text.encode()).hexdigest())
        (place / ".cinatra-published.json").write_text(json.dumps(marker), encoding="utf-8")
    ai_runtime.start()
    health = httpx.get(f"{ai_runtime.url}/.health").json()
    assert (health["agents"], health["failed"], health["failed_agents"]) == (2, 1, [f"{VENDOR}/refused-6469"]), health
    report = httpx.post(f"{ai_runtime.url}/.internal/reload-agents", headers={"X-Cinatra-Bridge-Token": BRIDGE_TOKEN}, timeout=60).json()
    [failed] = report["failed"]
    assert failed["label"] == f"{VENDOR}/refused-6469"
    assert said in failed["error"]
    assert httpx.get(f"{ai_runtime.url}/agents/{VENDOR}/refused-6469/.well-known/agent-card.json").status_code == 404
    assert httpx.get(f"{ai_runtime.url}/agents/{VENDOR}/beside-6469/.well-known/agent-card.json").status_code == 200
    assert _start(ai_runtime)["status"]["state"] == "completed"


# --- where the steps are placed --------------------------------------------------------------------------------------


def _placed(doc: Dict[str, Any]) -> Tuple[List[str], Dict[str, Any]]:
    doc = copy.deepcopy(doc)
    return waiting_calls.insert_waiting_steps(doc, "vendor/made-up", _signed_ai_steps(doc)), doc


def _edges(doc: Dict[str, Any]) -> List[Tuple[str, str, Optional[str]]]:
    return sorted((e["from_node"]["$component_ref"], e["to_node"]["$component_ref"], e.get("from_branch")) for e in (
        doc["$referenced_components"][written["$component_ref"]] if "$component_ref" in written else written for written in doc["control_flow_connections"]))


def test_each_ai_step_leads_only_to_its_own_waiting_step_and_the_data_edges_stay() -> None:
    authored = _with_a_question()
    authored["control_flow_connections"][1]["from_branch"] = "next"  # the one branch of both steps
    authored["data_flow_connections"][0]["from_node"] = _ref("draft")  # a field of the other kind of edge
    authored["control_flow_connections"][0]["source_node"] = "draft"
    authored["$referenced_components"]["leaves draft"] = authored["control_flow_connections"][1]  # an edge by its name
    authored["control_flow_connections"][1] = _ref("leaves draft")
    steps, doc = _placed(authored)
    after_draft, after_polish = "cinatra_waiting_calls__draft", "cinatra_waiting_calls__polish"
    assert steps == ["draft", "polish"]
    assert [n["$component_ref"] for n in doc["nodes"]] == ["start", "draft", after_draft, "ask", "polish", after_polish, "end"]
    assert _edges(doc) == sorted([("start", "draft", None), ("draft", after_draft, None), (after_draft, "ask", "next"), ("ask", "polish", None),
                                  ("polish", after_polish, None), (after_polish, "end", None)])
    assert doc["data_flow_connections"] == authored["data_flow_connections"]
    added = [doc["$referenced_components"][name] for name in (after_draft, after_polish)]
    assert [(step["component_type"], step["id"]) for step in added] == [("InputMessageNode", after_draft), ("InputMessageNode", after_polish)]


@pytest.mark.parametrize("url", [
    "{{CINATRA_BASE_URL}}/api/agents/passthrough", "https://example.test/pages/api/llm-bridge", "https://example.test/?next=/api/llm-bridge",
])
def test_a_flow_without_an_ai_step_is_not_changed_and_may_run_its_calls_in_a_map_step(url: str) -> None:
    for authored, steps in ((_with_a_question(), ("draft", "polish")), (_nested("MapNode"), ("inner_ai",))):
        for name in steps:
            refs = authored["$referenced_components"]
            refs.get(name, refs.get("inner", {}).get("$referenced_components", {}).get(name))["url"] = url
        assert url in json.dumps(authored) and BRIDGE + '"' not in json.dumps(authored).replace(url, "")
        assert _placed(authored) == ([], authored)


@pytest.mark.parametrize(("kind", "word"), [
    ("MapNode", "map"), ("ParallelMapNode", "map"), ("ParallelFlowNode", "parallel"),
    ("ExtendedMapNode", "map"), ("ExtendedParallelMapNode", "map"), ("ExtendedParallelFlowNode", "parallel"),
])
@pytest.mark.parametrize("flow_kind", ["Flow", "ExtendedFlow"])
@pytest.mark.parametrize("held", ["by its name", "one flow further down"])
def test_an_ai_step_inside_a_map_or_parallel_step_is_refused_with_what_to_do(kind: str, word: str, flow_kind: str, held: str) -> None:
    doc = _nested(kind)
    doc["$referenced_components"]["inner"]["component_type"] = flow_kind
    refs = doc["$referenced_components"]
    if held == "one flow further down":
        refs["wrapped"] = refs["inner"]
        refs["inner"] = _ai_flow({"hop": {"component_type": "FlowNode", "id": "hop", "name": "hop", "subflow": _ref("wrapped")}}, [], "hop", "between", "hop_")
    before = copy.deepcopy(doc)
    with pytest.raises(waiting_calls.WaitingStepError) as refused:
        waiting_calls.insert_waiting_steps(doc, "vendor/made-up", _signed_ai_steps(doc))
    said = str(refused.value)
    assert f"the AI step 'inner_ai' runs inside the {word} step 'child'" in said
    assert "Move the AI step out of it: run it in front of or after 'child'." in said
    assert doc == before


@pytest.mark.parametrize(("kind", "key"), [("MapNode", "subflow"), ("ExtendedMapNode", "flow"), ("ParallelFlowNode", "subflows")])
def test_an_ai_step_of_a_flow_in_place_in_a_map_or_parallel_step_is_refused(kind: str, key: str) -> None:
    doc = _nested(kind)
    refs = doc["$referenced_components"]
    inner = refs.pop("inner")
    refs["child"][key] = [inner] if key == "subflows" else inner
    with pytest.raises(waiting_calls.WaitingStepError, match=f"'inner_ai' runs inside the {'parallel' if key == 'subflows' else 'map'} step 'child'"):
        _placed(doc)


def test_a_model_step_whose_call_is_not_signed_gets_no_waiting_step() -> None:
    """The loader signs no call of a flow that stands in place under ``flows``, and a step without the signed identity
    cannot leave a call that waits."""
    doc = _nested("ExtendedParallelFlowNode")
    refs = doc["$referenced_components"]
    refs["child"]["flows"] = [refs.pop("inner")]
    assert "inner_ai" not in _written_api_node_urls(json.dumps(doc))
    assert _placed(doc) == ([], doc)


@pytest.mark.parametrize(("step_id", "signed"), [("i" * 512, True), ("i" * 513, False), ("two\nlines", False), ("two\rlines", False), ("line\n", False)])
def test_an_id_the_runtime_does_not_sign_gets_no_waiting_step(step_id: str, signed: bool) -> None:
    doc = _two_ai_steps()
    doc["$referenced_components"]["draft"]["id"] = step_id
    bound = {name: "0" * 64 for name in ("sourceSha256", "executedSourceSha256", "declarationSourceSha256")}
    assert (_step_proof("key", "context", step_id, ATTEMPT, bound) is not None) == signed
    steps, placed = _placed(doc)
    assert steps == ([step_id] if signed else []) + ["polish"]
    after_draft = ["cinatra_waiting_calls__draft"] if signed else []
    chain = ["start", "draft", *after_draft, "polish", "cinatra_waiting_calls__polish", "end"]
    assert [node["$component_ref"] for node in placed["nodes"]] == chain
    assert _edges(placed) == sorted((a, b, None) for a, b in zip(chain, chain[1:]))
    added = {"cinatra_waiting_calls__polish": "polish", **{name: step_id for name in after_draft}}
    table = placed["$referenced_components"]
    assert {name: table.pop(name)["id"] for name in added} == {name: "cinatra_waiting_calls__" + asked for name, asked in added.items()}
    assert table == doc["$referenced_components"]


@pytest.mark.parametrize("holder", ["flow of an agent", "flow of an agent of an agent", "context provider of an agent", "context provider of the flow"])
def test_an_ai_step_in_a_flow_that_an_agent_or_a_context_provider_holds_is_refused(holder: str) -> None:
    doc = _nested("FlowNode")
    refs = doc["$referenced_components"]
    child = refs["child"]
    agent: Dict[str, Any] = {"component_type": "ExtendedAgent", "id": "helper", "name": "helper"}
    provider = {"component_type": "PluginFlowContextProvider", "id": "facts", "name": "facts", "flow": _ref("inner")}
    del child["subflow"]
    if holder == "context provider of the flow":
        doc.update(component_type="ExtendedFlow", context_providers=[provider])
        child.update(component_type="OutputMessageNode")
    else:
        child.update(component_type="AgentNode", agent=agent)
        if holder == "context provider of an agent":
            agent["context_providers"] = [provider]
        elif holder == "flow of an agent of an agent":
            agent["agents"] = [{"component_type": "ExtendedAgent", "id": "second", "name": "second", "flows": [_ref("inner")]}]
        else:
            agent["flows"] = [_ref("inner")]
    before = copy.deepcopy(doc)
    outer = "made-up-6469" if holder == "context provider of the flow" else "child"
    with pytest.raises(waiting_calls.WaitingStepError) as refused:
        waiting_calls.insert_waiting_steps(doc, "vendor/made-up", _signed_ai_steps(doc))
    assert f"AI_STEP_IN_AGENT: the AI step 'inner_ai' runs inside a flow that is held by an agent or a context provider of '{outer}'" in str(refused.value)
    assert doc == before


@pytest.mark.parametrize("other", ["a step of a flow inside", "the flow inside", "an edge", "a step that only an edge names", "a step beside it", "the start of the flow"])
def test_an_ai_step_with_the_id_of_another_component_is_refused(other: str) -> None:
    """The runtime builds one component for an id and uses it at each place: a question to the person would be the AI call again."""
    doc = _nested("FlowNode")
    refs = doc["$referenced_components"]
    inner = refs["inner"]
    if other == "a step of a flow inside":
        refs["outer_ai"] = inner["$referenced_components"]["inner_ai"]
        inner["$referenced_components"]["inner_ai"] = {"component_type": "InputMessageNode", "id": "inner_ai", "name": "inner_ai", "outputs": [_text("text")]}
        doc["nodes"].insert(1, _ref("outer_ai"))
        doc["control_flow_connections"][0] = _edge("start", "outer_ai")
        doc["control_flow_connections"].append(_edge("outer_ai", "child"))
    elif other == "a step that only an edge names":
        refs["ask"] = {"component_type": "InputMessageNode", "id": "inner_ai", "name": "ask", "outputs": [_text("text")]}
        doc["control_flow_connections"][0] = _edge("start", "ask")
    elif other == "a step beside it":
        inner["$referenced_components"]["ask"] = {"component_type": "InputMessageNode", "id": "inner_ai", "name": "ask", "outputs": [_text("text")]}
        inner["nodes"].insert(2, _ref("ask"))
        inner["control_flow_connections"][1:] = [_edge("inner_ai", "ask"), _edge("ask", "inner_end")]
    elif other == "the start of the flow":
        doc["start_node"] = {"component_type": "StartNode", "id": "inner_ai", "name": "start", "inputs": [_text("topic")]}
    else:
        (inner if other == "the flow inside" else doc["data_flow_connections"][0])["id"] = "inner_ai"
    before = copy.deepcopy(doc)
    with pytest.raises(waiting_calls.WaitingStepError) as refused:
        waiting_calls.insert_waiting_steps(doc, "vendor/made-up", _signed_ai_steps(doc))
    kind = {"the flow inside": "Flow", "an edge": "DataFlowEdge", "the start of the flow": "StartNode"}.get(other, "InputMessageNode")
    assert str(refused.value) == (
        "vendor/made-up: AI_STEP_ID_NOT_ITS_OWN: the AI step 'inner_ai' has the id of another component of the package "
        f"({kind}), and the service runs one of the two at both places: give the AI step an id of its own."
    )
    assert doc == before


@pytest.mark.parametrize("form", _OTHER_FORMS)
def test_an_ai_step_in_another_form_is_refused_with_the_form_to_write(form: str) -> None:
    doc = _in_another_form(form)
    before = copy.deepcopy(doc)
    with pytest.raises(waiting_calls.WaitingStepError) as refused:
        waiting_calls.insert_waiting_steps(doc, "vendor/made-up", _signed_ai_steps(doc))
    assert str(refused.value) == (
        f"vendor/made-up: AI_STEP_NOT_BY_ONE_NAME: the AI step 'inner_ai' of the flow 'inner' is written in a form that is not supported: "
        "define it once in the $referenced_components of its flow or of the package, list it once in the nodes of its flow by that name as a $component_ref, "
        "and use that name in the same way in every edge."
    )
    assert doc == before


def test_a_flow_used_by_a_flow_step_and_by_a_map_step_is_refused_whichever_comes_first() -> None:
    for first, second in (("FlowNode", "MapNode"), ("MapNode", "FlowNode")):
        doc = _nested(first)
        doc["$referenced_components"]["again"] = {**doc["$referenced_components"]["child"], "component_type": second, "id": "again", "name": "again"}
        doc["nodes"].insert(2, _ref("again"))
        outer = "again" if second == "MapNode" else "child"
        with pytest.raises(waiting_calls.WaitingStepError, match=f"'inner_ai' runs inside the map step '{outer}'"):
            _placed(doc)


def test_a_question_that_finds_no_application_is_asked_twice_more_and_has_no_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(waiting_calls, "_ASK_AGAIN_AFTER", (0.0, 0.0))
    asked: List[Tuple[str, Any]] = []
    post = httpx.AsyncClient.post

    async def counted(self: httpx.AsyncClient, url: str, **rest: Any) -> httpx.Response:
        asked.append((url, rest["headers"]))
        return await post(self, url, **rest)

    monkeypatch.setattr(httpx.AsyncClient, "post", counted)
    with socket.socket() as probe:
        probe.bind(("localhost", 0))  # bound and not listening: a connection is refused
        with pytest.raises(waiting_calls.WaitingCallsUnread, match="ConnectError"):
            asyncio.run(waiting_calls.ask(f"http://localhost:{probe.getsockname()[1]}", {"x-made-up": "1"}))
        assert asked == [(f"http://localhost:{probe.getsockname()[1]}{QUESTION}", {"x-made-up": "1"})] * 3


@pytest.mark.parametrize("taken", ["cinatra_waiting_calls", "cinatra_waiting_calls".ljust(512, "x"), "cinatra_waiting_calls__draft", "cinatra_waiting_calls_answer", "cinatra_waiting_calls_東京", "cinatra_waiting_calls\n"])
@pytest.mark.parametrize("where", ["key", "id", "name", "title of an output", "title of an input", "id of an output", "key in a flow inside", "id beside a name", "id in the table beside a name", "name in an edge", "name of an edge", "bare name"])
def test_a_package_does_not_use_the_names_of_the_added_steps(where: str, taken: str) -> None:
    doc = _two_ai_steps() if where != "key in a flow inside" else _nested("FlowNode")
    refs, of = doc["$referenced_components"], ""
    if where == "key":
        refs[taken] = _ai_step("own")
        of = " of 'made-up-6469'"
    elif where == "key in a flow inside":
        refs["inner"]["$referenced_components"][taken] = _ai_step("own")
        of = " of 'inner'"
    elif where == "name of an edge":
        doc["control_flow_connections"][1]["name"] = taken
    elif where == "name in an edge":
        doc["control_flow_connections"][1]["from_node"] = _ref(taken)
    elif where == "bare name":
        doc["nodes"][2] = taken
    elif where == "id beside a name":
        doc["nodes"][1] = {**_ref("draft"), "id": taken}
    elif where == "id in the table beside a name":
        doc["nodes"][0] = {**_ref("start"), "$referenced_components": {"ask": {"component_type": "InputMessageNode", "id": taken}}}
    elif where == "id":
        refs["draft"]["id"] = taken
    else:
        of = " of 'draft'"
        if where == "name":
            refs["draft"]["name"] = taken
        else:
            port = {**_text("more"), "id": taken} if where == "id of an output" else _text(taken)
            refs["draft"]["inputs" if where == "title of an input" else "outputs"].append(port)
    with pytest.raises(waiting_calls.WaitingStepError) as refused:
        waiting_calls.refuse_reserved_ids(doc, "vendor/made-up")
    assert str(refused.value) == (
        f"vendor/made-up: RESERVED_NODE_ID: the name {taken!r}{of} begins with 'cinatra_waiting_calls', which is kept for the "
        "steps the service adds: give it another name."
    )


def test_what_the_format_does_not_read_may_look_like_a_waiting_step() -> None:
    """The data of a step, and a field that names a step in another kind of component only."""
    doc = _two_ai_steps()
    said = {"component_type": "widget", "id": "cinatra_waiting_calls__example", "$referenced_components": {"cinatra_waiting_calls__x": {}}}
    doc["$referenced_components"]["draft"].update(
        metadata={"example": said}, data={"user": "{{given}}", "example": said}, to_node="cinatra_waiting_calls__x")
    doc["data_flow_connections"][0]["from_node"] = _ref("cinatra_waiting_calls__x")
    doc["control_flow_connections"][0]["source_node"] = "cinatra_waiting_calls__x"
    waiting_calls.refuse_reserved_ids(doc, "vendor/made-up")
    steps, placed = _placed(doc)
    assert steps == ["draft", "polish"]
    assert placed["$referenced_components"]["draft"] == doc["$referenced_components"]["draft"]
    nested = _nested("FlowNode")
    nested["$referenced_components"]["child"].update({end: _ref("inner") for end in ("from_node", "to_node", "source_node", "destination_node")})
    assert _placed(nested)[0] == ["inner_ai"]
