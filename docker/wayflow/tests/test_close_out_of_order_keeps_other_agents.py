"""Closing one agent's mount leaves every other mounted agent serving.

The flow runtime opens each mounted agent's lifespan (its task manager and its
worker's task group) when it mounts the agent, and closes it a moment after a
reload replaced or removed the agent. Agents are mounted and closed in any
order: an agent is upgraded or removed while agents mounted after it stay.
Closing that agent must not close the lifespan of any other agent: a mounted
agent whose task manager is not running answers every request with
`RuntimeError: TaskManager was not properly initialized.` (500).

Driven through the real registry and the pinned wayflowcore. The registry is
started and stopped by the test itself, with a time limit on each wait, so a
broken close fails the test instead of hanging it.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import shutil
from pathlib import Path
from typing import Any, Dict, List

import pytest

from agent_loader import MountedAgentRegistry, build_parent_app


@pytest.fixture(autouse=True)
def _close_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    # A replaced or removed mount is closed at once instead of after a pause.
    monkeypatch.setattr(MountedAgentRegistry, "DEFERRED_CLOSE_SECONDS", 0.0)


def _write_agent(root: Path, vendor: str, slug: str, closing: str) -> None:
    """A start, a message and an end, with its published marker."""
    chain = ["start", "closing", "end"]
    flow: Dict[str, Any] = {
        "agentspec_version": "26.1.0",
        "component_type": "Flow",
        "id": f"{slug}-flow",
        "name": slug,
        "metadata": {"cinatra": {"packageName": f"@{vendor}/{slug}"}},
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
            "closing": {"component_type": "OutputMessageNode", "id": "closing", "name": "closing", "message": closing},
            "end": {"component_type": "EndNode", "id": "end", "name": "end"},
        },
    }
    slug_dir = root / vendor / slug
    (slug_dir / "cinatra").mkdir(parents=True, exist_ok=True)
    text = json.dumps(flow)
    (slug_dir / "cinatra" / "oas.json").write_text(text, encoding="utf-8")
    marker = {
        "packageName": f"@{vendor}/{slug}",
        "packageVersion": "1.0.0",
        "oasSha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "publishedAt": "2026-12-19T00:00:00+00:00",
    }
    (slug_dir / ".cinatra-published.json").write_text(json.dumps(marker), encoding="utf-8")


async def _reload(registry: MountedAgentRegistry) -> Dict[str, Any]:
    report = await asyncio.wait_for(registry.reload(), timeout=15)
    assert report["failed"] == [], report
    return report


async def _not_serving_after_the_close(registry: MountedAgentRegistry) -> List[str]:
    """The mounted agents whose task manager is no longer running, once the
    deferred close of the replaced or removed mount has run."""
    await asyncio.sleep(0.5)
    return sorted(
        label
        for label, agent in registry._active.items()  # noqa: SLF001
        if not agent.sub_app.task_manager.is_running
    )


async def _stop(registry: MountedAgentRegistry) -> None:
    with contextlib.suppress(asyncio.TimeoutError):
        await asyncio.wait_for(registry.stop(), timeout=15)


@pytest.mark.asyncio
async def test_an_upgraded_agent_leaves_the_agents_mounted_before_it_serving(tmp_path: Path) -> None:
    _write_agent(tmp_path, "velmarsh", "kept-agent", "Kept.")
    registry: MountedAgentRegistry = build_parent_app(tmp_path).state.registry
    await registry.start()
    try:
        _write_agent(tmp_path, "velmarsh", "upgraded-agent", "Version one.")
        assert (await _reload(registry))["added"] == ["velmarsh/upgraded-agent"]
        _write_agent(tmp_path, "velmarsh", "upgraded-agent", "Version two.")
        assert (await _reload(registry))["changed"] == ["velmarsh/upgraded-agent"]
        not_serving = await _not_serving_after_the_close(registry)

        # The runtime still mounts an agent that comes later.
        _write_agent(tmp_path, "velmarsh", "later-agent", "Later.")
        try:
            later = (await _reload(registry))["added"]
        except asyncio.TimeoutError:
            later = "the reload did not answer in 15 s"
        later_agent = registry._active.get("velmarsh/later-agent")  # noqa: SLF001
        later_serving = later_agent is not None and later_agent.sub_app.task_manager.is_running
    finally:
        await _stop(registry)

    assert not_serving == []
    assert later == ["velmarsh/later-agent"]
    assert later_serving is True


@pytest.mark.asyncio
async def test_a_removed_agent_leaves_the_agents_mounted_after_it_serving(tmp_path: Path) -> None:
    _write_agent(tmp_path, "velmarsh", "removed-agent", "Removed.")
    registry: MountedAgentRegistry = build_parent_app(tmp_path).state.registry
    await registry.start()
    try:
        _write_agent(tmp_path, "velmarsh", "kept-agent", "Kept.")
        assert (await _reload(registry))["added"] == ["velmarsh/kept-agent"]
        shutil.rmtree(tmp_path / "velmarsh" / "removed-agent")
        assert (await _reload(registry))["removed"] == ["velmarsh/removed-agent"]
        not_serving = await _not_serving_after_the_close(registry)
        active = sorted(registry._active)  # noqa: SLF001
    finally:
        await _stop(registry)

    assert active == ["velmarsh/kept-agent"]
    assert not_serving == []
