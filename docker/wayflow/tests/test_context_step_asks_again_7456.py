"""Mount a declaration-only flow and replace the two host answers."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Iterator

import pytest

pytest.importorskip("wayflowcore")

import httpx  # noqa: E402
from starlette.testclient import TestClient  # noqa: E402

import agent_loader  # noqa: E402
from tests.test_choice_retry_loop import KEY, _Run  # noqa: E402

SLOT = {
    "slotId": "notes",
    "acceptedArtifactExtensions": ["@example/note-artifact"],
    "selectionMode": "interactive",
    "resolutionMode": "accumulate",
    "minItems": 0,
    "maxItems": 3,
}
BINDINGS = [{"title": "contextSlotBindings", "type": "array", "json_schema": {"items": {"type": "object"}}}]
FLOW = {
    "agentspec_version": "26.1.0",
    "component_type": "Flow",
    "id": "notes_flow",
    "name": "Notes",
    "metadata": {"cinatra": {"type": "flow", "packageName": "@example/notes-agent", "contextSlots": [SLOT]}},
    "inputs": [],
    "outputs": BINDINGS,
    "start_node": {"$component_ref": "start"},
    "nodes": [{"$component_ref": "start"}, {"$component_ref": "end"}],
    "control_flow_connections": [{
        "component_type": "ControlFlowEdge",
        "name": "start_to_end",
        "from_node": {"$component_ref": "start"},
        "to_node": {"$component_ref": "end"},
    }],
    "data_flow_connections": [],
    "$referenced_components": {
        "start": {"component_type": "StartNode", "id": "start", "name": "Inputs", "inputs": []},
        "end": {"component_type": "EndNode", "id": "end", "name": "Outputs", "inputs": BINDINGS, "outputs": BINDINGS},
    },
}


def _note(name: str) -> dict:
    return {
        "artifactId": name, "representationRevisionId": name + "-rev", "semanticAssertionId": name + "-sem",
        "extension": "@example/note-artifact", "sourceScope": "team", "ownerId": "team",
    }


A, B, C = map(_note, "abc")
START = json.dumps({"cinatra_run_id": "run", "projectId": "project"})


def _pick(refs: list) -> str:
    return json.dumps({"slotId": "notes", "resolutionMode": "accumulate", "selectedRefs": refs})


class _Notes(_Run):
    gone = False

    def host(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        body = json.loads(request.content)
        assert body["slotId"] == "notes"
        if request.url.path == "/api/context-resolve":
            return httpx.Response(200, json={
                "candidates": [A, B], "plannedRefs": [A, B], "selectedRefs": [], "slotMeta": SLOT,
                "selectionMode": "interactive", "resolutionMode": "accumulate", "allocationToken": "first",
            })
        assert request.url.path == "/api/context-finalize"
        assert body["allocationToken"] == "first"
        assert body["onGone"] == "choose_again"
        refs = json.loads(body["userResponse"])["selectedRefs"]
        if self.gone:
            self.gone = False
            assert refs == [A, B]
            return httpx.Response(200, json={
                "outcome": "choose_again", "candidates": [B, C], "selectedRefs": [B],
                "contextSlotBindings": [], "wrote": False,
            })
        return httpx.Response(200, json={
            "outcome": "bound", "candidates": [], "selectedRefs": [], "wrote": True,
            "contextSlotBindings": [{"slotId": "notes", "refs": refs}],
        })


@pytest.fixture
def run(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[_Notes]:
    monkeypatch.setenv("CINATRA_BASE_URL", "http://host.test:3000")
    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", "notes-token")
    monkeypatch.setenv("CINATRA_CONTEXT_ATTEST_KEY", KEY)
    source = tmp_path / "example" / "notes-agent" / "cinatra" / "oas.json"
    source.parent.mkdir(parents=True)
    source.write_text(json.dumps(FLOW), encoding="utf-8")
    app = agent_loader.build_parent_app(tmp_path)
    with TestClient(app) as client:
        (label,) = app.state.registry._active
        notes = _Notes(client, label, [])
        real_client = httpx.AsyncClient

        def stand_in(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
            return real_client(*args, **{**kwargs, "transport": httpx.MockTransport(notes.host)})

        monkeypatch.setattr(httpx, "AsyncClient", stand_in)
        yield notes


def _pause(task: dict) -> dict:
    assert task["status"]["state"] == "input-required", task
    last = [m for m in task["history"] if m["role"] == "agent"][-1]
    return json.loads("".join(p["text"] for p in last["parts"] if p["kind"] == "text"))


def _finish(run: _Notes, refs: list, attempts: int) -> None:
    done = run.send(_pick(refs))
    assert done["status"]["state"] == "completed", done
    assert [r.url.path for r in run.requests] == ["/api/context-resolve"] + ["/api/context-finalize"] * attempts
    outputs = [
        part["data"][agent_loader.CINATRA_ENDNODE_OUTPUTS_SENTINEL]
        for message in done["history"]
        for part in message["parts"]
        if part["kind"] == "data"
    ]
    assert outputs == [{"contextSlotBindings": [{"slotId": "notes", "refs": refs}]}]


# red-first-expect: KeyError: 'onGone'
def test_gone_asks_again_with_the_remaining_pick(run: _Notes) -> None:
    run.gone = True
    first = run.send(START)
    assert _pause(first) == {"slotMeta": SLOT, "candidates": [A, B], "selectedRefs": [A, B]}
    second = run.send(_pick([A, B]))
    assert _pause(second) == {"slotMeta": SLOT, "candidates": [B, C], "selectedRefs": [B]}
    assert second["id"] != first["id"]
    assert second["contextId"] == first["contextId"]
    _finish(run, [B], 2)


# red-first-expect: KeyError: 'onGone'
def test_an_ordinary_answer_finishes_at_once(run: _Notes) -> None:
    assert _pause(run.send(START))["candidates"] == [A, B]
    _finish(run, [A], 1)
