"""Run the whole flow of a pack from the made-up run it carries (cinatra#7511, stage B).

A pack carries the run as ``test/run-scenario.json``:

  start         the values the run starts with (``cinatra_run_id`` is added)
  answers       what a person answers, one text for each stop, in order
  steps         by step id, what a step that calls Cinatra gets back: ``answer``,
                and ``tool`` for a fixed tool call; a context step goes by its
                context node id
  outsideCalls  the calls that leave Cinatra, in order: ``step``, ``tool``,
                ``input`` and ``answer``; an object or a list in ``input``
                also stands for the JSON text of it; a step with more than one
                entry gets their answers in order

The flow is mounted in the runtime's own app and only the network is replaced.
``run`` records each request of a step with its tool and input and each stop
with its text, and ``judge`` reads that record:

  - no outside call is made before a person's answer;
  - the input of an outside call is what the step's written input makes of the
    values of the stop a person answered last before it, filled as the host
    fills it (a literal stands for itself);
  - the outside calls are the expected ones, with exactly their values, each
    once, and none carries a status field that the scenario does not expect;
  - every other call is one the scenario answers;
  - the run stops as often as the scenario answers, and completes.

An outside call is a call by a step, or of a tool, that ``outsideCalls`` names.
Nothing here reads which step publishes, so a stop that moves is still read.

Not read: what happens inside a model step (a stand-in answers for the model),
what Cinatra does with a call or an answer, how a card looks, and any value of a
stop that is not a JSON object.
"""
from __future__ import annotations

import json
import math
import re
import shutil
import warnings
from pathlib import Path
from typing import Any, Dict, List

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


# The host's reading of a step's written input (``reviewedValue`` in
# packages/agents/src/run-action-decision-consumption.ts): a comment falls away, ``{{ name }}`` takes a text or a whole
# number, ``{{ name | tojson }}`` takes JSON, and no other template form is read.
_TEMPLATE = re.compile(r"\{#[\s\S]*?#\}|\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(\|\s*tojson\s*)?\}\}|\{[{%#]")


class _Unread(Exception):
    """A written form the host refuses."""


def _exact(value: Any) -> str:
    return json.dumps(value, sort_keys=True)


def _refuse_inexact(token: str) -> None:
    """As the host's ``assertExactNumbers``: JavaScript would send such a whole number as another one."""
    number = float(token)
    if not math.isfinite(number) or (number.is_integer() and abs(number) > 2**53 - 1):
        raise _Unread


def _made(written: Any, sent: Any, values: Dict[str, Any]) -> bool:
    """Whether ``sent`` is what the written form makes of ``values``."""
    if isinstance(written, list):
        return isinstance(sent, list) and len(sent) == len(written) and all(
            _made(piece, value, values) for piece, value in zip(written, sent)
        )
    if isinstance(written, dict):
        return isinstance(sent, dict) and sent.keys() == written.keys() and all(
            _made(piece, sent[key], values) for key, piece in written.items()
        )
    if not isinstance(written, str):
        return _exact(sent) == _exact(written)
    forms: set = set()
    missing: List[str] = []

    def take(match: "re.Match[str]") -> str:
        found, name = match.group(0), match.group(1)
        if name is None:
            if found.startswith("{#") and len(found) > 2:
                return ""
            raise _Unread
        if name not in values:
            missing.append(name)
            return ""
        value = values[name]
        json.loads(json.dumps(value), parse_int=_refuse_inexact, parse_float=_refuse_inexact, parse_constant=_refuse_inexact)
        if match.group(2) is not None:
            forms.add("json")
            return json.dumps(value)
        forms.add("text")
        if isinstance(value, str):
            return value
        if type(value) is int or (isinstance(value, float) and value.is_integer()):
            return str(int(value))
        raise _Unread

    text = _TEMPLATE.sub(take, written)
    if missing:
        return False
    if "json" not in forms:
        return isinstance(sent, str) and sent == text
    if "text" in forms or not isinstance(sent, str):
        raise _Unread
    try:
        released = json.loads(text)
    except ValueError as error:
        raise _Unread from error
    try:
        came = json.loads(sent)
    except ValueError:
        return False
    return _exact(came) == _exact(released)


def _not_carried(written: Any, sent: Any, stop: str) -> List[str]:
    """What of a sent input is not what the step's written input makes of the values the stop shows."""
    values = _json(stop)
    values = values if isinstance(values, dict) else {}
    if not (isinstance(written, dict) and isinstance(sent, dict) and written.keys() == sent.keys()):
        written, sent = {"input": written}, {"input": sent}
    found = []
    for name, piece in written.items():
        try:
            if not _made(piece, sent[name], values):
                found.append(f"sends {name}, which the stop answered before it does not carry")
        except _Unread:
            found.append(f"writes {name} in a form the host does not read")
    return found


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
                problems += [f"{step} {found}" for found in _not_carried(written.get(step), sent, shown)]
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


class StandIn:
    """Stands in for Cinatra: records the call of each step and answers it as the scenario says."""

    def __init__(self, scenario: Dict[str, Any]) -> None:
        self.record: List[tuple] = []
        self._fixed = {step: entry.get("answer", {}) for step, entry in scenario.get("steps", {}).items()}
        self._in_order: Dict[str, List[Any]] = {}
        for call in scenario.get("outsideCalls", []):
            self._in_order.setdefault(call["step"], []).append(call.get("answer", {}))

    def answer(self, request: Any) -> Any:
        import httpx

        import waiting_calls

        # The runtime's own two calls, no step's: this host keeps nothing, and no call waits.
        if request.url.path == "/api/agents/waiting-conversation":
            return httpx.Response(404)
        if request.url.path == waiting_calls.HOST_PATH:
            return httpx.Response(200, json={"waiting": False})
        request.read()
        body = _json(request.content.decode("utf-8", "replace"))
        body = body if isinstance(body, dict) else {}
        # A context step names itself in a header of its own.
        step = (
            request.headers.get("X-Cinatra-Step-Node")
            or request.headers.get("X-Cinatra-Context-Node")
            or request.url.path
        )
        self.record.append(("call", step, body.get("tool"), body.get("input")))
        queued = self._in_order.get(step)
        if queued:
            return httpx.Response(200, json=queued.pop(0) if len(queued) > 1 else queued[0])
        return httpx.Response(200, json=self._fixed.get(step, {}))


def run(scenario: Dict[str, Any], pack: Path, monkeypatch: Any, root: Path) -> List[tuple]:
    """Mount a copy of ``pack`` alone under ``root``, run it as the scenario says and record it."""
    import httpx
    from starlette.testclient import TestClient

    import agent_loader

    from .test_bridge_declared_failure_no_retry import ATTEST_KEY, _Mounted, _patch_both

    copy = root / pack.parent.name / pack.name
    shutil.copytree(pack / "cinatra", copy / "cinatra")
    shutil.copy(pack / "package.json", copy / "package.json")
    stand_in = StandIn(scenario)
    record = stand_in.record

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *args, **kwargs: real_client(*args, **{**kwargs, "transport": httpx.MockTransport(stand_in.answer)}),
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
