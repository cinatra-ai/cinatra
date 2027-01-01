"""cinatra#6469: a waiting step after each AI step of a flow.

An AI step can leave tool calls that wait for a person's approval. The loader
puts one step of its own after each AI step (``insert_waiting_steps``). When
that step is reached, it asks the application whether the AI step in front of
it left such calls (``ask``; the route is
src/app/api/agents/waiting-calls/route.ts). No: the flow goes on at once,
nothing is shown and nothing is added to the conversation. Yes: the task ends
failed with a code the application turns into the run's reason
(``StepLeftWaitingCalls``).

The step is an input step of the runtime library, the kind that can stop a
flow for a person. A flow gets it only here: a package that uses its names is
refused.
"""
from __future__ import annotations

import asyncio
from collections import ChainMap
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Tuple

from context_subflow_injection import _component_ref, _FlowIndex, _HOLDING_KEYS, _is_flow, _is_reference, _table

#: No id, name or title of a package begins with it.
_RESERVED = "cinatra_waiting_calls"
#: The id of a waiting step is this prefix and the id of the AI step in front of it.
WAITING_STEP_ID_PREFIX = "cinatra_waiting_calls__"
#: MUST equal the route src/app/api/agents/waiting-calls/route.ts.
HOST_PATH = "/api/agents/waiting-calls"
#: The code of the failed task. MUST equal STEP_LEFT_WAITING_CALLS_REFUSAL in
#: src/lib/agent-run-token.ts, which holds the sentence a person reads.
STEP_LEFT_WAITING_CALLS_REFUSAL = "step_left_waiting_calls"

#: The keys of a step that hold a flow the step runs.
_FLOW_KEYS = ("subflow", "flow", "subflows", "flows")
#: The edges of a flow, those that order the steps and those that carry values, and the keys of each that name a step.
_EDGE_ENDS = {"control_flow_connections": ("from_node", "to_node"), "data_flow_connections": ("source_node", "destination_node")}

#: The kind of edge each of these keys belongs to. In another component the format does not read it.
_KIND_OF_END = {end: kind for kind, ends in zip(("ControlFlowEdge", "DataFlowEdge"), _EDGE_ENDS.values()) for end in ends}

#: The one output an input step must have. Nothing reads it.
_OUTPUT = _RESERVED + "_answer"
#: A question that got no answer of the application is asked again after these seconds.
_ASK_AGAIN_AFTER = (0.5, 2.0)
_ASK_TIMEOUT_SECONDS = 30.0


class WaitingStepError(ValueError):
    """A flow in which a waiting step cannot be placed after each AI step."""


class StepLeftWaitingCalls(RuntimeError):
    """The AI step left calls that wait for a person."""

    def __init__(self, step_id: str) -> None:
        super().__init__(f"The AI step {_quote(step_id)} left calls that wait for a person's approval.")


class WaitingCallsUnread(RuntimeError):
    """The application did not say whether the AI step left waiting calls."""


def _quote(value: Any) -> str:
    text = value if isinstance(value, str) else repr(value)
    return repr(text[:512])  # The longest id the runtime signs. Escapes what is not printable.


def _written(value: Any) -> Iterator[Any]:
    """Every component and every name of a component, where the format holds one, as `_FlowIndex` reads the document:
    a table may stand beside a name too. A step's ``data`` and ``metadata`` may say anything and are not read."""
    if isinstance(value, list):
        for item in value:
            yield from _written(item)
    elif isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        yield value
        kind = value.get("component_type")
        held = [] if _is_reference(value) else [value[key] for key in _HOLDING_KEYS if key in value and _KIND_OF_END.get(key, kind) == kind]
        for item in [*_table(value).values(), *held]:
            yield from _written(item)


def refuse_reserved_ids(doc: Any, label: str) -> None:
    """Refuse an id, a name (also in a table, or one that names a component) and the id or title of an input or an output
    that begins as those of the added steps do. The loader calls it on the package as it was written: a later pass
    may take a component away."""
    for value in _written(doc):
        found = [_component_ref(value)]
        if isinstance(value, dict):
            found += [value.get("id"), value.get("name"), *_table(value)]
            for ports in (value.get("inputs"), value.get("outputs")):
                found += [port.get(key) for port in ports if isinstance(port, dict) for key in ("id", "title")] if isinstance(ports, list) else []
        for name in found:
            if isinstance(name, str) and name.startswith(_RESERVED):
                step = value.get("id") if isinstance(value, dict) else None
                of = f" of {_quote(step)}" if isinstance(step, str) and step != name else ""
                raise WaitingStepError(
                    f"{label}: RESERVED_NODE_ID: the name {_quote(name)}{of} begins with {_RESERVED!r}, which is kept for "
                    "the steps the service adds: give it another name."
                )


