"""Run the whole flow of a pack from the made-up run it carries (cinatra#7511, stage B).

A pack carries the run as ``test/run-scenario.json``:

  start         the values the run starts with (``cinatra_run_id`` is added)
  answers       what a person answers, one text for each stop, in order
  steps         by step id, what a step that calls Cinatra gets back: ``answer``,
                and ``tool`` for a fixed tool call
  outsideCalls  the calls that leave Cinatra, in order: ``step``, ``tool``,
                ``input`` and ``answer``; an object or a list in ``input``
                also stands for the JSON text of it

The flow is mounted in the runtime's own app and only the network is replaced.
``run`` records each request of a step with its tool and input and each stop
with its text, and ``judge`` reads that record:

  - no outside call is made before a person's answer;
  - the stop a person answered last before an outside call carries each value
    that goes out, except the ones the step writes as they are;
  - the outside calls are the expected ones, with exactly their values, each
    once, and none carries a status field that the scenario does not expect;
  - every other call is one the scenario answers;
  - the run stops as often as the scenario answers, and completes.

An outside call is a call by a step, or of a tool, that ``outsideCalls`` names.
Nothing here reads which step publishes, so a stop that moves is still read.

Not read: what happens inside a model step (a stand-in answers for the model),
what Cinatra does with a call or an answer, how a card looks, and a value that a
stop shows only inside a sentence.
"""
from __future__ import annotations

import json
import re
import shutil
import warnings
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

SCENARIO = Path("test") / "run-scenario.json"


def carriers(agents_dir: Path) -> List[Path]:
    """The packs under ``agents_dir`` that carry a scenario."""
    return sorted(found.parents[1] for found in agents_dir.glob(f"*/*/{SCENARIO.as_posix()}"))


def _json(text: Any) -> Any:
    """The object or list a JSON text holds, else None."""
    if isinstance(text, str):
        try:
            value = json.loads(text)
        except ValueError:
            return None
        if isinstance(value, (dict, list)):
            return value
    return None


def _same(sent: Any, expected: Any) -> bool:
    """Whether ``sent`` is ``expected``, type for type; a JSON text also is what it holds."""
    if isinstance(expected, (dict, list)) and isinstance(sent, str):
        sent = _json(sent)
    if isinstance(expected, dict):
        return (
            isinstance(sent, dict)
            and sent.keys() == expected.keys()
            and all(_same(sent[key], value) for key, value in expected.items())
        )
    if isinstance(expected, list):
        return isinstance(sent, list) and len(sent) == len(expected) and all(map(_same, sent, expected))
    return type(sent) is type(expected) and sent == expected


def _members(node: Any) -> List[Any]:
    """The values directly inside an object, a list or a JSON text."""
    inner = _json(node) if isinstance(node, str) else node
    if isinstance(inner, dict):
        return list(inner.values())
    return inner if isinstance(inner, list) else []


def _values(node: Any) -> Iterator[Any]:
    """``node`` and every value inside it, also inside a JSON text."""
    yield node
    for member in _members(node):
        yield from _values(member)


def _shown(value: Any, stop: str, template: Any) -> bool:
    """Whether the stop carries ``value``: as it is, or member by member where the
    step writes a JSON text of its own around the values the stop shows."""
    if any(_same(value, other) for other in _values(stop)):
        return True
    written = template if isinstance(template, str) else "" if template is None else json.dumps(template)
    literal = re.sub(r"\{\{.*?\}\}|\{%.*?%\}|\{#.*?#\}", "", written, flags=re.S).strip()
    members = _members(value)
    return bool(literal and members) and all(
        _shown(member, stop, template) or json.dumps(member) in literal for member in members
    )


def _status_fields(node: Any, path: str = "") -> set:
    """Where ``node`` has a field whose name holds "status", also inside a JSON text."""
    inner = _json(node) if isinstance(node, str) else node
    found: set = set()
    if isinstance(inner, dict):
        for key, value in inner.items():
            here = f"{path}.{key}" if path else key
            if "status" in key.casefold():
                found.add(here)
            found |= _status_fields(value, here)
    elif isinstance(inner, list):
        for value in inner:
            found |= _status_fields(value, f"{path}[]")
    return found


