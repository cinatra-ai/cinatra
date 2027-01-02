"""Regression test for `wayflow-docker-no-start`.

Mount-loads every discoverable ``oas.json`` through AgentSpecLoader the SAME way
``agent_loader._mount_one_sync`` does at container start — i.e. through the real
pre-load pipeline (context-subflow injection → HITL gate reconcile →
placeholder substitution), not a bare ``AgentSpecLoader().load_json``. Loading
the raw OAS directly diverges from the runtime path and would (a) false-fail on
the #1794 declared-inputs HITL gate form (repaired at load by
``_reconcile_input_message_gates``, cinatra#1830) and (b) miss any failure the
injection step introduces.

This catches whole-stack startup failures (the boolean-vs-string
``InputMessageNode.outputs`` mismatch that broke 6 of 7 wayflow containers; the
declared-gate-input rejection of cinatra#1830).

Discovery reuses the runtime's OWN ``agent_loader.discover_agents`` two-level
walk (``<agents_dir>/<vendor>/<slug>/cinatra/oas.json``) so the guard can never
drift from the set the loader actually mounts. By default it scans the in-repo
multi-vendor ``extensions`` root — the exact tree docker-compose bind-mounts at
``/agents``. Set ``CINATRA_AGENTS_DIR`` to the INSTALLED standalone-extension
tree (the very path the container mounts at ``/agents``, materialized from the
dev-lock) so CI exercises the exact installed OAS artifacts rather than only the
vendored copies — closing the "vendored ≠ installed" gap called out in
cinatra#1830. The ``agents-run``/``works-after`` container CI points this at the
mounted ``/agents`` tree (see ``scripts/ci/works-after/wayflow.sh``), so the same
``CINATRA_AGENTS_DIR`` value drives both the runtime boot and this guard.

An agent whose gate is a KNOWN, separately-tracked mount failure is allowlisted
as a strict ``xfail`` (see ``_KNOWN_FAILING_GATE_AGENTS``) so its red stays
VISIBLE without failing the whole guard — and a surprise PASS forces the entry's
removal.

Runs only where wayflowcore + pyagentspec are installed. Skipped otherwise.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
from pathlib import Path

import pytest

_ENV_DIR = os.environ.get("CINATRA_AGENTS_DIR")
_HERE = Path(__file__).resolve()
# parents[3] = repo root when this file lives at ``<repo>/docker/wayflow/tests/``.
# In the wayflow image the file lives at ``/app/tests/`` (only two levels deep),
# so ``parents[3]`` would IndexError at import — guard it. The container ALWAYS
# sets ``CINATRA_AGENTS_DIR=/agents``, so the repo-root default is never needed
# there; a shallow mount with no override simply has nothing to scan.
_REPO_ROOT = _HERE.parents[3] if len(_HERE.parents) > 3 else None
if _ENV_DIR:
    AGENTS_DIR = Path(_ENV_DIR)
elif _REPO_ROOT is not None:
    # Default to the multi-vendor ``extensions`` root — the SAME tree
    # docker-compose bind-mounts at ``/agents`` and that ``discover_agents``
    # two-level-walks.
    AGENTS_DIR = _REPO_ROOT / "extensions"
else:
    AGENTS_DIR = Path("/__no_agents_dir__")  # shallow mount, no override → inert

try:
    from wayflowcore.agentspec import AgentSpecLoader  # type: ignore[import-not-found]
except Exception:  # pragma: no cover — runs only inside the container
    AgentSpecLoader = None  # type: ignore[assignment]

# Reuse the loader's own pre-load transforms + discovery so this guard tracks
# the exact runtime mount path. Guarded: agent_loader pulls in the full runtime
# import surface (starlette/uvicorn/wayflowcore), so on a host that lacks it the
# whole suite skips rather than erroring at collection.
try:
    import agent_loader  # type: ignore[import-not-found]
except Exception:  # pragma: no cover — runs only where the runtime deps exist
    agent_loader = None  # type: ignore[assignment]

try:  # context-subflow injection ships next to agent_loader in the image
    from context_subflow_injection import inject_context_subflows  # type: ignore[import-not-found]
except Exception:  # pragma: no cover
    inject_context_subflows = None  # type: ignore[assignment]


# Agents whose gate is KNOWN to still fail this mount guard, pending a separate
# fix — allowlisted as a strict ``xfail`` so the red stays VISIBLE (the suite
# reports it, it does not silently pass) while CI stays green, rather than
# masking it or hard-failing the whole guard. ``strict`` flips an unexpected
# PASS into a FAILURE, so the day a listed agent starts mounting this guard
# forces its allowlist entry to be removed.
#
# EMPTY. auditor-agent formerly sat here (cinatra#1625 / cinatra#1830). Both of
# its known ``review_gate`` forms mount, so no conditional is warranted:
#   - auditor-agent revision ``179a7d13`` declares NO gate ``inputs`` (the
#     renderer ``inputMessageSchema`` lives under ``metadata.cinatra``); with no
#     ``{{placeholder}}`` ``message`` pyagentspec 26.1.2 infers an empty input
#     set, so the gate mounts NATIVELY and ``_reconcile_input_message_gates``
#     (which only touches an ``InputMessageNode`` with non-empty ``inputs``) is a
#     no-op. A strict-xfail entry against this form XPASSes and FAILS the guard.
#   - the cinatra#1625 HITL gate re-encode moves those to declared,
#     DataFlowEdge-fed inputs with plain ``[A-Za-z_]\w*`` titles
#     (``prompts``/``preview``) — which the shim folds into a
#     ``PluginInputMessageNode`` ``message_template`` (covered by
#     test_input_message_gate_reconcile.py), so that form mounts too.
# A conditional xfail would have no failing state to represent and could conceal
# a future regression, so the entry is removed unconditionally.
#
# ``security-reviewer-agent`` also formerly sat here (cinatra#2140): the FIRST run
# of this guard against the real pinned extension tree — see the
# ``validate-wayflow-mount`` job in .github/workflows/validate-agents.yml, which
# that issue wired up — surfaced one genuine pre-existing mount failure. It was
# NOT a HITL-gate defect: at pin ``aa44488c`` the ``review`` node's ``data.system``
# prompt contained a LITERAL ``{{ ... }}`` inside prose ("interpolate untrusted
# input via ``{{ ... }}``"), which wayflowcore parses as a Jinja expression and
# rejects with ``TemplateSyntaxError: unexpected '.'`` — so the agent never
# mounted. The fix belonged in the agent repo and LANDED there
# (security-reviewer-agent#33, escaping the literal moustache example); the pin
# moved to ``8e978e46`` in the same core change that removes this entry, so the
# agent mounts and the strict xfail would XPASS-red. Removed exactly as designed:
# the allowlist never outlives the failure it records.
#
# The allowlist maps slug → a SUBSTRING of the expected failure, and the check is
# BOUNDED (below): only that exact failure xfails. A different exception on an
# allowlisted agent is a real FAILURE (a blanket slug xfail would have masked it),
# and an allowlisted agent that starts mounting fails too, forcing the entry out.
_KNOWN_FAILING_GATE_AGENTS: dict[str, str] = {}
_KNOWN_FAILING_REASON = (
    "known-failing mount (see _KNOWN_FAILING_GATE_AGENTS) — awaits a "
    "separately-tracked fix; the bounded xfail keeps the red visible without "
    "failing the guard, and only for the recorded failure."
)


def _agent_oas_params() -> list["pytest.ParameterSet"]:
    """Enumerate every mountable OAS via the runtime's own ``discover_agents``
    two-level walk, so the guard's parametrization is byte-identical to the set
    the loader mounts at boot. Each param is keyed by the canonical ``slug``
    (from ``metadata.cinatra.packageName``). A known-failing agent is NOT marked
    here: the xfail is applied in the test body so it can be bounded to the
    recorded failure instead of blanketing the slug."""
    # No point discovering (and parsing OAS) when the suite can't mount anyway —
    # keeps collection inert on a host missing the runtime deps.
    if agent_loader is None or AgentSpecLoader is None or not AGENTS_DIR.is_dir():
        return []
    out: list["pytest.ParameterSet"] = []
    for vendor, slug, oas_path, _sha in agent_loader.discover_agents(AGENTS_DIR):
        out.append(pytest.param(oas_path, slug, id=f"{vendor}/{slug}"))
    return out


def _runtime_preload(raw_text: str, label: str) -> str:
    """Apply the pre-``load_json`` transforms of ``_mount_one_sync``, in its
    order: the check of the AI steps as written (cinatra#6469), context-subflow
    injection, the publish gates (cinatra#4150), the optional steps
    (cinatra#6415), a waiting step after each AI step, HITL
    gate reconcile, then env substitution. It omits the bridge
    ``output_schema`` derivation (``_derive_bridge_output_schemas``), which
    only adds ``data.output_schema`` to model-bridge ApiNodes, and the check of
    the records of the context steps (``_refuse_unsigned_records``)."""
    parsed = json.loads(raw_text)
    if isinstance(parsed, dict):
        agent_loader._refuse_reserved_optional_constructs(parsed, label)
        agent_loader._waiting_calls.refuse_reserved_ids(parsed, label)
        agent_loader._waiting_calls.insert_waiting_steps(copy.deepcopy(parsed), label, agent_loader._signed_ai_steps(parsed))
        if inject_context_subflows is not None:
            composed, report = inject_context_subflows(parsed, label)
            if report:
                parsed = composed
        agent_loader._insert_publish_gates(parsed, label)
        agent_loader._wrap_optional_steps(parsed, label)
        agent_loader._waiting_calls.insert_waiting_steps(parsed, label, agent_loader._signed_ai_steps(parsed))
        agent_loader._reconcile_input_message_gates(parsed, label)
        raw_text = json.dumps(parsed)
    return agent_loader._substitute_placeholders(raw_text)


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize("oas_path,slug", _agent_oas_params())
def test_oas_loads_via_agentspec_loader(oas_path: Path, slug: str) -> None:
    """Each discoverable oas.json must mount through the real runtime pre-load
    pipeline + AgentSpecLoader without exception."""
    raw = oas_path.read_text(encoding="utf-8")
    label = oas_path.parent.parent.name
    substituted = _runtime_preload(raw, label)
    expected_failure = _KNOWN_FAILING_GATE_AGENTS.get(slug)
    try:
        agent = AgentSpecLoader().load_json(substituted)
    except Exception as exc:  # noqa: BLE001 — the message decides the verdict
        if expected_failure is not None and expected_failure in str(exc):
            pytest.xfail(f"{slug}: {_KNOWN_FAILING_REASON} [{expected_failure}]")
        raise
    assert agent is not None, f"AgentSpecLoader returned None for {oas_path}"
    if expected_failure is not None:
        pytest.fail(
            f"{slug} is in _KNOWN_FAILING_GATE_AGENTS but now mounts — remove its "
            f"entry (the allowlist must never outlive the failure it records)."
        )


# ---------------------------------------------------------------------------
# cinatra#4154 — the signed step id IS the flow document's node id.
#
# On a passthrough call to the application's own host (CINATRA_BASE_URL), the
# runtime signs the executing step's own id (`self.id`) when the bridge token,
# the attestation key, the run's context id and that step id are all set;
# otherwise it signs nothing (agent_loader.py, cinatra#3745). The application
# decides which package's tool a signed call reaches by finding that id in the
# INSTALLED flow document. That holds only if the real loader compiles each
# passthrough ApiNode to a step whose `id` is that node's own `id`. The
# structural pre-load transforms (context-subflow injection, the HITL gate
# reconcile and the bridge `output_schema` derivation) assign no existing
# node's `id`. The env substitution rewrites a placeholder in any string, an
# `id` included, so the test reads the document AFTER it, as the loader does.
# The mapping inside `AgentSpecLoader` is the library's, so it is pinned here,
# per mounted agent, after the same pre-load pipeline as the mount test above.
# That pipeline omits one of the four transforms of `_mount_one_sync`:
# `_derive_bridge_output_schemas` only adds `data.output_schema` to
# model-bridge ApiNodes and assigns no `id`.
#
# The test compares each passthrough node with its compiled step, not two sets
# of ids. A node is keyed by its `id`, the ids of the flows whose `nodes` hold
# it and a digest of its method, url and body; a compiled ApiCallStep by the
# same of its own (the flows whose `steps` hold it). The `name` is not in the
# key: the loader renames a step whose name an earlier node of the same flow
# already uses (`<name> 2`, wayflowcore's Flow conversion). So the test is red
# when a node has no compiled step of its id, when two different nodes compile
# under one id, and when a step carries the id of another node that differs
# from its own in flow, method, url or body (two ids swapped). It does not see
# a swap of two nodes equal in all three: they make the same call from the
# same flow. A reference under `$referenced_components` that no instantiated component
# reaches, and a node under `metadata`, compile to nothing and are not counted.
# The compiled walk follows every instance attribute of every wayflowcore
# object it reaches (a flow's `steps`, a sub-flow, an `AgentExecutionStep`'s
# `agent`, a tool), not a fixed list of attribute names. The synthetic tests at
# the end of this file pin those cases without wayflowcore.
#
# Where this can fail on the mounted tree: an agent whose document holds a
# passthrough node is red when its compiled steps do not match it. An agent
# with no passthrough node and no compiled passthrough step passes with two
# EMPTY sets, so a tree without such an agent proves nothing here (the
# single-agent fixture tree of the works-after proof is one). The one anchor is
# the outreach agent at the disk path `cinatra-ai/email-outreach-agent`: its
# document must hold the passthrough node `email-delivery-agent__file_recipients` and a
# compiled step must carry that id, so a walker that sees nothing is red there.
# In the mount-guard job, assert_mount_health.py requires that path in the tree
# before this file runs.
# ---------------------------------------------------------------------------

_PASSTHROUGH_PATH = "/agents/passthrough"
#: The disk label (`<vendor>/<slug dir>`, the basis of assert_mount_health.py's
#: REQUIRED_LABELS) of the agent that anchors the test, and its passthrough node.
_ANCHOR_DISK_LABEL = "cinatra-ai/email-outreach-agent"
_ANCHOR_NODE_ID = "email-delivery-agent__file_recipients"


def _passthrough_key(
    node_id: object, flows: object, method: object, url: object, data: object
) -> tuple:
    """`(id, flow ids, digest)`: the digest covers the method, the url and the
    body. A failure message prints only this key, never a substituted url or
    body."""
    if not data:
        body = None  # the loader passes an empty body on as None
    elif isinstance(data, bytes):
        body = ["bytes", data.decode("utf-8", "replace")]
    elif isinstance(data, str):
        body = ["str", data]
    else:
        body = ["json", data]
    material = json.dumps([method, url, body], sort_keys=True, default=repr)
    digest = hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]
    return (node_id, tuple(sorted(flows)), digest)  # type: ignore[call-overload]


def _oas_passthrough_nodes(doc: object) -> set[tuple]:
    """The key of every passthrough ApiNode an instantiated component of the
    pre-loaded document reaches. The walk starts at the root, follows each
    `$component_ref` into the referenced components (pyagentspec merges every
    level of `$referenced_components` into one map) and does not enter
    `$referenced_components` or `metadata` directly. An unresolved reference
    fails loudly."""
    refs: dict[str, object] = {}
    stack: list[object] = [doc]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            level = node.get("$referenced_components")
            if isinstance(level, dict):
                refs.update(level)
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)

    def resolve(entry: object) -> object:
        ref = entry.get("$component_ref") if isinstance(entry, dict) else None
        if not isinstance(ref, str):
            return entry
        assert ref in refs, f"`$component_ref` {ref!r} names no referenced component"
        return refs[ref]

    found: list[dict] = []
    owners: dict[int, set[str]] = {}
    seen: set[int] = set()
    pending: list[object] = [doc]
    while pending:
        node = resolve(pending.pop())
        if isinstance(node, list):
            pending.extend(node)
            continue
        if not isinstance(node, dict) or id(node) in seen:
            continue
        seen.add(id(node))
        members = node.get("nodes")
        if isinstance(members, list) and isinstance(node.get("id"), str):
            for entry in members:
                owners.setdefault(id(resolve(entry)), set()).add(node["id"])
        if (
            node.get("component_type") == "ApiNode"
            and isinstance(node.get("id"), str)
            and _PASSTHROUGH_PATH in str(node.get("url", ""))
        ):
            found.append(node)
        pending.extend(v for k, v in node.items() if k not in ("$referenced_components", "metadata"))
    return {
        _passthrough_key(
            n["id"], owners.get(id(n), set()), n.get("http_method"), n.get("url"), n.get("data")
        )
        for n in found
    }


def _is_wayflowcore_object(obj: object) -> bool:
    return type(obj).__module__.split(".", 1)[0] == "wayflowcore"


def _compiled_passthrough_steps(
    agent: object,
    *,
    api_call_step_cls: type | None = None,
    is_runtime_object=_is_wayflowcore_object,
) -> set[tuple]:
    """The key of every compiled ApiCallStep on the passthrough road. The walk
    follows every instance attribute of every runtime object it reaches, and
    the values of every list, tuple, set and dict among them."""
    if api_call_step_cls is None:
        from wayflowcore.steps import ApiCallStep as api_call_step_cls  # type: ignore[import-not-found]

    found: list[object] = []
    owners: dict[int, set[str]] = {}
    pending: list[object] = [agent]
    seen: set[int] = set()
    while pending:
        obj = pending.pop()
        if obj is None or isinstance(obj, (str, bytes, int, float)) or id(obj) in seen:
            continue
        seen.add(id(obj))
        if isinstance(obj, dict):
            pending.extend(obj.values())
            continue
        if isinstance(obj, (list, tuple, set, frozenset)):
            pending.extend(obj)
            continue
        if not is_runtime_object(obj):
            continue
        if isinstance(obj, api_call_step_cls) and _PASSTHROUGH_PATH in str(getattr(obj, "url", "")):
            found.append(obj)
        attrs = getattr(obj, "__dict__", None)
        if not isinstance(attrs, dict):
            continue
        held = attrs.get("steps")
        flow_id = attrs.get("id")
        if isinstance(flow_id, str) and isinstance(held, (dict, list, tuple)):
            for step in held.values() if isinstance(held, dict) else held:
                owners.setdefault(id(step), set()).add(flow_id)
        pending.extend(attrs.values())
    return {
        _passthrough_key(
            getattr(s, "id", None),
            owners.get(id(s), set()),
            getattr(s, "method", None),
            getattr(s, "url", None),
            getattr(s, "data", None),
        )
        for s in found
    }


def _passthrough_mismatch(doc: object, agent: object, **walk: object) -> str | None:
    """None when every passthrough node of `doc` has exactly its compiled step
    in `agent` and no compiled step is left over; otherwise what differs."""
    expected = _oas_passthrough_nodes(doc)
    compiled = _compiled_passthrough_steps(agent, **walk)  # type: ignore[arg-type]
    if compiled == expected:
        return None
    return (
        f"only in the document: {sorted(expected - compiled, key=repr)}; "
        f"only compiled: {sorted(compiled - expected, key=repr)} "
        "(key: id, flow ids, digest of method, url and body)"
    )


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize("oas_path,slug", _agent_oas_params())
def test_passthrough_step_ids_are_the_document_node_ids(oas_path: Path, slug: str) -> None:
    """cinatra#4154: each passthrough ApiNode compiles to a step whose `id` is the
    node's own id, so the signed step id re-anchors in the installed document."""
    if slug in _KNOWN_FAILING_GATE_AGENTS:
        pytest.skip(f"{slug} does not mount (see _KNOWN_FAILING_GATE_AGENTS)")
    raw = oas_path.read_text(encoding="utf-8")
    label = oas_path.parent.parent.name
    substituted = _runtime_preload(raw, label)
    doc = json.loads(substituted)
    agent = AgentSpecLoader().load_json(substituted)
    mismatch = _passthrough_mismatch(doc, agent)
    assert mismatch is None, f"{slug}: compiled passthrough steps differ from the document's nodes: {mismatch}"
    if f"{oas_path.parents[2].name}/{oas_path.parents[1].name}" == _ANCHOR_DISK_LABEL:
        assert _ANCHOR_NODE_ID in {key[0] for key in _oas_passthrough_nodes(doc)}, (
            f"{_ANCHOR_DISK_LABEL}: the document holds no passthrough node `{_ANCHOR_NODE_ID}`, "
            "so the test has no non-empty anchor (cinatra#4154)"
        )
        assert _ANCHOR_NODE_ID in {key[0] for key in _compiled_passthrough_steps(agent)}, (
            f"{_ANCHOR_DISK_LABEL}: the embedded delivery step `{_ANCHOR_NODE_ID}` must compile "
            "to a step of that id (cinatra#4154)"
        )


# ---------------------------------------------------------------------------
# cinatra#4154 — synthetic cases of the two walks. They need no wayflowcore: the
# compiled side is built from the stand-in classes below, which the walk is
# told to treat as the runtime's ApiCallStep and runtime objects.
# ---------------------------------------------------------------------------

_SYN_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough"


class _SynRuntime:
    def __init__(self, **attrs: object) -> None:
        self.__dict__.update(attrs)


class _SynApiCallStep(_SynRuntime):
    pass


_SYN_WALK = {"api_call_step_cls": _SynApiCallStep, "is_runtime_object": lambda o: isinstance(o, _SynRuntime)}


def _syn_node(node_id: str, name: str, tool: str) -> dict:
    return {
        "component_type": "ApiNode",
        "id": node_id,
        "name": name,
        "url": _SYN_URL,
        "http_method": "POST",
        "data": {"tool": tool, "args": "{{ args }}"},
    }


def _syn_step(node_id: str, name: str, tool: str) -> _SynApiCallStep:
    return _SynApiCallStep(
        id=node_id, name=name, url=_SYN_URL, method="POST", data={"tool": tool, "args": "{{ args }}"}
    )


def _syn_flow(flow_id: str, *members: dict) -> dict:
    return {"component_type": "Flow", "id": flow_id, "name": flow_id, "nodes": [{"$component_ref": m["id"]} for m in members]}


def _syn_doc(*nodes: dict, extra_refs: dict | None = None) -> dict:
    doc = _syn_flow("root", *nodes)
    doc["$referenced_components"] = {n["id"]: n for n in nodes}
    doc["$referenced_components"].update(extra_refs or {})
    return doc


def test_synthetic_passthrough_nodes_that_compile_to_their_own_steps_match() -> None:
    doc = _syn_doc(_syn_node("a", "send_a", "tool_a"), _syn_node("b", "send_b", "tool_b"))
    agent = _SynRuntime(
        id="root", steps={"send_a": _syn_step("a", "send_a", "tool_a"), "send_b": _syn_step("b", "send_b", "tool_b")}
    )
    assert _passthrough_mismatch(doc, agent, **_SYN_WALK) is None


def test_synthetic_two_swapped_step_ids_are_red() -> None:
    doc = _syn_doc(_syn_node("a", "send_a", "tool_a"), _syn_node("b", "send_b", "tool_b"))
    agent = _SynRuntime(
        id="root", steps={"send_a": _syn_step("b", "send_a", "tool_a"), "send_b": _syn_step("a", "send_b", "tool_b")}
    )
    assert _passthrough_mismatch(doc, agent, **_SYN_WALK) is not None


def test_synthetic_swapped_ids_of_equal_nodes_in_two_flows_are_red() -> None:
    x, y = _syn_node("x-send", "send", "tool"), _syn_node("y-send", "send", "tool")
    doc = _syn_flow("root")
    doc["nodes"] = [{"$component_ref": "fx"}, {"$component_ref": "fy"}]
    doc["$referenced_components"] = {
        "fx": {"component_type": "FlowNode", "id": "fx", "name": "fx", "subflow": {"$component_ref": "flow_x"}},
        "fy": {"component_type": "FlowNode", "id": "fy", "name": "fy", "subflow": {"$component_ref": "flow_y"}},
        "flow_x": _syn_flow("flow_x", x),
        "flow_y": _syn_flow("flow_y", y),
        "x-send": x,
        "y-send": y,
    }
    agent = _SynRuntime(
        id="root",
        steps={
            "fx": _SynRuntime(id="fx", flow=_SynRuntime(id="flow_x", steps={"send": _syn_step("y-send", "send", "tool")})),
            "fy": _SynRuntime(id="fy", flow=_SynRuntime(id="flow_y", steps={"send": _syn_step("x-send", "send", "tool")})),
        },
    )
    assert _passthrough_mismatch(doc, agent, **_SYN_WALK) is not None


def test_synthetic_a_step_the_loader_renamed_still_matches_its_node() -> None:
    # wayflowcore's Flow conversion names the second node of a flow that reuses a
    # name `<name> 2`; the step keeps the node's id, so it must still match.
    doc = _syn_doc(_syn_node("gate", "Campaign setup", "tool_g"), _syn_node("a", "Campaign setup", "tool_a"))
    agent = _SynRuntime(
        id="root",
        steps={
            "Campaign setup": _syn_step("gate", "Campaign setup", "tool_g"),
            "Campaign setup 2": _syn_step("a", "Campaign setup 2", "tool_a"),
        },
    )
    assert _passthrough_mismatch(doc, agent, **_SYN_WALK) is None


def test_synthetic_two_nodes_compiled_under_one_id_are_red() -> None:
    doc = _syn_doc(_syn_node("a", "send_a", "tool_a"), _syn_node("b", "send_b", "tool_b"))
    agent = _SynRuntime(
        id="root", steps={"send_a": _syn_step("a", "send_a", "tool_a"), "send_b": _syn_step("a", "send_b", "tool_b")}
    )
    assert _passthrough_mismatch(doc, agent, **_SYN_WALK) is not None


def test_synthetic_a_step_inside_an_agent_execution_step_is_walked() -> None:
    a = _syn_node("a", "send_a", "tool_a")
    doc = _syn_flow("root")
    doc["nodes"] = [{"$component_ref": "ask"}]
    doc["$referenced_components"] = {
        "ask": {
            "component_type": "AgentNode",
            "id": "ask",
            "name": "ask",
            "agent": {"component_type": "Agent", "id": "helper", "name": "helper", "tools": [{"flow": _syn_flow("inner", a)}]},
        },
        "a": a,
    }
    inner = _SynRuntime(id="inner", steps={"send_a": _syn_step("a", "send_a", "tool_a")})
    agent = _SynRuntime(id="root", steps={"ask": _SynRuntime(id="ask", agent=_SynRuntime(id="helper", tools=[_SynRuntime(flow=inner)]))})
    assert _passthrough_mismatch(doc, agent, **_SYN_WALK) is None


def test_synthetic_an_unused_referenced_node_is_not_counted() -> None:
    doc = _syn_doc(_syn_node("a", "send_a", "tool_a"), extra_refs={"dead": _syn_node("dead", "send_dead", "tool_d")})
    doc["metadata"] = {"copy": _syn_node("meta", "send_meta", "tool_m")}
    agent = _SynRuntime(id="root", steps={"send_a": _syn_step("a", "send_a", "tool_a")})
    assert _passthrough_mismatch(doc, agent, **_SYN_WALK) is None


def test_synthetic_an_unresolved_reference_fails_loudly() -> None:
    doc = _syn_doc(_syn_node("a", "send_a", "tool_a"))
    doc["nodes"].append({"$component_ref": "missing"})
    agent = _SynRuntime(id="root", steps={"send_a": _syn_step("a", "send_a", "tool_a")})
    with pytest.raises(AssertionError, match="names no referenced component"):
        _passthrough_mismatch(doc, agent, **_SYN_WALK)


# cinatra#6415 stage 5 — the blog pipeline reads the company's web page in a step
# that may fail without stopping the run (`metadata.cinatra.optional` on its
# FlowNode `website_flow`: could_not_run and reported_failure, the empty list as
# the default of `items`). The loader wraps that step in a catch node at mount.
# This pins it on the real pack of the tree the guard mounts: the step is
# declared, the loader wraps exactly it, the catch names those two failures and
# nothing else, and the wrapped flow still mounts.
_WEBSITE_STEP = "website_flow"


def _website_reading_oas_paths(agents_dir: Path | None = None) -> list[Path]:
    """The flows of the mounted tree that have the website reading step: each `<vendor>/<slug>/cinatra/oas.json`
    is parsed, and only a document with a component of that id counts (the step id is the key, not the pack
    that contains it; a file that only names it in a field or a text does not count)."""
    root = AGENTS_DIR if agents_dir is None else agents_dir
    if not root.is_dir():
        return []
    paths: list[Path] = []
    for oas_path in sorted(root.glob("*/*/cinatra/oas.json")):
        try:
            doc = json.loads(oas_path.read_text(encoding="utf-8"))
        except ValueError:
            continue
        if _flow_nodes_with_id(doc, _WEBSITE_STEP):
            paths.append(oas_path)
    return paths


def _flow_nodes_with_id(doc: object, node_id: str) -> list[dict]:
    """Every component of that id under any `$referenced_components`, through any nesting."""
    found: list[dict] = []
    stack: list[object] = [doc]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            refs = node.get("$referenced_components")
            if isinstance(refs, dict) and isinstance(refs.get(node_id), dict):
                found.append(refs[node_id])
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return found


def _find_in_refs(doc: object, component_id: str) -> dict:
    nodes = _flow_nodes_with_id(doc, component_id)
    assert nodes, f"no component {component_id!r}"
    return nodes[0]


def test_a_file_that_only_names_the_website_step_is_not_one_that_has_it(tmp_path: Path) -> None:
    def write(vendor: str, slug: str, doc: dict) -> None:
        folder = tmp_path / vendor / slug / "cinatra"
        folder.mkdir(parents=True)
        (folder / "oas.json").write_text(json.dumps(doc), encoding="utf-8")

    write("v", "with-step", {"$referenced_components": {_WEBSITE_STEP: {"component_type": "FlowNode", "id": _WEBSITE_STEP}}})
    # A valid agent that carries the same text as a name, and no such step, does not count.
    write("v", "name-only", {"name": _WEBSITE_STEP, "$referenced_components": {"other": {"component_type": "FlowNode", "id": "other"}}})
    write("v", "no-mention", {"$referenced_components": {}})
    found = _website_reading_oas_paths(tmp_path)
    assert [path.parts[-3] for path in found] == ["with-step"]


@pytest.mark.skipif(
    AgentSpecLoader is None or agent_loader is None,
    reason="wayflowcore not installed (run inside the wayflow image)",
)
def test_the_website_reading_of_the_blog_pipeline_is_wrapped_as_optional() -> None:
    if not (AGENTS_DIR / _ANCHOR_DISK_LABEL / "cinatra" / "oas.json").is_file():
        pytest.skip("not the pinned tree (the anchor agent is absent); the mount guard tree contains the blog pipeline")
    oas_paths = _website_reading_oas_paths()
    assert len(oas_paths) == 1, f"the pinned tree must have exactly one flow with the website reading step: found {len(oas_paths)}"
    oas_path = oas_paths[0]
    label = "/".join(oas_path.parts[-4:-2])
    parsed = json.loads(oas_path.read_text(encoding="utf-8"))
    nodes = _flow_nodes_with_id(parsed, _WEBSITE_STEP)
    assert len(nodes) == 1, "the flow has exactly one website reading step"
    step = nodes[0]
    assert step["component_type"] == "FlowNode"
    declared = ((step.get("metadata") or {}).get("cinatra") or {}).get("optional")
    assert declared is not None, "the website reading is not declared optional"
    assert sorted(declared["tolerates"]) == ["could_not_run", "reported_failure"]
    # A page that gives no cues leaves the image step the empty list, not a missing value.
    assert declared["defaults"] == {"items": []}

    # The mount's own order: the reserved-construct refusal, context-subflow
    # injection, the publish gates, the optional-step wrapping, then the HITL
    # gate reconcile.
    agent_loader._refuse_reserved_optional_constructs(parsed, label)
    if inject_context_subflows is not None:
        composed, report = inject_context_subflows(parsed, label)
        if report:
            parsed = composed
    agent_loader._insert_publish_gates(parsed, label)
    wrapped = agent_loader._wrap_optional_steps(parsed, label)
    entries = [entry for entry in wrapped if entry["node"] == _WEBSITE_STEP]
    assert len(entries) == 1, "the loader did not wrap the website reading exactly once"
    entry = entries[0]
    assert entry["wrapper"] == agent_loader.OPTIONAL_STEP_ID_PREFIX + _WEBSITE_STEP
    assert sorted(entry["tolerates"]) == ["could_not_run", "reported_failure"] and entry["outputs"] == ["items"]
    catch = _find_in_refs(parsed, entry["wrapper"])
    assert catch["component_type"] == "PluginCatchExceptionNode"
    assert catch["except_on"] == {
        agent_loader.OPTIONAL_COULD_NOT_RUN_CLASS: agent_loader.OPTIONAL_TOLERATED_BRANCH,
        agent_loader.OPTIONAL_REPORTED_FAILURE_CLASS: agent_loader.OPTIONAL_TOLERATED_BRANCH,
    }
    assert catch["catch_all_exceptions"] is False
    items = [o for o in catch["outputs"] if o["title"] == "items"]
    assert len(items) == 1 and "default" in items[0] and items[0]["default"] == []
    # The reading runs inside the catch node, by reference.
    assert {"$component_ref": _WEBSITE_STEP} in catch["flow"]["nodes"]

    reconciled = json.loads(json.dumps(parsed))
    agent_loader._reconcile_input_message_gates(reconciled, label)
    flow, _ = agent_loader._load_flow_text(AgentSpecLoader(), json.dumps(reconciled))
    assert flow is not None


# cinatra#4150 PR 4 (A1-A3 in the runtime). The shared parity fixture holds
# made-up flows, none a copy of an agent of the tree; each agent declares
# `metadata.cinatra.publishes` itself. Each flow must load through the same
# pre-load pipeline with one gate in front of each declared step, the gates must
# be the ids the host derives from the compiler's publishingSteps (the fixture
# lists them; packages/agents/src/__tests__/publish-gate-parity.test.ts reads the
# same file), and the loaded flow must no longer be API-only.
_PARITY_FIXTURE = _HERE.parent / "fixtures" / "publish_gate_parity.json"


def _publish_gate_params() -> list["pytest.ParameterSet"]:
    if not _PARITY_FIXTURE.is_file():
        return []
    doc = json.loads(_PARITY_FIXTURE.read_text(encoding="utf-8"))
    return [pytest.param(doc["gatePrefix"], case, id=case["name"]) for case in doc["flows"]]


@pytest.mark.skipif(
    AgentSpecLoader is None or agent_loader is None,
    reason="wayflowcore not installed (run inside the wayflow image)",
)
@pytest.mark.parametrize("prefix,case", _publish_gate_params())
def test_a_declared_publishing_step_loads_behind_its_gate(prefix: str, case: dict) -> None:
    flow = AgentSpecLoader().load_json(_runtime_preload(json.dumps(case["flow"]), case["name"]))
    assert agent_loader._is_apinode_only_flow(flow) is False
    gates = sorted(name for name in flow.steps if name.startswith(prefix))
    assert gates == sorted(prefix + step for step in case["publishingSteps"])
    for gate in gates:
        assert type(flow.steps[gate]).__name__ == "InputMessageStep"


# ---------------------------------------------------------------------------
# cinatra#6415 stage 5 — an agent that reads the sending addresses to offer them
# declares that read optional (`metadata.cinatra.optional`, could_not_run, no
# items list as the default). The loader wraps that step in a catch node at
# mount. This pins it on every real agent of the tree the guard mounts that
# makes the call (the tool the email connector registers as a read step): the
# call is declared, the loader wraps exactly it, the catch names only a call
# that could not run, and the wrapped flow still mounts.
# ---------------------------------------------------------------------------

_SENDER_READ_TOOL = "email_sender_addresses_list"


def _sender_read_params() -> list["pytest.ParameterSet"]:
    # A plain walk of `<vendor>/<slug>/cinatra/oas.json`, not `discover_agents`: that
    # one also asks for each agent's published marker, which this test does not need.
    if agent_loader is None or not AGENTS_DIR.is_dir():
        return []
    out: list["pytest.ParameterSet"] = []
    for oas_path in sorted(AGENTS_DIR.glob("*/*/cinatra/oas.json")):
        if _SENDER_READ_TOOL in oas_path.read_text(encoding="utf-8"):
            out.append(pytest.param(oas_path, id="/".join(oas_path.parts[-4:-2])))
    return out


def _sender_read_nodes(doc: object) -> list[dict]:
    """Every ApiNode of the document that calls the sender read, through any nesting."""
    found: list[dict] = []
    stack: list[object] = [doc]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            data = node.get("data")
            if node.get("component_type") == "ApiNode" and isinstance(data, dict) and data.get("tool") == _SENDER_READ_TOOL:
                found.append(node)
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return found


#: The step ids of the sender reads the pinned tree holds: one in each of three agents, written as the
#: ids themselves (no pack name). A tree that holds the anchor agent below is the pinned tree; renaming
#: or removing the read in any one agent would otherwise leave it out of the parametrization unseen.
_EXPECTED_SENDER_READ_STEPS = ["from_list", "from_list", "sender_list"]


def test_the_pinned_tree_holds_exactly_the_three_expected_sender_reads() -> None:
    if not (AGENTS_DIR / _ANCHOR_DISK_LABEL / "cinatra" / "oas.json").is_file():
        pytest.skip("not the pinned tree (the anchor agent is absent); the mount guard's tree holds it")
    steps = sorted(
        node["id"]
        for oas_path in AGENTS_DIR.glob("*/*/cinatra/oas.json")
        for node in _sender_read_nodes(json.loads(oas_path.read_text(encoding="utf-8")))
    )
    assert steps == _EXPECTED_SENDER_READ_STEPS, (
        "the pinned tree must hold the three sender reads (a renamed or removed one drops its agent "
        f"from the wrapping test): found {steps}"
    )


@pytest.mark.skipif(agent_loader is None, reason="the runtime deps are not installed (run inside the wayflow image)")
@pytest.mark.parametrize("oas_path", _sender_read_params())
def test_the_sender_read_of_an_agent_is_wrapped_as_optional(oas_path: Path) -> None:
    label = oas_path.parent.parent.name
    parsed = json.loads(oas_path.read_text(encoding="utf-8"))
    reads = _sender_read_nodes(parsed)
    assert reads, "the agent names the sender read tool but holds no step that calls it"
    for node in reads:
        declared = ((node.get("metadata") or {}).get("cinatra") or {}).get("optional")
        assert declared is not None, f"the sender read {node.get('id')!r} is not declared optional"
        assert declared["tolerates"] == ["could_not_run"]
        # A read that could not run leaves no list: the default is none, not an empty list.
        assert declared["defaults"] == {"items": None}

    # The mount's own order: the reserved-construct refusal, context-subflow
    # injection, the publish gates, the optional-step wrapping, then the HITL
    # gate reconcile.
    agent_loader._refuse_reserved_optional_constructs(parsed, label)
    if inject_context_subflows is not None:
        composed, report = inject_context_subflows(parsed, label)
        if report:
            parsed = composed
    agent_loader._insert_publish_gates(parsed, label)
    wrapped = agent_loader._wrap_optional_steps(parsed, label)
    wrapped_nodes = {entry["node"]: entry for entry in wrapped}
    for node in reads:
        entry = wrapped_nodes.get(node["id"])
        assert entry is not None, f"the loader did not wrap the sender read {node['id']!r}"
        assert entry["wrapper"] == agent_loader.OPTIONAL_STEP_ID_PREFIX + node["id"]
        assert entry["tolerates"] == ["could_not_run"] and entry["outputs"] == ["items"]
        catch = _find_component(parsed, entry["wrapper"])
        assert catch["component_type"] == "PluginCatchExceptionNode"
        assert catch["except_on"] == {agent_loader.OPTIONAL_COULD_NOT_RUN_CLASS: agent_loader.OPTIONAL_TOLERATED_BRANCH}
        assert catch["catch_all_exceptions"] is False
        items = [o for o in catch["outputs"] if o["title"] == "items"]
        assert len(items) == 1 and "default" in items[0] and items[0]["default"] is None
        # The read runs inside the catch node, by reference.
        assert {"$component_ref": node["id"]} in catch["flow"]["nodes"]

    if AgentSpecLoader is not None:
        reconciled = copy.deepcopy(parsed)
        agent_loader._reconcile_input_message_gates(reconciled, label)
        flow, _ = agent_loader._load_flow_text(AgentSpecLoader(), json.dumps(reconciled))
        assert flow is not None


def _find_component(doc: object, component_id: str) -> dict:
    """The component of that key under any `$referenced_components` of the document."""
    stack: list[object] = [doc]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            refs = node.get("$referenced_components")
            if isinstance(refs, dict) and isinstance(refs.get(component_id), dict):
                return refs[component_id]
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    raise AssertionError(f"no component {component_id!r}")


# ---------------------------------------------------------------------------
# cinatra#6476 — every loaded flow has the waiting step after each AI step.
#
# The check reads the flow objects the runtime library built: the `steps` and
# `control_flow_edges` of the loaded flow and of every flow inside it. It does
# not ask `waiting_calls` which steps it changed. Which step is an AI step is
# the loader's rule: the runtime signs the identity of a call, and so can be
# left with calls that wait, only for an ApiCallStep whose node WROTE the model
# route's url (`_record_written_url`, `_step_host_route`) and whose id it signs
# (`_step_proof`: no line break, a bounded length).
# The step that follows must be the input step with WAITING_STEP_ID_PREFIX and
# the AI step's id: only that one asks about this AI step.
# Not read: a way on after an AI step raised (a catch step around it), which is
# no control edge of the AI step's flow.
# ---------------------------------------------------------------------------


def _flows_of(loaded: object):
    """The loaded flow and every flow inside it, through every attribute of every
    object of the runtime library (a subclass of one counts)."""
    from wayflowcore.flow import Flow  # type: ignore[import-not-found]

    pending: list[object] = [loaded]
    seen: set[int] = set()
    while pending:
        obj = pending.pop()
        if obj is None or isinstance(obj, (str, bytes, int, float)) or id(obj) in seen:
            continue
        seen.add(id(obj))
        if isinstance(obj, dict):
            pending.extend(obj.values())
        elif isinstance(obj, (list, tuple, set, frozenset)):
            pending.extend(obj)
        elif any(base.__module__.split(".", 1)[0] == "wayflowcore" for base in type(obj).__mro__):
            if isinstance(obj, Flow):
                yield obj
            pending.extend(getattr(obj, "__dict__", {}).values())


def _ai_steps_and_the_unfollowed(loaded: object) -> tuple[list[str], list[str]]:
    """`(the ids of the AI steps, the ids of those not followed by their waiting
    step)` of a flow `agent_loader._load_flow_text` loaded. An AI step is
    followed when it has a way out and every way out leads to its waiting step."""
    from wayflowcore.steps import ApiCallStep, InputMessageStep  # type: ignore[import-not-found]

    written = loaded._cinatra_written_api_node_urls  # type: ignore[attr-defined]
    base_url = os.environ.get("CINATRA_BASE_URL", "http://host.docker.internal:3000")
    signed_id = r"[^\r\n]{1,%d}" % agent_loader._RUN_SOURCE_PROOF_FIELD_MAX_CHARS
    ai_steps: list[str] = []
    unfollowed: list[str] = []
    for flow in _flows_of(loaded):
        for step in flow.steps.values():
            if not isinstance(step, ApiCallStep) or not re.fullmatch(signed_id, step.id):
                continue
            agent_loader._record_written_url(step, written.get(step.id))
            if agent_loader._step_host_route(step, step.url, base_url) != "llm-bridge":
                continue
            ai_steps.append(step.id)
            waiting = agent_loader._waiting_calls.WAITING_STEP_ID_PREFIX + step.id
            ways = [edge.destination_step for edge in flow.control_flow_edges if edge.source_step is step]
            if not ways or not all(isinstance(to, InputMessageStep) and to.id == waiting for to in ways):
                unfollowed.append(step.id)
    return sorted(ai_steps), sorted(unfollowed)


class _KeepingServer:
    def serve_agent(self, agent: object, url: str) -> None:
        self.agent = agent


def _mounted_flow(oas_path: Path, monkeypatch: pytest.MonkeyPatch) -> object:
    """The flow `_mount_one_sync` hands to the A2A server: every pass of the
    mount, then the runtime library's loader. No server and no app are built."""
    monkeypatch.setattr(agent_loader, "A2AServer", _KeepingServer)
    monkeypatch.setattr(agent_loader, "_discover_a2a_asgi_app", lambda server, label: object())
    mounted = agent_loader._mount_one_sync(
        AgentSpecLoader(),
        oas_path.parents[2].name,
        oas_path.parents[1].name,
        oas_path,
        hashlib.sha256(oas_path.read_bytes()).hexdigest(),
        "http://mount.test",
    )
    return mounted.server.agent


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize("oas_path,slug", _agent_oas_params())
def test_every_ai_step_of_a_mounted_agent_is_followed_by_its_waiting_step(
    oas_path: Path, slug: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    if slug in _KNOWN_FAILING_GATE_AGENTS:
        pytest.skip(f"{slug} does not mount (see _KNOWN_FAILING_GATE_AGENTS)")
    ai_steps, unfollowed = _ai_steps_and_the_unfollowed(_mounted_flow(oas_path, monkeypatch))
    assert unfollowed == [], f"{slug}: AI steps that are not followed by their waiting step: {unfollowed}"
    if f"{oas_path.parents[2].name}/{oas_path.parents[1].name}" == _ANCHOR_DISK_LABEL:
        assert ai_steps, f"{_ANCHOR_DISK_LABEL}: no AI step found, so the check proves nothing"


def _made_up_ai_step(name: str, url: str = "{{CINATRA_BASE_URL}}/api/llm-bridge") -> dict:
    return {"component_type": "ApiNode", "id": name, "name": name, "url": url, "http_method": "POST", "data": {"user": "write"}}


def _made_up_question(name: str) -> dict:
    return {"component_type": "InputMessageNode", "id": name, "name": name, "outputs": [{"title": "reply", "type": "string"}]}


def _made_up_flow(*steps: dict, flow_id: str = "made-up-6476") -> dict:
    """start -> the steps, in order -> end."""
    chain = [
        {"component_type": "StartNode", "id": f"{flow_id}_start", "name": f"{flow_id}_start"},
        *steps,
        {"component_type": "EndNode", "id": f"{flow_id}_end", "name": f"{flow_id}_end"},
    ]
    names = [step["id"] for step in chain]
    return {
        "agentspec_version": "26.1.0",
        "component_type": "Flow",
        "id": flow_id,
        "name": flow_id,
        "start_node": {"$component_ref": names[0]},
        "nodes": [{"$component_ref": name} for name in names],
        "control_flow_connections": [
            {"component_type": "ControlFlowEdge", "name": f"{a}>{b}", "from_node": {"$component_ref": a}, "to_node": {"$component_ref": b}}
            for a, b in zip(names, names[1:])
        ],
        "data_flow_connections": [],
        "$referenced_components": dict(zip(names, chain)),
    }


def _made_up_flow_inside(*steps: dict) -> dict:
    """A step that runs a flow of these steps."""
    inner = _made_up_flow(*steps, flow_id="inner")
    del inner["agentspec_version"]
    return {"component_type": "FlowNode", "id": "inside", "name": "inside", "subflow": inner}


def _loaded_made_up(*steps: dict) -> object:
    """A made-up flow as the loader gives it back, without the mount's passes:
    the waiting steps in it are the ones written here."""
    flow, _ = agent_loader._load_flow_text(AgentSpecLoader(), json.dumps(_made_up_flow(*steps)))
    return flow


_WAITS_FOR_DRAFT = "cinatra_waiting_calls__draft"
_WAITS_FOR_POLISH = "cinatra_waiting_calls__polish"
#: name -> (the steps of the flow, its AI steps, those the check names)
_MADE_UP_WAITING_CASES: dict[str, tuple[list[dict], list[str], list[str]]] = {
    "the waiting step follows": ([_made_up_ai_step("draft"), _made_up_question(_WAITS_FOR_DRAFT)], ["draft"], []),
    "no waiting step follows": ([_made_up_ai_step("draft")], ["draft"], ["draft"]),
    "a question of the agent follows": ([_made_up_ai_step("draft"), _made_up_question("ask")], ["draft"], ["draft"]),
    "the waiting step of another AI step follows": (
        [_made_up_ai_step("draft"), _made_up_question(_WAITS_FOR_POLISH), _made_up_ai_step("polish"), _made_up_question(_WAITS_FOR_DRAFT)],
        ["draft", "polish"],
        ["draft", "polish"],
    ),
    "a step of another kind has the waiting step's id": (
        [_made_up_ai_step("draft"), _made_up_ai_step(_WAITS_FOR_DRAFT, "{{CINATRA_BASE_URL}}/api/agents/passthrough")],
        ["draft"],
        ["draft"],
    ),
    "the waiting step stands in front": ([_made_up_question(_WAITS_FOR_DRAFT), _made_up_ai_step("draft")], ["draft"], ["draft"]),
    "a flow inside, with it": (
        [_made_up_flow_inside(_made_up_ai_step("draft"), _made_up_question(_WAITS_FOR_DRAFT))], ["draft"], []
    ),
    "a flow inside, without it": ([_made_up_flow_inside(_made_up_ai_step("draft"))], ["draft"], ["draft"]),
    "a call of another route": ([_made_up_ai_step("save", "{{CINATRA_BASE_URL}}/api/agents/passthrough")], [], []),
    "the model route written with its host": (
        [_made_up_ai_step("draft", "http://host.docker.internal:3000/api/llm-bridge")], [], []
    ),
    "an id the runtime does not sign": ([_made_up_ai_step("i" * 513)], [], []),
}


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize("case", sorted(_MADE_UP_WAITING_CASES))
def test_the_waiting_step_check_on_a_loaded_made_up_flow(case: str) -> None:
    steps, ai_steps, unfollowed = _MADE_UP_WAITING_CASES[case]
    assert _ai_steps_and_the_unfollowed(_loaded_made_up(*steps)) == (ai_steps, unfollowed)


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize("ways", ["a second way past the waiting step", "no way out"])
def test_the_waiting_step_check_reads_every_way_out(ways: str) -> None:
    # The runtime library refuses such documents, so the loaded flow is changed.
    from wayflowcore.controlconnection import ControlFlowEdge  # type: ignore[import-not-found]

    flow = _loaded_made_up(_made_up_ai_step("draft"), _made_up_question(_WAITS_FOR_DRAFT))
    steps = {step.id: step for step in flow.steps.values()}  # type: ignore[attr-defined]
    if ways == "no way out":
        flow.control_flow_edges[:] = [edge for edge in flow.control_flow_edges if edge.source_step is not steps["draft"]]  # type: ignore[attr-defined]
    else:
        flow.control_flow_edges.append(ControlFlowEdge(source_step=steps["draft"], destination_step=steps["made-up-6476_end"]))  # type: ignore[attr-defined]
    assert _ai_steps_and_the_unfollowed(flow) == (["draft"], ["draft"])


@pytest.mark.skipif(AgentSpecLoader is None, reason="wayflowcore not installed (run inside the wayflow image)")
@pytest.mark.parametrize(
    "with_the_pass,unfollowed",
    [(True, []), (False, ["deeper", "draft", "spare"])],
    ids=["as it is", "without its pass"],
)
def test_the_waiting_step_check_on_a_mounted_made_up_flow(
    with_the_pass: bool, unfollowed: list[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if not with_the_pass:
        monkeypatch.setattr(agent_loader._waiting_calls, "insert_waiting_steps", lambda doc, label, is_ai_step: [])
    # An AI step, one its agent declared optional (the mount wraps it) and one in a flow inside.
    spare = _made_up_ai_step("spare")
    spare["metadata"] = {"cinatra": {"riskClass": "read_only", "optional": {"tolerates": ["could_not_run"], "defaults": {}}}}
    oas_path = tmp_path / "vendor" / "made-up" / "cinatra" / "oas.json"
    oas_path.parent.mkdir(parents=True)
    doc = _made_up_flow(_made_up_ai_step("draft"), spare, _made_up_flow_inside(_made_up_ai_step("deeper")))
    oas_path.write_text(json.dumps(doc), encoding="utf-8")
    assert _ai_steps_and_the_unfollowed(_mounted_flow(oas_path, monkeypatch)) == (["deeper", "draft", "spare"], unfollowed)