def insert_waiting_steps(doc: Any, label: str, is_ai_step: Callable[[Dict[str, Any]], bool]) -> List[str]:
    """Put a waiting step after each AI step of the flow and of every flow it holds.

    ``is_ai_step`` says it of an ApiNode. For each AI step: every
    control edge that leaves it now leaves the waiting step, and one new edge
    leads from the AI step to the waiting step. A branch stays as written: both
    steps have only "next". Data edges stay as they are.

    An AI step is written in one form: it stands once in the
    ``$referenced_components`` of its flow or of a component around it, its flow lists it once by that name, and
    every edge uses that name. The name may differ from the id of the step. A
    flow inside a flow is held by its name or in place.

    Refuses (WaitingStepError, before anything is changed) an AI step in
    another form, and one that a map or parallel step runs: such a step runs its
    flow several times or beside others, and a person cannot be asked in the
    middle of it. The same holds for an AI step in a flow that an agent or a
    context provider holds: it runs whenever that asks for it. And an AI step
    that has the id of another kind of component. The text names the step and
    says what to do.

    Changes ``doc`` in place. Returns the ids of the AI steps, in order.
    """
    if not isinstance(doc, dict):
        return []
    index = _FlowIndex(doc)
    #: The flow, the place of the step in its nodes, its name, its id and the table that holds it.
    plans: List[Tuple[Dict[str, Any], int, str, str, Dict[str, Any]]] = []
    seen: set = set()
    visited: List[Dict[str, Any]] = []

    def is_ai(node: Dict[str, Any]) -> bool:
        return node.get("component_type") == "ApiNode" and is_ai_step(node)

    def plan(flow: Dict[str, Any], scope: ChainMap, where: Optional[Tuple[str, str, str]]) -> None:
        """Find the AI steps of one flow, by its nodes and by its edges, and refuse what a waiting step cannot follow."""
        nodes = flow.get("nodes") or []
        ends = [edge[end] for key, names in _EDGE_ENDS.items() for edge in _edges_of(flow, key, index, scope) for end in names if end in edge]
        steps = {id(node): node for node in (index._named(entry, scope, "") for entry in [*nodes, *ends])
                 if node is not None and is_ai(node)}
        for step in steps.values():
            own = step.get("id")
            if where is not None:
                code, place, outer = where
                raise WaitingStepError(
                    f"{label}: AI_STEP_IN_{code}: the AI step {_quote(own)} runs inside {place} "
                    f"{_quote(outer)}, where a run cannot wait for a person. Move the AI step out of it: run it in front of or "
                    f"after {_quote(outer)}."
                )

            names = [_component_ref(entry) for entry in nodes if index._named(entry, scope, "") is step]
            name = names[0] if names else None
            by_name = {"$component_ref": name}
            home = next((table for table in scope.maps if name in table), {})

            def is_it(entry: Any) -> bool:
                ref = _component_ref(entry)
                found = index._named(entry, scope, "")
                return ref == name or (ref == own if found is None else found.get("id") == own and is_ai(found))

            if name is None or home.get(name) is not step or [entry for entry in nodes if is_it(entry)] != [by_name] or any(
                is_it(end) and end != by_name for end in ends
            ):
                raise WaitingStepError(
                    f"{label}: AI_STEP_NOT_BY_ONE_NAME: the AI step {_quote(own)} of the flow {_quote(flow.get('id'))} is written "
                    "in a form that is not supported: define it once in the $referenced_components of its flow or of the package, list it once in the nodes of "
                    "its flow by that name as a $component_ref, and use that name in the same way in every edge."
                )
            plans.append((flow, nodes.index(by_name), name, own, home))

    def visit(value: Any, around: ChainMap, where: Optional[Tuple[str, str, str]]) -> None:
        """Read what ``value``, written where ``around`` holds, is or names. ``where``: the place no run can wait in."""
        if isinstance(value, list):
            for item in value:
                visit(item, around, where)
            return
        component = index._named(value, around, "")
        if component is None or (id(component), where is None) in seen:
            return
        seen.add((id(component), where is None))
        visited.append(component)
        scope = index._scope_in(component)
        flow = _is_flow(component)
        name = str(component.get("id") or _component_ref(value))
        if flow:
            plan(component, scope, where)
        for key in _HOLDING_KEYS:
            if key not in component or key in _KIND_OF_END or (flow and key in _EDGE_ENDS):
                continue  # The edges of a flow are read below.
            if flow and key in ("start_node", "nodes"):
                visit(component[key], scope, where)
            elif key in _FLOW_KEYS and not flow and not _holds_for_an_agent(component):
                visit(component[key], scope, where or _no_wait_in(component, _component_ref(value) or name))
            else:
                visit(component[key], scope, where or ("AGENT", "a flow that is held by an agent or a context provider of", name))
        for key, ends in _EDGE_ENDS.items() if flow else ():  # An edge may name a step that ``nodes`` does not list.
            for edge in _edges_of(component, key, index, scope):
                visited.append(edge)
                visit([edge[end] for end in ends if end in edge], scope, where)

    visit(doc, ChainMap(), None)
    step_ids = {step_id for _, _, _, step_id, _ in plans}
    for other in visited:
        # The runtime builds one component for an id, of whatever kind, and uses it at each place that has the id.
        if other.get("id") in step_ids and not is_ai(other):
            raise WaitingStepError(
                f"{label}: AI_STEP_ID_NOT_ITS_OWN: the AI step {_quote(other['id'])} has the id of another component of the package "
                f"({other.get('component_type')}), and the service runs one of the two at both places: give the AI step an id of its own."
            )
    # From the last node to the first, so that a position stays right while nodes are added.
    for flow, position, name, step_id, home in sorted(plans, key=lambda planned: -planned[1]):
        waiting = WAITING_STEP_ID_PREFIX + name
        for edge in _edges_of(flow, "control_flow_connections", index, index._scope_in(flow)):
            if edge.get("from_node") == {"$component_ref": name}:
                edge["from_node"] = {"$component_ref": waiting}
        flow["control_flow_connections"] = [*(flow.get("control_flow_connections") or []), {
            "component_type": "ControlFlowEdge",
            "name": f"{name}__to__{waiting}",
            "from_node": {"$component_ref": name},
            "to_node": {"$component_ref": waiting},
        }]
        flow["nodes"].insert(position + 1, {"$component_ref": waiting})
        # Beside the AI step: two flows that share the step then share its waiting step, which is defined once.
        home[waiting] = {
            "component_type": "InputMessageNode",
            "id": WAITING_STEP_ID_PREFIX + step_id,
            "name": WAITING_STEP_ID_PREFIX + step_id,
            "description": "Host-owned step after an AI step: the application is asked here whether that step left waiting calls (cinatra#6469).",
            "outputs": [{"title": _OUTPUT, "type": "string"}],
        }
    return [step_id for _, _, _, step_id, _ in plans]