def judge(scenario: Dict[str, Any], record: List[tuple], written: Dict[str, Any]) -> List[str]:
    """What is wrong with a recorded run.

    ``record`` holds, in order, ``("call", step, tool, input)``, ``("stop", text)``
    and ``("end", state)``. ``written`` gives, by step id, the input as the flow
    writes it.
    """
    expected = scenario.get("outsideCalls") or []
    if not expected:
        return ["the scenario names no outside call"]
    steps = scenario.get("steps", {})
    problems: List[str] = []
    made: List[tuple] = []
    stops, shown, end = 0, None, None
    for event in record:
        if event[0] == "stop":
            stops, shown = stops + 1, event[1]
        elif event[0] == "end":
            end = event[1]
        else:
            _, step, tool, sent = event
            if any(step == call["step"] or tool == call["tool"] for call in expected):
                made.append((step, tool, sent))
                if shown is None:
                    problems.append(f"{step} calls {tool} before a person's answer")
                    continue
                template = written.get(step)
                if isinstance(sent, dict):
                    pieces = template if isinstance(template, dict) else {}
                    parts = [(name, value, pieces.get(name)) for name, value in sent.items()]
                else:
                    parts = [("input", sent, template)]
                for name, value, piece in parts:
                    if piece != value and not _shown(value, shown, piece):
                        problems.append(f"{step} sends {name}, which the stop answered before it does not carry")
            elif step not in steps or steps[step].get("tool") != tool:
                problems.append(f"{step} makes a call the scenario does not expect (tool {tool})")
    if len(made) != len(expected):
        problems.append(f"outside calls made: {len(made)}, expected: {len(expected)}")
    for (step, tool, sent), call in zip(made, expected):
        if (step, tool) != (call["step"], call["tool"]) or not _same(sent, call["input"]):
            problems.append(
                f"{step} calls {tool} with {json.dumps(sent)}, "
                f"expected {call['step']} to call {call['tool']} with {json.dumps(call['input'])}"
            )
    for step, tool, sent in made:
        allowed: set = set()
        for call in expected:
            if call["tool"] == tool:
                allowed |= _status_fields(call["input"])
        for field in sorted(_status_fields(sent) - allowed):
            problems.append(f"{step} sends the status field {field}, which the scenario does not expect")
    answers = len(scenario.get("answers", []))
    if stops != answers:
        problems.append(f"stops of the run: {stops}, answers of the scenario: {answers}")
    if end != "completed":
        problems.append(f"the run ends {end}, not completed")
    return problems


def _written_inputs(node: Any, found: Dict[str, Any]) -> Dict[str, Any]:
    """By step id, the ``data.input`` of every ApiNode of a flow, as written."""
    if isinstance(node, dict):
        if node.get("component_type") == "ApiNode" and isinstance(node.get("data"), dict):
            found[node.get("id")] = node["data"].get("input")
        for child in node.values():
            _written_inputs(child, found)
    elif isinstance(node, list):
        for child in node:
            _written_inputs(child, found)
    return found


def _stop_text(result: Dict[str, Any]) -> str:
    asked = [message for message in result.get("history", []) if message.get("role") == "agent"]
    return "".join(part.get("text", "") for part in asked[-1]["parts"]) if asked else ""


def run(scenario: Dict[str, Any], pack: Path, monkeypatch: Any, root: Path) -> List[tuple]:
    """Mount a copy of ``pack`` alone under ``root``, run it as the scenario says and record it."""
    import httpx
    from starlette.testclient import TestClient

    import agent_loader
    import waiting_calls

    from .test_bridge_declared_failure_no_retry import ATTEST_KEY, _Mounted, _patch_both

    copy = root / pack.parent.name / pack.name
    shutil.copytree(pack / "cinatra", copy / "cinatra")
    shutil.copy(pack / "package.json", copy / "package.json")
    record: List[tuple] = []
    replies = {**scenario.get("steps", {}), **{call["step"]: call for call in scenario.get("outsideCalls", [])}}

    def host(request: "httpx.Request") -> "httpx.Response":
        # The runtime's own two calls, no step's: this host keeps nothing, and no call waits.
        if request.url.path == "/api/agents/waiting-conversation":
            return httpx.Response(404)
        if request.url.path == waiting_calls.HOST_PATH:
            return httpx.Response(200, json={"waiting": False})
        request.read()
        body = _json(request.content.decode("utf-8", "replace"))
        body = body if isinstance(body, dict) else {}
        step: Optional[str] = request.headers.get("X-Cinatra-Step-Node")
        record.append(("call", step or request.url.path, body.get("tool"), body.get("input")))
        return httpx.Response(200, json=replies.get(step, {}).get("answer", {}))

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *args, **kwargs: real_client(*args, **{**kwargs, "transport": httpx.MockTransport(host)}),
    )
    _patch_both(monkeypatch, attest_key=ATTEST_KEY)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        with monkeypatch.context() as building:
            building.setattr(httpx, "AsyncClient", real_client)
            app = agent_loader.build_parent_app(root)
        with TestClient(app) as client:
            assert app.state.registry._active, f"the flow of {pack.name} does not mount; the loader says why above"
            mounted = _Mounted(client, app)
            state = mounted.send(json.dumps({"cinatra_run_id": "run-scenario", **scenario.get("start", {})}))
            for answer in [*scenario.get("answers", []), None]:
                if state != "input-required":
                    break
                record.append(("stop", _stop_text(mounted.result)))
                if answer is not None:
                    state = mounted.send(answer)
    record.append(("end", state))
    return record


def check(pack: Path, monkeypatch: Any, root: Path) -> List[str]:
    """Run the scenario ``pack`` carries and say what is wrong with the run."""
    scenario = json.loads((pack / SCENARIO).read_text(encoding="utf-8"))
    written = _written_inputs(json.loads((pack / "cinatra" / "oas.json").read_text(encoding="utf-8")), {})
    with monkeypatch.context() as patched:
        return judge(scenario, run(scenario, pack, patched, root), written)
