"""cinatra#5989 — a run that waits at a question goes on when its agent is installed again with the same flow.

Driven over HTTP through the real parent app: the agent is mounted from disk, a run stops at its question, the agent's
directory is written again (or is absent while one reload runs), and the question is then answered.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import shutil
import uuid
from pathlib import Path
from typing import Any, Dict, List

import pytest

from agent_loader import (
    CINATRA_ANSWER_MESSAGE_KEY,
    CINATRA_TASK_REFUSAL_SENTINEL,
    CONVERSATION_UNKNOWN_REFUSAL,
    MountedAgentRegistry,
    build_parent_app,
)

VENDOR, SLUG = "cinatra", "reinstall-5989"
LABEL = f"{VENDOR}/{SLUG}"
HEADERS = {"X-Cinatra-Bridge-Token": "reinstall-test-token"}


@pytest.fixture(autouse=True)
def _bridge_token_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", HEADERS["X-Cinatra-Bridge-Token"])


def _flow(closing: str) -> Dict[str, Any]:
    """Start, a first message, a question, a closing message, end."""
    chain = ["start", "opening", "ask", "closing", "end"]
    return {
        "agentspec_version": "26.1.0",
        "component_type": "Flow",
        "id": "reinstall-flow",
        "name": "reinstall-5989",
        "metadata": {"cinatra": {"packageName": f"@{LABEL}"}},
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
        "data_flow_connections": [],
        "$referenced_components": {
            "start": {"component_type": "StartNode", "id": "start", "name": "start"},
            "opening": {"component_type": "OutputMessageNode", "id": "opening", "name": "opening", "message": "Opening."},
            "ask": {
                "component_type": "InputMessageNode",
                "id": "ask",
                "name": "ask",
                "outputs": [{"title": "topic", "type": "string"}],
            },
            "closing": {"component_type": "OutputMessageNode", "id": "closing", "name": "closing", "message": closing},
            "end": {"component_type": "EndNode", "id": "end", "name": "end"},
        },
    }


def _install(root: Path, closing: str = "Closing.") -> None:
    slug_dir = root / VENDOR / SLUG
    (slug_dir / "cinatra").mkdir(parents=True, exist_ok=True)
    text = json.dumps(_flow(closing))
    (slug_dir / "cinatra" / "oas.json").write_text(text, encoding="utf-8")
    marker = {
        "packageName": f"@{LABEL}",
        "packageVersion": "1.0.0",
        "oasSha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "publishedAt": "2026-12-17T00:00:00+00:00",
    }
    (slug_dir / ".cinatra-published.json").write_text(json.dumps(marker), encoding="utf-8")


def _remove(root: Path) -> None:
    shutil.rmtree(root / VENDOR / SLUG)


async def _reload(client: Any) -> Dict[str, Any]:
    response = await client.post("/.internal/reload-agents", headers=HEADERS)
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["failed"] == [], report
    return report


async def _send(client: Any, context_id: str, text: str, *, answer: bool = False) -> Dict[str, Any]:
    message: Dict[str, Any] = {
        "kind": "message",
        "role": "user",
        "messageId": str(uuid.uuid4()),
        "contextId": context_id,
        "parts": [{"kind": "text", "text": text}],
    }
    if answer:
        message["metadata"] = {CINATRA_ANSWER_MESSAGE_KEY: True}
    response = await client.post(
        f"/agents/{LABEL}/",
        json={
            "jsonrpc": "2.0",
            "id": "1",
            "method": "message/send",
            "params": {
                "message": message,
                "configuration": {"blocking": True, "acceptedOutputModes": ["application/json"]},
            },
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["result"]


def _agent_parts(task: Dict[str, Any], kind: str) -> List[Any]:
    return [
        part[kind]
        for message in task["history"]
        if message["role"] == "agent"
        for part in message["parts"]
        if part["kind"] == kind
    ]


async def _start_waiting_run(client: Any) -> str:
    context_id = f"ctx-{uuid.uuid4()}"
    waiting = await _send(client, context_id, "start")
    assert waiting["status"]["state"] == "input-required", waiting
    assert "Opening." in _agent_parts(waiting, "text")
    return context_id


def _assert_went_on(task: Dict[str, Any]) -> None:
    # The step after the question ran and no step before it ran again.
    assert task["status"]["state"] == "completed", task
    assert _agent_parts(task, "text") == ["Closing."]


def _assert_refused(task: Dict[str, Any]) -> None:
    assert task["status"]["state"] == "failed", task
    assert {CINATRA_TASK_REFUSAL_SENTINEL: CONVERSATION_UNKNOWN_REFUSAL} in _agent_parts(task, "data")


@pytest.mark.asyncio
async def test_the_same_flow_written_again_keeps_the_waiting_run(tmp_path: Path, http_client_factory: Any) -> None:
    _install(tmp_path)
    async with http_client_factory(build_parent_app(tmp_path)) as client:
        context_id = await _start_waiting_run(client)
        _remove(tmp_path)
        _install(tmp_path)
        report = await _reload(client)
        assert report["removed"] == report["added"] == report["changed"] == []
        _assert_went_on(await _send(client, context_id, "the topic", answer=True))


@pytest.mark.asyncio
async def test_a_reload_while_the_agent_is_absent_keeps_the_waiting_run(
    tmp_path: Path, http_client_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The removed mount is closed at once, so the answer is not served by it.
    monkeypatch.setattr(MountedAgentRegistry, "DEFERRED_CLOSE_SECONDS", 0.0)
    _install(tmp_path)
    async with http_client_factory(build_parent_app(tmp_path)) as client:
        context_id = await _start_waiting_run(client)
        _remove(tmp_path)
        assert (await _reload(client))["removed"] == [LABEL]
        await asyncio.sleep(0.2)
        _install(tmp_path)
        assert (await _reload(client))["added"] == [LABEL]
        _assert_went_on(await _send(client, context_id, "the topic", answer=True))


@pytest.mark.asyncio
async def test_another_flow_after_the_absence_never_runs_the_old_one(tmp_path: Path, http_client_factory: Any) -> None:
    _install(tmp_path)
    async with http_client_factory(build_parent_app(tmp_path)) as client:
        context_id = await _start_waiting_run(client)
        _remove(tmp_path)
        await _reload(client)
        _install(tmp_path, closing="Another closing.")
        assert (await _reload(client))["added"] == [LABEL]
        _assert_refused(await _send(client, context_id, "the topic", answer=True))


@pytest.mark.asyncio
async def test_the_store_of_a_removed_agent_is_dropped_after_its_time(
    tmp_path: Path, http_client_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(MountedAgentRegistry, "REMOVED_STORAGE_KEPT_SECONDS", 0.05, raising=False)
    _install(tmp_path)
    async with http_client_factory(build_parent_app(tmp_path)) as client:
        context_id = await _start_waiting_run(client)
        _remove(tmp_path)
        await _reload(client)
        await asyncio.sleep(0.3)
        _install(tmp_path)
        await _reload(client)
        _assert_refused(await _send(client, context_id, "the topic", answer=True))