def _edges_of(flow: Dict[str, Any], key: str, index: _FlowIndex, scope: ChainMap) -> List[Dict[str, Any]]:
    return [edge for edge in (index._named(entry, scope, "") for entry in flow.get(key) or []) if edge is not None]


def _holds_for_an_agent(component: Dict[str, Any]) -> bool:
    """An agent or a context provider: it runs its flow when it asks for it, not as a step of the flow around it."""
    kind = component.get("component_type")
    return isinstance(kind, str) and ("Agent" in kind and not kind.endswith("Node") or "ContextProvider" in kind)


def _no_wait_in(step: Dict[str, Any], key: str) -> Optional[Tuple[str, str, str]]:
    kind = step.get("component_type")
    if isinstance(kind, str) and "Map" in kind:
        return ("MAP_STEP", "the map step", key)
    if isinstance(kind, str) and "Parallel" in kind:
        return ("PARALLEL_STEP", "the parallel step", key)
    return None


async def ask(base_url: str, headers: Mapping[str, str]) -> bool:
    """Whether the AI step whose signed identity ``headers`` carry left calls that wait.

    A connection that failed and an answer 5xx are asked again twice. Any other answer than 200 with a true or
    false ends the task (WaitingCallsUnread): the run does not go on without knowing."""
    import httpx

    why = ""
    for wait in (0.0, *_ASK_AGAIN_AFTER):
        await asyncio.sleep(wait)
        try:
            async with httpx.AsyncClient(timeout=_ASK_TIMEOUT_SECONDS) as client:
                answer = await client.post(base_url.rstrip("/") + HOST_PATH, headers=dict(headers))
        except httpx.HTTPError as exc:
            why = type(exc).__name__
            continue
        why = f"answer {answer.status_code}"
        if answer.status_code >= 500:
            continue
        if answer.status_code == 200:
            try:
                body = answer.json()
            except ValueError:
                body = None
            waiting = body.get("waiting") if isinstance(body, dict) else None
            if isinstance(waiting, bool):
                return waiting
        break
    raise WaitingCallsUnread(f"The application did not say whether the AI step left waiting calls ({why}).")
