"""Production multi-tenant WayFlow agent loader.

Hosts N WayFlow A2AServer instances behind ONE Starlette parent app, with each
agent mounted at `/agents/<vendor>/<slug>/`.

Architecture:

    Starlette parent app
        ├── Mount /agents/<vendor>/<slug>   →  A2AServer().get_app(...)   (one per agent)
        ├── Mount /agents/<vendor>/<slug>   →  A2AServer().get_app(...)
        └── Route /.health                  →  health()

Per-agent mounts isolate state: each A2AServer has its own task broker, worker,
storage, and AgentCard. The verified ASGI accessor on A2AServer 26.1.x is
`server.get_app(host, port)`.

Bridge-token patches are applied ONCE (idempotently, via the
`__cinatra_patched__` sentinel) before any agent is mounted. They mutate
class methods on ApiCallStep + httpx.AsyncClient + A2AAgent + A2AServer, so
a single application protects every A2AServer instance built afterwards.

`/.health` returns a degraded-aware shape:
    { "status": "ok"|"degraded", "agents": N, "failed": M, "failed_agents": [...] }
where `failed_agents` lists `<vendor>/<slug>` paths whose load raised.

Security-sensitive properties preserved from the legacy single-agent loader:
  - Path-traversal guard in discover_agents (resolved.relative_to(agents_base))
  - 1 MB OAS file size cap
  - No implicit `-agent` suffix probe
  - No hardcoded vendor name (multi-vendor agent layout)

Patches preserved (all use the `__cinatra_patched__` sentinel):
  - _patch_api_call_step_bridge_token (X-Cinatra-Bridge-Token on ApiCallStep)
  - _patch_a2a_agent_bridge_token (X-Cinatra-Bridge-Token on httpx.AsyncClient)
  - _patch_a2a_agent_no_shared_conversation (skip init messages)
  - _patch_serve_agent_flow_validation (ApiNode-only flow bypass)
  - ContextVar propagation (X-Cinatra-A2A-Context-Id on llm-bridge ApiNode calls)
  - _patch_pyagentspec_deserialization_error_mask (unmask pyagentspec
    26.1.0's `'error' required in context` TypeError so the real validation
    message reaches operators). Remove once pyagentspec ships the ctx=error
    fix and Dockerfile pyagentspec pin is bumped past it.

Startup guard (runs once after the patches inside `build_parent_app`):
  - _validate_live_class_names raises RuntimeError naming the wayflowcore
    version + every missing symbol if any of the patched methods or chat-step
    classes named in `_is_apinode_only_flow` have been renamed/removed. This
    catches the silent-failure surface where the predicate compares
    `type(step).__name__` to a hard-coded string set. When bumping wayflowcore, re-run
    `pytest docker/wayflow/tests/test_live_class_names.py` against the new
    pin before merging.

Other loader patches are intentionally out of scope here unless the runtime
surface they protect is present in this multi-tenant loader.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import contextvars
import copy
import datetime as _datetime
import hashlib
import hmac
import inspect
from types import MappingProxyType
from collections.abc import Mapping
import json
import os
import re
import tempfile
import time
import uuid
import urllib.parse as _urlparse
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Optional, Tuple

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Mount, Route

# cinatra#1194 — loader-owned context-subflow injection (ships next to this
# file in the image; see context_subflow_injection.py for the contract).
from context_subflow_injection import (
    CONTEXT_SUBFLOW_TEMPLATE_VERSION,
    inject_context_subflows,
)

# cinatra#4264 — the step snapshots a Regenerate reruns from (pure module next
# to this file in the image; see step_snapshot.py for the contract).
import step_snapshot as _step_snapshot

# cinatra#4264 B1b — the Regenerate segment run (pure module next to this file
# in the image; see regenerate_segment.py for the contract).
import regenerate_segment as _regenerate_segment

# cinatra#5989: the paused conversation of a waiting run, kept by the host.
import waiting_conversation as _waiting_conversation

# cinatra#6469: the step after each AI step that asks whether it left calls for a person.
import waiting_calls as _waiting_calls

try:  # pragma: no cover — exercised inside the Docker image only
    from wayflowcore.agentserver import A2AServer  # type: ignore[import-not-found]
    from wayflowcore.agentspec import AgentSpecLoader  # type: ignore[import-not-found]
except Exception:  # pragma: no cover — host-side typecheck fallback
    A2AServer = None  # type: ignore[assignment]
    AgentSpecLoader = None  # type: ignore[assignment,misc]


# ---------------------------------------------------------------------------
# ContextVar for propagating the current WayFlow task context_id to
# ApiCallStep._execute_request so it can inject X-Cinatra-A2A-Context-Id.
# ---------------------------------------------------------------------------

#: cinatra#3745: the source binding of the assistant that executes the current
#: task (set per task in the patched run_task, read when a step is signed).
_WAYFLOW_EXECUTED_SOURCE: contextvars.ContextVar[Optional[Mapping[str, str]]] = contextvars.ContextVar("_WAYFLOW_EXECUTED_SOURCE", default=None)
#: cinatra#5944: node id -> slot record for embedded agents that declare slots.
#: Records from one definition share a slots list. Encode only the record being signed.
_WAYFLOW_CONTEXT_RECORDS: contextvars.ContextVar[Mapping[str, Dict[str, Any]]] = contextvars.ContextVar(
    "_WAYFLOW_CONTEXT_RECORDS", default=MappingProxyType({})
)


def _set_context_records_for(assistant: Any) -> "contextvars.Token[Mapping[str, Dict[str, Any]]]":
    records = getattr(assistant, "_cinatra_context_records", None)
    return _WAYFLOW_CONTEXT_RECORDS.set(
        records if isinstance(records, MappingProxyType) else MappingProxyType({})
    )


def encode_context_record(record: Dict[str, Any]) -> str:
    raw = json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return base64.urlsafe_b64encode(raw.encode("utf-8")).rstrip(b"=").decode("ascii")


def sign_context_attestation(
    key: str, context_id: str, node_id: str, expiry: int, record: Optional[str] = None
) -> str:
    version = "v3" if record is not None else "v2"
    material = f"{version}\n{context_id}\n{node_id}\n{expiry}"
    if record is not None:
        material += f"\n{record}"
    sig = hmac.new(key.encode(), material.encode(), hashlib.sha256).hexdigest()
    return f"{version}:{expiry}:{sig}"


def _refuse_unsigned_records(records: Mapping[str, Any], written: Mapping[str, str], label: str) -> None:
    """Every step with a slot record gets a signed call. `written` and the table
    below are the two that decide this when the step runs (`_step_host_route`)."""
    for step_id in records:
        if _HOST_ROUTE_WRITTEN_URLS.get(written.get(step_id, "")) != "context":
            raise ValueError(
                f"{label}: the context step {step_id!r} of an embedded agent stands where the "
                "loader signs no call. Place that agent as a step of the flow."
            )


def _set_executed_source_for(assistant: Any) -> "contextvars.Token[Optional[Mapping[str, str]]]":
    """Set the executing assistant's frozen mount binding for this task. Only
    the read-only snapshot the mount attached counts; anything else gives none."""
    binding = getattr(assistant, "_cinatra_executed_source", None)
    return _WAYFLOW_EXECUTED_SOURCE.set(binding if isinstance(binding, MappingProxyType) else None)


#: cinatra#3745: the execution attempt the current task's own A2A message named
#: (message metadata CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY), set per task in the
#: patched run_task and signed in the step pair, so a task of an earlier attempt
#: of the run cannot sign for a later one. "" when the message names none.
_WAYFLOW_EXECUTION_ATTEMPT: contextvars.ContextVar[str] = contextvars.ContextVar(
    "_WAYFLOW_EXECUTION_ATTEMPT", default=""
)

#: cinatra#3745: the publish decision the current task's own A2A message named
#: (message metadata CINATRA_PUBLISH_DECISION_MESSAGE_KEY): a publish release
#: names the decision it released. Set per task in the patched run_task and
#: signed (`s3`) beside the step pair, so a call of this visit of a publishing
#: step can be told from a call of an earlier visit. "" when the message names none.
_WAYFLOW_PUBLISH_DECISION: contextvars.ContextVar[str] = contextvars.ContextVar(
    "_WAYFLOW_PUBLISH_DECISION", default=""
)

#: Stores the fasta2a context_id for the task currently executing in this
#: asyncio task / coroutine chain. Reset to "" between tasks.
_WAYFLOW_CONTEXT_ID: contextvars.ContextVar[str] = contextvars.ContextVar(
    "_WAYFLOW_CONTEXT_ID", default=""
)

#: #1193 run-token spine (W2). Holds the RAW dispatch-minted per-run token for
#: the task currently executing in this asyncio task / coroutine chain. Popped
#: from the initial A2A message BEFORE it is appended to the WayFlow
#: conversation (so the bearer never enters prompt/history/persistence), then
#: read by the patched ApiCallStep._execute_request to attach X-Cinatra-Run-Token
#: on host-anchored context-resolve/context-finalize callbacks. The server
#: resolves "which run is calling" from this ONE credential (verifyRunToken →
#: unique-index row) instead of a body-selected id. Reset to "" between tasks.
_WAYFLOW_RUN_TOKEN: contextvars.ContextVar[str] = contextvars.ContextVar(
    "_WAYFLOW_RUN_TOKEN", default=""
)

#: cinatra#5686: True while the patched ApiCallStep._execute_request sends a
#: call it gave no bridge token. The httpx.AsyncClient.send patch then adds no
#: bridge token to that call either.
_WAYFLOW_BRIDGE_TOKEN_WITHHELD: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "_WAYFLOW_BRIDGE_TOKEN_WITHHELD", default=False
)

#: cinatra#4264: the step-snapshot recorder of the task executing in this
#: asyncio task (None when the message lists no node). Set per leg in the
#: patched run_task, read by the patched Step.invoke_async, reset after.
_STEP_SNAPSHOT_RECORDER: contextvars.ContextVar[Any] = contextvars.ContextVar(
    "_STEP_SNAPSHOT_RECORDER", default=None
)

#: The reserved initial-message key under which the Cinatra dispatcher embeds the
#: RAW per-run token. MUST equal CINATRA_RUN_TOKEN_MESSAGE_KEY in
#: src/lib/agent-run-token.ts — a cross-language ABI with no shared import.
CINATRA_RUN_TOKEN_MESSAGE_KEY = "__cinatra_run_token__"

#: cinatra#3745: the reserved A2A ``message.metadata`` key under which every
#: dispatch and resume names the execution attempt its task runs under. MUST
#: equal CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY in src/lib/agent-run-token.ts.
CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY = "__cinatra_execution_attempt__"

#: cinatra#3745: the reserved message-metadata key under which a publish
#: release names its decision. MUST equal CINATRA_PUBLISH_DECISION_MESSAGE_KEY
#: in src/lib/agent-run-token.ts (a cross-language ABI with no shared import).
CINATRA_PUBLISH_DECISION_MESSAGE_KEY = "__cinatra_publish_decision__"

#: cinatra#5989: the reserved message-metadata key that marks a message as an
#: ANSWER to a run that waits in its conversation (every host resume road sets
#: it; a first dispatch never does). MUST equal CINATRA_ANSWER_MESSAGE_KEY in
#: src/lib/agent-run-token.ts (a cross-language ABI with no shared import).
CINATRA_ANSWER_MESSAGE_KEY = "__cinatra_answer__"

#: cinatra#5989: the data-part key and the two codes of a refused answer, read by
#: the host (src/lib/agent-run-token.ts refusedAnswerReason).
#: MUST equal CINATRA_TASK_REFUSAL_SENTINEL, CONVERSATION_UNKNOWN_REFUSAL and
#: FLOW_CHANGED_REFUSAL there.
CINATRA_TASK_REFUSAL_SENTINEL = "__cinatra_task_refusal__"
CONVERSATION_UNKNOWN_REFUSAL = "conversation_unknown"
FLOW_CHANGED_REFUSAL = "flow_changed"


def _is_answer_message(message: Any) -> bool:
    """True when a task's A2A message is marked as an answer (cinatra#5989).

    Read only from ``message["metadata"]``, and only the literal ``True``: any
    other value, or no metadata, is a first message, as before.
    """
    if not isinstance(message, dict):
        return False
    metadata = message.get("metadata")
    return isinstance(metadata, dict) and metadata.get(CINATRA_ANSWER_MESSAGE_KEY) is True


def _answer_refusal(task_id: str, code: str) -> Dict[str, Any]:
    """The one agent message a refused answer's task is stored with (cinatra#5989)."""
    return {
        "kind": "message",
        "role": "agent",
        "message_id": f"cinatra-answer-refused-{task_id}",
        "parts": [
            {
                "kind": "data",
                "data": {CINATRA_TASK_REFUSAL_SENTINEL: code},
            }
        ],
    }

#: cinatra#3745: the longest context id, step id or attempt the runtime signs in
#: an ``s2`` pair. MUST equal RUN_SOURCE_PROOF_FIELD_MAX_CHARS in
#: src/lib/agent-run-token.ts: the application refuses a longer value, so the
#: runtime signs none.
_RUN_SOURCE_PROOF_FIELD_MAX_CHARS = 512


def _execution_attempt_from_message(message: Any) -> str:
    """The execution attempt a task's A2A message names in its metadata, or "".

    Read only from ``message["metadata"]`` (the flow's text input is never
    read): a string of 1 to 512 characters without a line break, as the
    application's verifier accepts it. Any other shape names no attempt, and
    the task then signs no step pair.
    """
    if not isinstance(message, dict):
        return ""
    metadata = message.get("metadata")
    if not isinstance(metadata, dict):
        return ""
    attempt = metadata.get(CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY)
    if (
        not isinstance(attempt, str)
        or not attempt
        or len(attempt) > _RUN_SOURCE_PROOF_FIELD_MAX_CHARS
        or "\n" in attempt
        or "\r" in attempt
    ):
        return ""
    return attempt

def _publish_decision_from_message(message: Any) -> str:
    """The publish decision a task's A2A message names in its metadata, or "".

    Read only from ``message["metadata"]`` (the gate's answer text is never
    read), with the attempt's rules: a string of 1 to 512 characters without a
    line break. Any other shape names no decision.
    """
    if not isinstance(message, dict):
        return ""
    metadata = message.get("metadata")
    if not isinstance(metadata, dict):
        return ""
    decision = metadata.get(CINATRA_PUBLISH_DECISION_MESSAGE_KEY)
    if (
        not isinstance(decision, str)
        or not decision
        or len(decision) > _RUN_SOURCE_PROOF_FIELD_MAX_CHARS
        or "\n" in decision
        or "\r" in decision
    ):
        return ""
    return decision

#: Default HTTP timeout (in seconds) applied to any ApiNode call that does
#: not declare its own. 24 hours — matches the OpenAI batch API SLA upper
#: bound. The caller (BullMQ worker / A2A request) imposes its own job
#: timeout, so this only bounds a single in-flight HTTP request, not the
#: total agent run. See `_patch_apinode_bridge_token` body for rationale.
_DEFAULT_APINODE_TIMEOUT_SECONDS: float = 86_400.0

#: Default timeout for direct httpx.AsyncClient calls (A2AAgent agent-card
#: discovery + send_message, MCP transports). Same SLA as ApiNode — the
#: A2A protocol does not bound individual call duration; batch-LLM agents
#: that call out to other agents need to wait for sub-agent runs.
_DEFAULT_HTTPX_TIMEOUT_SECONDS: float = 86_400.0

#: WayFlow's blocking-task timeout. Aligned with the ApiNode/httpx SLA so
#: blocking agent steps that wait on a batch LLM finish naturally rather than
#: emitting a -32603 "Time out error".
_DEFAULT_BLOCKING_TIMEOUT_SECONDS: int = 86_400

#: #1192 — TTL (seconds) for the v2/v3 per-node context-callback attestation. The
#: attestation is minted FRESH on each context-resolve/finalize ApiNode call and
#: verified server-side within one HTTP round-trip, so a short lifetime is ample
#: and closes the intra-run replay window (v1 had none → a captured pair replayed
#: for the run lifetime, up to 24h). The server clamps far-future expiries and
#: allows a small clock-skew grace (see src/lib/artifacts/context-attestation.ts).
_CONTEXT_ATTESTATION_TTL_SECONDS: int = 300

# ---------------------------------------------------------------------------
# Extract A2A user-message JSON inputs for start_conversation.
#
# Cinatra dispatcher (packages/agents/src/execution.ts L1053) sends
# `inputParams` plus `cinatra_run_id` as a JSON-stringified text part on the
# initial A2A user message. This helper preserves `cinatra_run_id`, aliases it
# to `agent_run_id` when needed, and keeps the original lift behavior for all
# other keys.
# ---------------------------------------------------------------------------


def _extract_start_inputs(message: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Parse the A2A user message's first text part as a JSON object.

    Returns the parsed dict (with run-id aliasing applied), or None when the
    message body isn't a usable JSON-object payload — caller should fall
    back to messages-only ``start_conversation`` behavior.

    Run-id propagation policy:
      - Preserve ``cinatra_run_id`` in the result (do NOT strip).
      - When the parsed dict carries ``cinatra_run_id`` but no
        ``agent_run_id``, copy the value across so Flow agents that declare
        ``agent_run_id`` as input (the legacy spelling) also get a usable
        run id.

    NOTE: WayFlow's ``Flow.start_conversation(inputs=...)`` STRICTLY rejects
    any key the Flow does not declare (raises ``ValueError: Input 'X'
    passed to start conversation is not an expected input of the Flow``).
    This helper does NOT filter against the Flow schema — that's the
    job of ``_filter_inputs_to_flow_schema`` at the call site. Both
    ``cinatra_run_id`` and the aliased ``agent_run_id`` survive here
    intentionally so the filter can keep whichever the target Flow
    declares.

    Failure modes that return None (caller falls back to messages-only):
      - ``message`` is None or has no ``parts``
      - ``parts[0]`` isn't a text part
      - ``parts[0].text`` isn't valid JSON
      - The decoded JSON isn't an object (e.g. a bare string or array)
      - The decoded object is empty after parsing
    """
    if not isinstance(message, dict):
        return None
    parts = message.get("parts") or []
    if not parts:
        return None
    p0 = parts[0]
    if not (
        isinstance(p0, dict)
        and p0.get("kind") == "text"
        and isinstance(p0.get("text"), str)
    ):
        return None
    try:
        parsed = json.loads(p0["text"])
    except (ValueError, TypeError):
        return None
    if not isinstance(parsed, dict) or not parsed:
        return None

    start_inputs: Dict[str, Any] = dict(parsed)
    cri = start_inputs.get("cinatra_run_id")
    if cri and "agent_run_id" not in start_inputs:
        start_inputs["agent_run_id"] = cri
    return start_inputs


def _filter_inputs_to_flow_schema(
    start_inputs: Optional[Dict[str, Any]],
    assistant: Any,
) -> Optional[Dict[str, Any]]:
    """Drop keys that aren't declared on the Flow's StartNode schema.

    WayFlow's ``Flow.start_conversation(inputs=...)`` raises
    ``ValueError: Input 'X' passed to start conversation is not an
    expected input of the Flow`` for any key the Flow does not declare.
    The Cinatra dispatcher always carries ``cinatra_run_id`` and may
    carry the ``agent_run_id`` alias added by ``_extract_start_inputs``;
    one or both are unknown to a given Flow depending on its naming
    convention.

    Returns the filtered dict, or None when ``start_inputs`` is falsy.

    Defensive: if ``assistant`` exposes no ``input_descriptors_dict``
    (older wayflowcore builds, non-Flow assistants), returns the inputs
    unchanged so we don't accidentally drop valid keys on a build where
    we can't introspect the schema. The caller's
    ``except TypeError``/``ValueError`` handlers cover any drift.
    """
    if not start_inputs:
        return start_inputs
    declared = getattr(assistant, "input_descriptors_dict", None)
    if not isinstance(declared, dict):
        return start_inputs
    declared_keys = set(declared.keys())
    return {k: v for k, v in start_inputs.items() if k in declared_keys}


def _pop_run_token_from_text_part(
    message: Optional[Dict[str, Any]],
) -> Tuple[str, Optional[Dict[str, Any]]]:
    """Pop the reserved run-token key out of an INITIAL A2A message's text part.

    #1193 run-token spine. A DISPATCH embeds the RAW per-run token in the first
    text part's JSON object under ``CINATRA_RUN_TOKEN_MESSAGE_KEY``. That token
    is a BEARER credential — it must NEVER survive into WayFlow's conversation,
    because ``_patched_run_task`` later converts + appends + persists this same
    message and the history can be replayed to the LLM. Merely filtering it out
    of the Flow ``start_conversation`` inputs (which the schema filter already
    does) does NOT scrub the appended message.

    Returns ``(raw_token, scrubbed_message)``: the popped token (``""`` when
    absent or non-string) and a SHALLOW-COPIED message whose first text part
    re-serialises the JSON object WITHOUT the reserved key — every other key
    (``cinatra_run_id`` / author inputs) is preserved.

    Fails SAFE and never raises: any shape it does not recognise (no message, no
    text part, non-JSON, non-object, key absent) returns ``("", message)``
    unchanged so the token stays inert (the schema filter still drops it from
    Flow inputs). A RESUME message's plain text is exactly such a shape, so it is
    returned untouched and NEVER reserialised. The caller's message dict is never
    mutated in place.
    """
    if not isinstance(message, dict):
        return "", message
    parts = message.get("parts")
    if not isinstance(parts, list) or not parts:
        return "", message
    p0 = parts[0]
    if not (
        isinstance(p0, dict)
        and p0.get("kind") == "text"
        and isinstance(p0.get("text"), str)
    ):
        return "", message
    try:
        parsed = json.loads(p0["text"])
    except (ValueError, TypeError):
        return "", message
    if not isinstance(parsed, dict) or CINATRA_RUN_TOKEN_MESSAGE_KEY not in parsed:
        return "", message
    token = parsed.pop(CINATRA_RUN_TOKEN_MESSAGE_KEY)
    new_p0 = dict(p0)
    new_p0["text"] = json.dumps(parsed)
    new_message = dict(message)
    new_message["parts"] = [new_p0, *parts[1:]]
    return (token if isinstance(token, str) else ""), new_message


def _pop_run_token_from_metadata(
    message: Optional[Dict[str, Any]],
) -> Tuple[str, Optional[Dict[str, Any]]]:
    """Pop the reserved run-token key out of an A2A message's ``metadata``.

    #1193 RESUME carrier. A resumed task's message text is the operator's answer,
    delivered VERBATIM to the gate's ``InputMessageNode`` (and, on the
    artifact-review path, a typed decision envelope that is contractually
    byte-stable). It therefore cannot carry the credential. The resume senders put
    the RAW token in ``message["metadata"]`` under the SAME reserved key, so this
    loader has ONE grammar to pop and scrub.

    Metadata is also the structurally safer carrier: wayflowcore's
    ``_convert_a2a_messages_to_wayflow_messages`` reads only ``parts``, ``role``
    and ``message_id``, so metadata can never reach the prompt or the persisted
    conversation. The scrub below closes the REMAINING exposure — the A2A task
    history — in concert with the ``submit_task`` patch.

    Returns ``(raw_token, scrubbed_message)``. Fails SAFE exactly like the
    text-part pop: an unrecognised shape returns ``("", message)`` unchanged. A
    present-but-non-string value yields ``""`` but is STILL scrubbed, so a
    malformed carrier can never be left behind in the message.
    """
    if not isinstance(message, dict):
        return "", message
    metadata = message.get("metadata")
    if not isinstance(metadata, dict) or CINATRA_RUN_TOKEN_MESSAGE_KEY not in metadata:
        return "", message
    new_metadata = dict(metadata)
    token = new_metadata.pop(CINATRA_RUN_TOKEN_MESSAGE_KEY)
    new_message = dict(message)
    new_message["metadata"] = new_metadata
    return (token if isinstance(token, str) else ""), new_message


def _extract_and_scrub_run_token(
    message: Optional[Dict[str, Any]],
) -> Tuple[str, Optional[Dict[str, Any]]]:
    """Extract the per-run token from EITHER carrier and scrub BOTH.

    Carrier precedence: the resume carrier (``metadata``) wins over the dispatch
    carrier (the first text part's JSON). In practice a message carries exactly
    one — an initial dispatch uses the text part, a resume uses metadata — but
    both are scrubbed unconditionally so a malformed or duplicated carrier can
    never leave credential material in the message.

    DISAGREEMENT FAILS CLOSED: if both carriers yield a non-empty token and the
    two differ, NEITHER is returned. Two different credentials on one message is
    never a legitimate shape, and picking one would let a caller who can write the
    weaker carrier choose which run the task authenticates as.
    """
    metadata_token, message = _pop_run_token_from_metadata(message)
    text_token, message = _pop_run_token_from_text_part(message)
    if metadata_token and text_token and metadata_token != text_token:
        print(
            "[agent_loader] WARNING: A2A message carried TWO DIFFERENT run-token "
            "carriers (metadata and text part); refusing both and continuing with "
            "no run token (fail closed)."
        )
        return "", message
    return (metadata_token or text_token), message


#: cinatra#3745 dispatch fence: the reserved initial-message key under which the
#: host names the source binding it selected and bound to the run before its
#: send. MUST equal CINATRA_EXPECTED_SOURCE_MESSAGE_KEY in
#: packages/agents/src/agent-run-serde.ts (a cross-language ABI, no shared import).
CINATRA_EXPECTED_SOURCE_MESSAGE_KEY = "__cinatra_expected_source__"
_EXPECTED_SOURCE_FIELDS = ("sourceSha256", "executedSourceSha256", "declarationSourceSha256")


def _take_expected_source(
    message: Optional[Dict[str, Any]], assistant: Any
) -> Optional[Dict[str, Any]]:
    """cinatra#3745 dispatch fence: run a bound first task only on the mount whose
    source the host bound.

    The host reads the loader's source binding on the composed-OAS route, binds it
    to the run, then sends the first task, naming the bound source in the first
    text part's JSON under ``CINATRA_EXPECTED_SOURCE_MESSAGE_KEY``. A reload
    between the read and the send can route the send to another mount of the same
    agent, and during a reload the registry can name the new mount while the
    router still serves the prior one. So the mount that receives the task
    (``assistant``, the worker's own) compares the named source with its frozen
    mount binding here, before any conversation is loaded or started: equal, the
    key is removed and the task runs; anything else raises, and the task fails
    with no step run.

    A message without the key is returned unchanged (a resume, or a dispatch that
    bound nothing). A key that is not exactly the three digests of this mount's
    binding, or a mount without its read-only binding, raises. The caller's
    message is never changed in place.
    """
    if not isinstance(message, dict):
        return message
    parts = message.get("parts")
    if not isinstance(parts, list) or not parts:
        return message
    p0 = parts[0]
    if not (
        isinstance(p0, dict)
        and p0.get("kind") == "text"
        and isinstance(p0.get("text"), str)
    ):
        return message
    try:
        parsed = json.loads(p0["text"])
    except (ValueError, TypeError):
        return message
    if not isinstance(parsed, dict) or CINATRA_EXPECTED_SOURCE_MESSAGE_KEY not in parsed:
        return message
    expected = parsed.pop(CINATRA_EXPECTED_SOURCE_MESSAGE_KEY)
    binding = getattr(assistant, "_cinatra_executed_source", None)
    if (
        not isinstance(binding, MappingProxyType)
        or not isinstance(expected, dict)
        or set(expected.keys()) != set(_EXPECTED_SOURCE_FIELDS)
        or any(
            not isinstance(expected[k], str) or expected[k] != binding.get(k)
            for k in _EXPECTED_SOURCE_FIELDS
        )
    ):
        raise ValueError("executed_source_mismatch")
    new_p0 = dict(p0)
    new_p0["text"] = json.dumps(parsed)
    new_message = dict(message)
    new_message["parts"] = [new_p0, *parts[1:]]
    return new_message


def _scrub_run_token_from_message_for_storage(
    message: Any,
) -> Any:
    """Return a COPY of an A2A message with every run-token carrier removed.

    #1193 token hygiene. ``A2AStorage.submit_task`` json.dumps the inbound
    message into the task-history column BEFORE the worker ever runs, and
    ``update_task`` RELOADS that row — so scrubbing only inside
    ``_patched_run_task`` (which is what the original W2 pop did) left the RAW
    credential durably persisted in task history, and echoed it back in the
    JSON-RPC response. This helper is what the ``submit_task`` patch persists
    instead. It fixes the pre-existing dispatch-path leak as well as the new
    resume carrier.

    Structure-copies everything it hands to storage — the message dict, the
    ``metadata`` dict, the ``parts`` list and its first element — so the caller's
    object (which the broker forwards to the worker as ``params["message"]`` and
    which MUST still carry the raw token) can never be written through. The
    ``parts`` copy matters even when only the METADATA carrier was scrubbed: the
    two objects would otherwise share one list, and ``submit_task``'s callers
    hold the persisted task, so any future in-place edit on either side would
    silently cross over.

    Fails SAFE: any unrecognised shape, or a message with no carrier at all, is
    returned unchanged (identity-equal), so the patch can cheaply detect "nothing
    to protect" and delegate straight to the original.
    """
    if not isinstance(message, dict):
        return message
    _, scrubbed = _extract_and_scrub_run_token(message)
    if scrubbed is not message:
        parts = scrubbed.get("parts")
        if isinstance(parts, list) and parts is message.get("parts"):
            # Only the metadata carrier was scrubbed, so the text-part pop
            # returned the SAME list. Detach it so storage and the broker
            # share nothing.
            scrubbed["parts"] = list(parts)
    # cinatra#4264 B1b: a Regenerate segment request is stored with each
    # snapshot's node and sha256 only, never the snapshot's values (a copy;
    # the broker's message keeps the full request for the worker). No carrier
    # and no request: the message itself comes back (identity-equal).
    return _regenerate_segment.redact_segment_request(scrubbed)


# Surface EndNode declared outputs as a structured A2A DataPart so the Cinatra
# dispatcher can persist them into `agent_runs.step_results[0].output_data`
# without parsing the text history. Without this hook, structured EndNode
# outputs (e.g. web-research-agent's `items`/`failures`/`extractionNotes`,
# media-transcript-agent's `transcript`/`kind`) are only reachable by JSON-
# parsing the final assistant text, which is lossy and best-effort.
# ---------------------------------------------------------------------------


CINATRA_ENDNODE_OUTPUTS_SENTINEL = "__cinatra_endnode_outputs__"
CINATRA_ENDNODE_OUTPUT_NAMES = "__cinatra_endnode_output_names__"


def _is_jsonable(value: Any) -> bool:
    """Cheap probe: is `value` a primitive/list/dict that json.dumps will accept?

    Walks containers up to a small depth to keep this O(1)-ish on huge
    payloads. Anything that doesn't pass is omitted from the sentinel
    DataPart so the dispatcher's persisted JSONB column never blows up
    on a Pydantic model / dataclass / set / bytes.
    """
    if value is None or isinstance(value, (bool, int, float, str)):
        return True
    if isinstance(value, list):
        return all(_is_jsonable(v) for v in value)
    if isinstance(value, dict):
        return all(isinstance(k, str) and _is_jsonable(v) for k, v in value.items())
    return False


def _extract_endnode_outputs(status: Any, conversation: Any, assistant: Any) -> Dict[str, Any]:
    return _extract_endnode_outputs_with_names(status, conversation, assistant)[0]


def _raw_endnode_outputs(status: Any, conversation: Any) -> Dict[str, Any]:
    """Pull EndNode declared output values out of a FinishedStatus.

    Canonical path (wayflowcore 26.1.x): ``FinishedStatus.output_values``
    is a ``Dict[str, Any]`` populated by the executor with the final
    EndNode's resolved outputs. Confirmed via runtime inspection inside
    the wayflow container 2026-05-13.

    Fallback chain (defensive — preserves behavior on older builds or
    non-Flow assistants):
      1. ``status.output_values`` (canonical)
      2. ``getattr(getattr(status, 'complete_step', None), 'values', None)``
         (pre-26.1 internal name)
      3. ``getattr(getattr(conversation, 'flow_run', None), 'output_values', None)``
      4. ``{}`` (no extraction — caller skips sentinel append)
    """
    for candidate in (
        getattr(status, "output_values", None),
        getattr(getattr(status, "complete_step", None), "values", None),
        getattr(getattr(conversation, "flow_run", None), "output_values", None),
    ):
        if isinstance(candidate, dict) and candidate:
            return candidate
    return {}


def _endnode_output_names(status: Any, assistant: Any, descriptors: Any) -> Optional[List[str]]:
    # A flow only lists outputs shared by every end. Include the reached end's own outputs.
    try:
        step_name = status.complete_step_name
        if not isinstance(descriptors, dict) or not isinstance(step_name, str) or not step_name:
            return None
        outputs = assistant.steps[step_name].output_descriptors
        if not isinstance(outputs, list):
            return None
        names = set(descriptors).union(output.name for output in outputs)
        if not all(isinstance(name, str) for name in names):
            return None
        return sorted(names)
    except Exception:
        # Unreadable declarations must never cost us the values.
        return None


def _extract_endnode_outputs_with_names(
    status: Any, conversation: Any, assistant: Any
) -> Tuple[Dict[str, Any], Optional[List[str]]]:
    """Keep declared names even when a value is missing or cannot travel as JSON."""
    raw = _raw_endnode_outputs(status, conversation)
    if not raw:
        return {}, None

    descriptors = getattr(assistant, "output_descriptors_dict", None)

    filtered: Dict[str, Any] = {}
    for key, value in raw.items():
        if not isinstance(key, str):
            continue
        if isinstance(descriptors, dict) and key not in descriptors:
            continue
        if not _is_jsonable(value):
            continue
        filtered[key] = value

    return filtered, _endnode_output_names(status, assistant, descriptors)


# The step that paused a run (cinatra#3745).
#
# When a run pauses for a review (an input-required task), the loader finds
# the conversation that yielded, reads the id of its current step, signs the
# claim `g1\n<contextId>\n<taskId>\n<nodeId>` with the dedicated key and puts
# `{"node": <id>, "attestation": "g1:<hex>"}` on the metadata of the last new
# A2A message under CINATRA_GATE_NODE_METADATA_KEY; a pause without a message
# gets one that carries only the claim (cinatra#4860). The application stores the
# claim beside the gate's task id and verifies it with the same key.
# ---------------------------------------------------------------------------


CINATRA_GATE_NODE_METADATA_KEY = "cinatra_gate_node"

#: The id prefix of the message that carries the claim of a pause without a
#: message of its own (a step that surfaces no value shows no text). The
#: application drops it from the stored history. MUST equal
#: CINATRA_GATE_NODE_CARRIER_PREFIX in packages/agents/src/execution.ts.
CINATRA_GATE_NODE_CARRIER_PREFIX = "cinatra-gate-node-"

#: Upper bound on the sub-conversation levels the finder walks.
_GATE_NODE_MAX_DEPTH = 32


def _find_yielding_step_id(status: Any, conversation: Any) -> Optional[str]:
    """Return the id of the current step of the conversation that yielded.

    The yielding conversation is `conversation` itself or one of its
    sub-conversations (at any depth) whose id equals the status's
    `_conversation_id`; its current step is `current_step_name` looked up in
    `component.steps`. Returns None on anything it cannot read; never raises.
    """
    try:
        target = getattr(status, "_conversation_id", None)
        if not isinstance(target, str) or not target:
            return None
        pending = [(conversation, 0)]
        seen = set()
        while pending:
            conv, depth = pending.pop()
            if conv is None or id(conv) in seen or depth > _GATE_NODE_MAX_DEPTH:
                continue
            seen.add(id(conv))
            try:
                conv_id = getattr(conv, "id", None)
            except Exception:
                continue
            if conv_id == target:
                step_name = getattr(conv, "current_step_name", None)
                component = getattr(conv, "component", None)
                steps = getattr(component, "steps", None)
                if not isinstance(step_name, str) or not isinstance(steps, dict):
                    return None
                step = steps.get(step_name)
                step_id = getattr(step, "id", None) if step is not None else None
                return step_id if isinstance(step_id, str) and step_id else None
            try:
                subs = conv._get_all_sub_conversations()
            except Exception:
                continue
            if isinstance(subs, (list, tuple)):
                for sub in subs:
                    pending.append((sub, depth + 1))
        return None
    except Exception:
        return None


def _sign_gate_node_claim(
    key: Optional[str],
    context_id: Optional[str],
    task_id: Optional[str],
    node_id: Optional[str],
) -> Optional[Dict[str, str]]:
    """Return `{"node": node_id, "attestation": "g1:<hex>"}` over
    `g1\n<context_id>\n<task_id>\n<node_id>` with `key`, or None without a key,
    a context id, a task id or a node id."""
    for value in (key, context_id, task_id, node_id):
        if not isinstance(value, str) or not value:
            return None
    material = f"g1\n{context_id}\n{task_id}\n{node_id}".encode("utf-8")
    sig = hmac.new(key.encode("utf-8"), material, hashlib.sha256).hexdigest()
    return {"node": node_id, "attestation": f"g1:{sig}"}


def _attach_gate_node_claim(
    messages: List[Any], claim: Optional[Dict[str, str]], task_id: str = ""
) -> List[Any]:
    """Set a non-None `claim` as `metadata[CINATRA_GATE_NODE_METADATA_KEY]` on
    the LAST message of `messages`, keeping that message's other metadata.
    A pause without a message gets one carrier agent message with no parts,
    named by `task_id` (cinatra#4860): without the claim the application ends a
    run of a publishing agent. An empty list stays empty when no task is named.
    Returns `messages`."""
    if claim is None or not isinstance(messages, list):
        return messages
    if not messages:
        if not task_id:
            return messages
        messages.append(
            {
                "kind": "message",
                "role": "agent",
                "message_id": f"{CINATRA_GATE_NODE_CARRIER_PREFIX}{task_id}",
                "parts": [],
            }
        )
    last = messages[-1]
    if not isinstance(last, dict):
        return messages
    metadata = last.get("metadata")
    if metadata is None:
        metadata = {}
    elif not isinstance(metadata, dict):
        return messages
    else:
        metadata = dict(metadata)
    metadata[CINATRA_GATE_NODE_METADATA_KEY] = claim
    last["metadata"] = metadata
    return messages


# Placeholder substitution.
# ---------------------------------------------------------------------------


def _json_escape(s: str) -> str:
    """JSON-escape `s` for embedding inside a JSON string literal.

    Uses `json.dumps` and strips the surrounding quotes so every control
    character, quote, backslash, and Unicode escape is handled correctly per
    RFC 8259. Manual replace-chain misses `\\t`, `\\b`, `\\f`, and 0x00–0x1F
    controls.
    """
    return json.dumps(s)[1:-1]


class FlowPlaceholderError(ValueError):
    """A flow carries a `{{UPPER_CASE}}` placeholder other than the base URL.

    Raised by `_substitute_placeholders`. On the mount path it fails that one
    agent's mount (recorded in /.health `failed_agents`, logged with this
    reason); the service and the other agents are not affected.
    """


#: The one placeholder name a flow may carry in `{{NAME}}` form (cinatra#5062).
_ALLOWED_PLACEHOLDER = "CINATRA_BASE_URL"

#: The form of an environment placeholder: uppercase letters, digits and
#: underscore, starting with an uppercase letter or underscore, no spaces.
#: Lower-case and spaced `{{ name }}` forms are Jinja-style flow inputs, not
#: placeholders, and never matched.
_PLACEHOLDER_FORM = re.compile(r"\{\{([A-Z_][A-Z0-9_]*)\}\}")

#: The one written `url` of a flow step that calls the host passthrough route
#: (cinatra#5686): this exact text, compared whole (no trimming, no case
#: folding). It is core's form (HOST_PASSTHROUGH_URL in
#: scripts/ci/lib/passthrough-steps.mjs).
HOST_PASSTHROUGH_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough"

_PASSTHROUGH_STEP_REFUSALS = {
    "passthrough_step_unverified": "The host could not verify which step of the running agent made this call.",
    "passthrough_step_tool_not_listed": "This step of the agent's flow does not call this tool.",
    "passthrough_step_not_publishing": "This tool writes outside, so only a top-level publishing step of the agent's flow may call it.",
    "passthrough_step_declaration_refused": "The connector's declaration of this tool does not allow a flow step to call it.",
    "passthrough_step_arguments_invalid": "The tool does not accept the arguments of this call.",
    "passthrough_step_argument_unreadable": "The flow writes an argument of this call in a form the host cannot compare with what the person released.",
    "passthrough_step_argument_not_released": "An argument of this call is not what the person released.",
    "passthrough_step_argument_not_shown": "An argument of this call was not shown to the person who released it.",
    "passthrough_step_not_authorized": "The person this run works for may not call this tool here.",
    "action_executed_source_missing_or_stale": "The run has stopped, or it no longer runs the flow this step belongs to.",
    "action_run_source_stale": "The run has stopped, or it no longer runs the flow this step belongs to.",
    "action_person_decision_already_consumed": "This release was already used for one call. A person must release the step again.",
    "action_release_on_earlier_reviews": "This release rests on a review of an earlier run, so a flow step cannot write with it.",
    "action_already_used_in_run": "This item was already sent, or sending it was tried, earlier in this run. It is settled. Do not call again for this item. It can be sent in a new run."
}

#: cinatra#5686: the host routes this service sends run credentials to, each by
#: the one `url` a flow writes for it, compared whole with the text of the flow
#: before the base URL fill. A step whose written `url` is not one of these keys
#: has no route here: it gets no context id, run token or signed header, and no
#: bridge token on a call whose path resolves to one of these routes.
_HOST_ROUTE_WRITTEN_URLS: Dict[str, str] = {
    HOST_PASSTHROUGH_URL: "passthrough",
    "{{CINATRA_BASE_URL}}/api/llm-bridge": "llm-bridge",
    "{{CINATRA_BASE_URL}}/api/context-resolve": "context",
    "{{CINATRA_BASE_URL}}/api/context-finalize": "context",
    "{{CINATRA_BASE_URL}}/api/auditor/run-skills": "auditor",
    "{{CINATRA_BASE_URL}}/api/auditor/apply": "auditor",
}

#: cinatra#6415: the host route with which this service records the tolerated
#: failure of a step its agent declared optional (`_patch_api_call_step_bridge_token`).
#: The service's own call, never a flow's: no flow step gets a bridge token on
#: it. MUST equal the route src/app/api/agents/optional-step-failure/route.ts.
OPTIONAL_STEP_FAILURE_PATH = "/api/agents/optional-step-failure"

#: The paths of those routes, lower case, for `_resolved_path`.
_HOST_ROUTE_PATHS = frozenset(
    url.replace("{{CINATRA_BASE_URL}}", "").lower() for url in _HOST_ROUTE_WRITTEN_URLS
) | {
    _waiting_conversation.HOST_PATH,  # cinatra#5989: the service's own call, never a flow's
    OPTIONAL_STEP_FAILURE_PATH,  # cinatra#6415: the service's own call, never a flow's
    _waiting_calls.HOST_PATH,  # cinatra#6469: the service's own call, never a flow's
}

#: The written `url` of each ApiNode id of the flow text being loaded (set by
#: `_load_flow_text` around the load only). An id whose nodes write different
#: urls, or no string, is left out.
_WRITTEN_API_NODE_URLS: contextvars.ContextVar[Optional[Dict[str, str]]] = (
    contextvars.ContextVar("_WRITTEN_API_NODE_URLS", default=None)
)

#: The ApiCallSteps built while a waiting conversation is loaded again (set by
#: `_load_waiting_conversation` around that load only).
_REBUILT_API_CALL_STEPS: contextvars.ContextVar[Optional[List[Any]]] = (
    contextvars.ContextVar("_REBUILT_API_CALL_STEPS", default=None)
)

#: The keys through which a flow component holds other components, a copy of
#: the product's nesting keys (NESTING_KEYS in
#: packages/agents/src/validate-oas-runtime-invariants.ts). Every other key, a
#: step's `data`, `metadata`, headers or query among them, is payload and is
#: never entered. Stated limit: if the product adds a key, a step under it gets
#: no host route until this copy follows, unless it reuses the id of a collected
#: ApiNode: WayFlow builds one step per id, so that step is read by the
#: collected node's written url.
_NESTING_KEYS = (
    "$referenced_components",
    "start_node",
    "nodes",
    "control_flow_connections",
    "data_flow_connections",
    "from_node",
    "to_node",
    "source_node",
    "destination_node",
    "subflow",
    "subflows",
    "flow",
    "agent",
    "agents",
    "tools",
    "toolboxes",
    "tool",
    "workers",
    "group_manager",
    "first_agent",
    "relationships",
)

#: A refusal names at most this many placeholders, then the count of the rest.
_MAX_LISTED_NAMES = 10


def _substitute_placeholders(content: str) -> str:
    """Replace {{CINATRA_BASE_URL}} in OAS text; refuse any other {{NAME}}.

    WayFlow's A2AAgent constructor validates `agent_url` at load time using
    httpx URL parsing; an unsubstituted `{{CINATRA_BASE_URL}}/...` placeholder
    is rejected as malformed (Pitfall 2 / F-22).

    A flow is data that comes with an extension, so it must not be able to read
    the environment of this service (cinatra#5062). Substitution rules:
      - {{CINATRA_BASE_URL}} -> os.environ['CINATRA_BASE_URL']
        (default: http://host.docker.internal:3000)
      - any other {{UPPER_CASE}} placeholder (same identifier syntax as before:
        uppercase letters, digits, underscore; starts with an uppercase letter
        or underscore) raises `FlowPlaceholderError` naming the offending
        names. No environment variable is read for it, whether set or not.
      - Lower-case and spaced `{{ name }}` forms are flow inputs and are left
        for the flow's own templating.

    The base URL value is JSON-escaped via `_json_escape` so a misconfigured
    `CINATRA_BASE_URL` (a quote, backslash, newline or control char) cannot
    corrupt the surrounding JSON document.
    """
    refused: Dict[str, None] = {}
    for name in _PLACEHOLDER_FORM.findall(content):
        if name != _ALLOWED_PLACEHOLDER:
            refused.setdefault(name)
    if refused:
        names = list(refused)
        listed = ", ".join("{{" + n + "}}" for n in names[:_MAX_LISTED_NAMES])
        if len(names) > _MAX_LISTED_NAMES:
            listed += f" and {len(names) - _MAX_LISTED_NAMES} more"
        raise FlowPlaceholderError(
            "flow refused: it carries "
            + listed
            + f"; the only environment placeholder a flow may carry is "
            f"{{{{{_ALLOWED_PLACEHOLDER}}}}} (cinatra#5062). Remove the "
            "placeholder from the flow; no environment variable was read for it."
        )
    base_url = os.environ.get(
        "CINATRA_BASE_URL", "http://host.docker.internal:3000"
    )
    # Limit (cinatra#5062): this reads the text it is given and fills only the
    # literal `{{CINATRA_BASE_URL}}`. An escaped spelling of the allowed name
    # (`{{CINATRA_BASE_\u0055RL}}`) is not substituted when the text reaches
    # here in escaped form, so that flow fails at mount; no spelling makes this
    # function substitute any other name.
    return content.replace(
        "{{" + _ALLOWED_PLACEHOLDER + "}}", _json_escape(base_url)
    )


# ---------------------------------------------------------------------------
# Host-anchor helper (#1192). Parse a URL string to its (lowercased host,
# effective port), applying the scheme default port (http→80, https→443) when
# no explicit port is present. Used to gate credential/attestation injection to
# the configured CINATRA_BASE_URL host:port ONLY (never an OAS/LLM-steered host).
# ---------------------------------------------------------------------------


def _effective_host_port(url: str) -> Tuple[Optional[str], Optional[int]]:
    """Return (lowercased host, effective port) for `url`, or (None, None) on any
    parse failure (malformed URL, bad port) so callers fail CLOSED — an
    unparseable URL is treated as NOT the internal host and receives no secret.

    The scheme default port is applied when the URL carries none, so
    ``http://host/x`` (port 80) does NOT match a ``:3000`` base URL — closing the
    same-host/other-port sub-leak. Host/port are taken from urllib parser fields
    (``.hostname`` is already lowercased and strips userinfo + IPv6 brackets),
    never raw string matching.
    """
    try:
        parsed = _urlparse.urlparse(url)
        host = parsed.hostname
        if not host:
            return (None, None)
        port = parsed.port  # raises ValueError on a malformed port
    except (ValueError, TypeError):
        return (None, None)
    if port is None:
        port = 443 if (parsed.scheme or "").lower() == "https" else 80
    return (host.lower(), port)


# ---------------------------------------------------------------------------
# cinatra#5686: which host route a step calls is read from the step's `url` as
# the flow WROTE it, before the base URL fill, never from the rendered request
# url. The loader records that text on each ApiCallStep it builds
# (`_load_flow_text`); `_step_host_route` is the one decision every attach site
# of the ApiCallStep patch reads.
# ---------------------------------------------------------------------------


def _written_api_node_urls(raw_text: str) -> Dict[str, str]:
    """The written `url` of each ApiNode id in flow text, before any fill,
    reached only through `_NESTING_KEYS`."""
    seen: Dict[str, set] = {}

    def walk(node: Any) -> None:
        if isinstance(node, list):
            for value in node:
                walk(value)
            return
        if not isinstance(node, dict):
            return
        if node.get("component_type") == "ApiNode" and isinstance(node.get("id"), str):
            url = node.get("url")
            seen.setdefault(node["id"], set()).add(url if isinstance(url, str) else None)
        for key in _NESTING_KEYS:
            child = node.get(key)
            if key == "$referenced_components":
                if isinstance(child, dict):
                    for entry in child.values():
                        walk(entry)
            else:
                walk(child)

    try:
        walk(json.loads(raw_text))
    except ValueError:
        return {}
    return {
        node_id: next(iter(urls))
        for node_id, urls in seen.items()
        if len(urls) == 1 and isinstance(next(iter(urls)), str)
    }


def _signed_ai_steps(doc: Any) -> Callable[[Dict[str, Any]], bool]:
    """cinatra#6469: whether an ApiNode of this document gets the signed identity
    of an AI step for its call (`_step_host_route`, and `_step_proof` for the id).
    Only under that identity can a step leave a call that waits, and only for it can
    the application be asked."""
    written = _written_api_node_urls(json.dumps(doc))
    return lambda node: (
        written.get(str(node.get("id"))) == node.get("url") and _HOST_ROUTE_WRITTEN_URLS.get(str(node.get("url"))) == "llm-bridge"
        and re.fullmatch(r"[^\r\n]{1,%d}" % _RUN_SOURCE_PROOF_FIELD_MAX_CHARS, node["id"]) is not None
    )


def _record_written_url(step: Any, written: Optional[str]) -> None:
    """Record on `step` the url its node wrote, when the step's `url` is that
    text with the one base URL fill; otherwise record that it has none."""
    base_url = os.environ.get("CINATRA_BASE_URL", "http://host.docker.internal:3000")
    filled = (
        written.replace("{{" + _ALLOWED_PLACEHOLDER + "}}", base_url)
        if isinstance(written, str)
        else None
    )
    try:
        step._cinatra_written_url = (
            written if filled is not None and getattr(step, "url", None) == filled else None
        )
    except Exception:  # a step that takes no attribute keeps no route
        pass


def _load_flow_text(loader: Any, raw_text: str) -> Tuple[Any, str]:
    """Fill the base URL in flow text and load it; return (flow, filled text).

    Every ApiCallStep the load builds records the url its node wrote in
    `raw_text` (the patched ApiCallStep constructor reads the map set here).
    """
    substituted = _substitute_placeholders(raw_text)
    written = MappingProxyType(_written_api_node_urls(raw_text))
    mark = _WRITTEN_API_NODE_URLS.set(written)
    try:
        flow = loader.load_json(substituted)
    finally:
        _WRITTEN_API_NODE_URLS.reset(mark)
    # `_load_waiting_conversation` reads it for the steps built again.
    setattr(flow, "_cinatra_written_api_node_urls", written)
    return flow, substituted


async def _load_waiting_conversation(load: Awaitable[Any], assistant: Any) -> Any:
    """Await `load`, a stored conversation's load, and return the conversation.

    The store builds the whole flow again from the conversation's text, so its
    ApiCallSteps are new objects without a recorded url. Each one records the
    url the MOUNTED flow wrote for its id, never one from the stored text, and
    only when its own `url` is still that text with the base URL fill
    (`_record_written_url`); any other step records that it has none.
    The text never holds a step's `sensitive_headers` either: each step gets the
    mounted flow's again (cinatra#5989).
    """
    built: List[Any] = []
    mark = _REBUILT_API_CALL_STEPS.set(built)
    try:
        conversation = await load
    finally:
        _REBUILT_API_CALL_STEPS.reset(mark)
    written = getattr(assistant, "_cinatra_written_api_node_urls", None) or {}
    for step in built:
        _record_written_url(step, written.get(getattr(step, "id", None)))
    if built:
        sensitive = _waiting_conversation.sensitive_headers_by_step(
            assistant, _substitute_placeholders
        ) or {}
        for step in built:
            if getattr(step, "id", None) in sensitive:
                step.sensitive_headers = dict(sensitive[step.id])
    return conversation


async def _take_waiting_conversation(
    assistant: Any, conversation: Any, tools_dict: Dict[str, Any], task: Dict[str, Any]
) -> Tuple[Any, str]:
    """An answer arrived: take the run's conversation from the host, whether or
    not this process still knows it, so it is kept only while the run waits
    (cinatra#5989). Return the conversation to go on in (this process's own when
    it has one) and the refusal code when there is none."""
    outcome, text = await _waiting_conversation.take(
        assistant,
        run_token=_WAYFLOW_RUN_TOKEN.get(),
        context_id=task.get("context_id", "") or "",
        task_id=str(task["id"]),
    )
    if conversation is not None or text is None:
        return conversation, (
            FLOW_CHANGED_REFUSAL if outcome == "changed" else CONVERSATION_UNKNOWN_REFUSAL
        )
    try:
        conversation = await _load_waiting_conversation(
            _waiting_conversation.load(text, tools_dict), assistant
        )
    except Exception as exc:
        # The type only: a load error's message can quote the conversation.
        print(
            f"[agent_loader] kept conversation not loaded "
            f"({type(exc).__name__}) task={task['id']}"
        )
    return conversation, CONVERSATION_UNKNOWN_REFUSAL


def _resolved_path(url: str) -> Optional[str]:
    """The path of `url` as the token check compares it, lower case: percent
    escapes decoded, backslashes as slashes, empty and dot segments resolved, no
    trailing slash.
    None when the url does not parse."""
    try:
        path = _urlparse.urlsplit(re.sub(r"[\t\r\n]", "", url)).path
    except ValueError:
        return None
    for _ in range(8):
        decoded = _urlparse.unquote(path)
        if decoded == path:
            break
        path = decoded
    segments: List[str] = []
    for segment in path.replace("\\", "/").split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if segments:
                segments.pop()
            continue
        segments.append(segment)
    return ("/" + "/".join(segments)).lower()


def _step_host_route(step: Any, request_url: str, base_url: str) -> Optional[str]:
    """The host route of this call (a value of `_HOST_ROUTE_WRITTEN_URLS`), or
    None. A route only when the step's recorded written `url` is that route's
    exact form and the request is that form with the one base URL fill."""
    written = getattr(step, "_cinatra_written_url", None)
    route = _HOST_ROUTE_WRITTEN_URLS.get(written) if isinstance(written, str) else None
    if route is None:
        return None
    if request_url != written.replace("{{" + _ALLOWED_PLACEHOLDER + "}}", base_url):
        return None
    return route


# ---------------------------------------------------------------------------
# Bridge-token patches and supporting compatibility patches. All use the
# `__cinatra_patched__` idempotent sentinel.
#
# Each patch:
#   1. Imports its target class lazily (so host-side typecheck doesn't fail).
#   2. Checks for the sentinel and short-circuits if already applied.
#   3. Sets the sentinel on the new method object after re-binding.
# ---------------------------------------------------------------------------


# The no-retry stop applies to EVERY call the host compiler reads as a bridge
# call (cinatra#4220, cinatra#4737): the rule is ``_targets_llm_bridge``, the
# one rule of ``targetsLlmBridge`` in packages/agents/src/artifact-binding.ts,
# defined once further down (read at call time). A call to another path, even
# one whose text contains it (``/api/llm-bridge-shadow``,
# ``/api/llm-bridge/more``), keeps WayFlow's handling.
# The bridge bounds the step's code to this length (src/app/api/llm-bridge/
# route.ts, STEP_FAILURE_CODE_MAX); the loader bounds it again, and bounds a
# sentence that another answer may still carry.
_STEP_FAILURE_CODE_MAX = 200
_STEP_FAILURE_SENTENCE_MAX = 1000


class StepDeclaredFailureError(RuntimeError):
    """A bridge step ended FAILED because its model answered a failure.

    The bridge's answer carries no model text, but the failure sentence is
    read as if it could: a 422 answer that carries a ``message`` may hold
    newlines, control characters or copied input. It is kept as DATA
    (``sentence``, bounded) for whatever hands the step's failure on, and it
    never enters ``str()`` / ``repr()``: those, and so every log line and
    traceback that prints this error (``_print_task_exception``), show only the
    step's error code, JSON-escaped (printable ASCII, no newline), and bounded.

    ``host_sentence`` is the one exception: a sentence of the bridge's own that
    holds no model text (``_step_output_mismatch_answer``) and is shown instead.
    """

    def __init__(
        self,
        step_error_code: Optional[str],
        sentence: str,
        host_sentence: Optional[str] = None,
    ) -> None:
        self._host_sentence = host_sentence
        self.step_error_code = (
            step_error_code[:_STEP_FAILURE_CODE_MAX] if step_error_code else None
        )
        self.sentence = sentence[:_STEP_FAILURE_SENTENCE_MAX]
        super().__init__(self._log_text())

    def _log_text(self) -> str:
        if self._host_sentence:
            return self._host_sentence
        if self.step_error_code:
            # JSON escaping leaves DEL (0x7f) as is; escape it too.
            shown = _json_escape(self.step_error_code).replace("\x7f", "\\u007f")
            return f"The step answered the error code {shown}."
        return "The step answered a failure."

    def __str__(self) -> str:
        return self._log_text()

    def __repr__(self) -> str:
        return f"{type(self).__name__}({self._log_text()!r})"


class _StepDeclaredFailureAnswer(Exception):
    """The bridge answered 422 STEP_DECLARED_FAILURE: the step ended failed.

    Private: raised inside the httpx client and turned into
    ``StepDeclaredFailureError`` at once. Its text is the code only too.
    """

    def __init__(
        self,
        step_error_code: Optional[str],
        sentence: str,
        host_sentence: Optional[str] = None,
    ) -> None:
        self.failure = StepDeclaredFailureError(step_error_code, sentence, host_sentence)
        super().__init__(str(self.failure))


#: The step error code of an answer that does not hold the declared outputs.
_STEP_OUTPUT_MISMATCH_CODE = "output_mismatch"


def _step_output_mismatch_answer(response: Any) -> Optional[str]:
    """The sentence of a 422 STEP_OUTPUT_MISMATCH answer; None for every other.

    The model's answer does not hold the outputs the step declares
    (cinatra#7092). The step ends as one that answered a failure: it is not
    asked again, and a step declared optional tolerates it where it tolerates a
    reported failure. The bridge's sentence names the output and holds no model
    text. It is kept to one bounded line of printable ASCII, whatever the answer
    holds: it reaches the run's error and the logs.
    """
    if getattr(response, "status_code", None) != 422:
        return None
    try:
        body = response.json()
    except Exception:  # noqa: BLE001 — any decode/parse error → not that answer
        return None
    if not isinstance(body, dict) or body.get("code") != "STEP_OUTPUT_MISMATCH":
        return None
    message = body.get("message")
    if not isinstance(message, str) or not message.strip():
        return "The step's answer does not hold the outputs the step declares."
    return re.sub(r"[^ -~]", "?", message.strip()[:_STEP_FAILURE_SENTENCE_MAX])


def _step_declared_failure_answer(
    response: Any,
) -> Optional[Tuple[Optional[str], str]]:
    """(step error code, failure sentence) of a 422 STEP_DECLARED_FAILURE answer.

    None for every other answer.
    """
    if getattr(response, "status_code", None) != 422:
        return None
    try:
        body = response.json()
    except Exception:  # noqa: BLE001 — any decode/parse error → not that answer
        return None
    if not isinstance(body, dict) or body.get("code") != "STEP_DECLARED_FAILURE":
        return None
    step_code = body.get("stepErrorCode")
    code = (
        step_code.strip()[:_STEP_FAILURE_CODE_MAX]
        if isinstance(step_code, str) and step_code.strip()
        else None
    )
    message = body.get("message")
    if isinstance(message, str) and message.strip():
        return (code, message.strip()[:_STEP_FAILURE_SENTENCE_MAX])
    if code is not None:
        return (code, f"The step answered the error code {code}.")
    return (None, "The step answered a failure.")


_STEP_DECLARED_FAILURE_AUTH_CLASS: Any = None


def _one_request(request: Any) -> Any:
    """The auth flow of a request without an auth of its own: send it once."""
    yield request


async def _one_request_async(request: Any) -> Any:
    """``_one_request`` for the async client."""
    yield request


def _step_declared_failure_auth(own_auth: Any = None) -> Any:
    """An httpx auth hook that stops the step at a STEP_DECLARED_FAILURE answer.

    httpx calls the hook with each response inside ``client.request``, so it
    raises before WayFlow's retry loop looks at the status, and before WayFlow
    reads ``ignore_bad_http_requests``. ``own_auth`` is the request's own auth
    (None when it has none), in any form httpx takes (an ``httpx.Auth``, a
    (user, password) pair, or a callable): the hook WRAPS it, so the request
    still authenticates as its step declared and the declared failure still
    stops the step. An own auth of another kind refuses the call before
    anything is sent. The class is built on first use: httpx comes with
    wayflowcore, which is imported lazily too.
    """
    global _STEP_DECLARED_FAILURE_AUTH_CLASS
    if _STEP_DECLARED_FAILURE_AUTH_CLASS is None:
        import httpx

        def _stop_at(response: Any) -> None:
            answer = _step_declared_failure_answer(response)
            if answer is not None:
                raise _StepDeclaredFailureAnswer(*answer)
            mismatch = _step_output_mismatch_answer(response)
            if mismatch is not None:
                raise _StepDeclaredFailureAnswer(
                    _STEP_OUTPUT_MISMATCH_CODE, mismatch, mismatch
                )

        class _CallableAuth(httpx.Auth):
            # httpx's own reading of a callable auth: it rewrites the request.
            def __init__(self, func: Any) -> None:
                self._func = func

            def auth_flow(self, request: Any) -> Any:
                yield self._func(request)

        class _StepDeclaredFailureStop(httpx.Auth):
            def __init__(self, own: Any) -> None:
                if own is None or own is getattr(httpx, "USE_CLIENT_DEFAULT", None):
                    own = None
                elif isinstance(own, httpx.Auth):
                    pass
                elif isinstance(own, tuple) and len(own) == 2:
                    own = httpx.BasicAuth(*own)
                elif callable(own):
                    own = _CallableAuth(own)
                else:
                    raise RuntimeError(
                        "A bridge call carries an auth of a kind httpx does not "
                        "take; the call is refused before it is sent."
                    )
                self._own = own

            def sync_auth_flow(self, request: Any) -> Any:
                flow = (
                    _one_request(request)
                    if self._own is None
                    else self._own.sync_auth_flow(request)
                )
                try:
                    request = next(flow)
                    while True:
                        response = yield request
                        if response.status_code == 422:
                            response.read()
                            _stop_at(response)
                        try:
                            request = flow.send(response)
                        except StopIteration:
                            return
                finally:
                    flow.close()

            async def async_auth_flow(self, request: Any) -> Any:
                flow = (
                    _one_request_async(request)
                    if self._own is None
                    else self._own.async_auth_flow(request)
                )
                try:
                    request = await flow.__anext__()
                    while True:
                        response = yield request
                        if response.status_code == 422:
                            await response.aread()
                            _stop_at(response)
                        try:
                            request = await flow.asend(response)
                        except StopAsyncIteration:
                            return
                finally:
                    await flow.aclose()

        _STEP_DECLARED_FAILURE_AUTH_CLASS = _StepDeclaredFailureStop
    return _STEP_DECLARED_FAILURE_AUTH_CLASS(own_auth)


def _install_step_declared_failure_stop(request: Dict[str, Any]) -> None:
    """Put the declared-failure stop on a bridge call (cinatra#4220, #4737).

    EVERY call the host compiler reads as a bridge call gets it, whatever its
    host: the rule is ``_targets_llm_bridge``, the one rule of
    ``targetsLlmBridge`` in packages/agents/src/artifact-binding.ts. Nothing on
    the step bypasses it: an auth of the request's own stays inside the hook
    (``_step_declared_failure_auth``), and a step that takes bad answers
    itself (``ignore_bad_http_requests``) still stops, because the hook raises
    inside the client. The hook adds nothing to the request and reads only a
    422 answer. Every other call is left as it is.
    """
    if _targets_llm_bridge(str(request.get("url", ""))):
        request["auth"] = _step_declared_failure_auth(request.get("auth"))


def _step_proof(
    attest_key: Optional[str],
    ctx_id: str,
    step_id: str,
    attempt: str,
    loaded: Optional[Mapping[str, str]],
) -> Optional[Tuple[Dict[str, str], str, int]]:
    """cinatra#3745: the signed identity of the executing step (`s2`): its
    headers, its signature and its expiry. The material
    `s2\n<ctx>\n<node>\n<attempt>\n<raw>\n<executed>\n<declaration>\n<expiry>`
    carries a prefix of its own, distinct from the context pair's. None when the
    runtime has no key, context id, step id, attempt or mount binding, or the
    context id, the step id or the attempt holds a line break or is longer than
    the application's verifier accepts."""
    signed_ids = ctx_id + step_id + attempt
    if not (
        attest_key
        and ctx_id
        and step_id
        and attempt
        and loaded
        and "\n" not in signed_ids
        and "\r" not in signed_ids
        and len(ctx_id) <= _RUN_SOURCE_PROOF_FIELD_MAX_CHARS
        and len(step_id) <= _RUN_SOURCE_PROOF_FIELD_MAX_CHARS
        and len(attempt) <= _RUN_SOURCE_PROOF_FIELD_MAX_CHARS
    ):
        return None
    expiry = int(time.time()) + _CONTEXT_ATTESTATION_TTL_SECONDS
    sig = hmac.new(
        attest_key.encode("utf-8"),
        f"s2\n{ctx_id}\n{step_id}\n{attempt}\n{loaded['sourceSha256']}\n{loaded['executedSourceSha256']}\n{loaded['declarationSourceSha256']}\n{expiry}".encode(
            "utf-8"
        ),
        hashlib.sha256,
    ).hexdigest()
    headers = {
        "X-Cinatra-Execution-Attempt": attempt,
        "X-Cinatra-Raw-Source": loaded["sourceSha256"],
        "X-Cinatra-Executed-Source": loaded["executedSourceSha256"],
        "X-Cinatra-Declaration-Source": loaded["declarationSourceSha256"],
        "X-Cinatra-Step-Node": step_id,
        "X-Cinatra-Step-Attestation": f"s2:{expiry}:{sig}",
    }
    return headers, sig, expiry


def _sign_beside_step_proof(
    prefix: str,
    value: str,
    attest_key: str,
    ctx_id: str,
    proof: Tuple[Dict[str, str], str, int],
) -> str:
    """The attestation `<prefix>:<expiry>:<hex>` of a value sent beside a call's
    step pair (`s3` a publish decision, `s4` a step call id): signed over the
    values of that pair, the value and the pair's own s2 signature, with the s2
    expiry, so it is valid only beside that one pair. Material:
    `<prefix>\n<ctx>\n<node>\n<attempt>\n<raw>\n<executed>\n<declaration>\n<value>\n<s2hex>\n<expiry>`."""
    headers, step_sig, expiry = proof
    material = "\n".join(
        (
            prefix,
            ctx_id,
            headers["X-Cinatra-Step-Node"],
            headers["X-Cinatra-Execution-Attempt"],
            headers["X-Cinatra-Raw-Source"],
            headers["X-Cinatra-Executed-Source"],
            headers["X-Cinatra-Declaration-Source"],
            value,
            step_sig,
            str(expiry),
        )
    )
    sig = hmac.new(
        attest_key.encode("utf-8"), material.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    return f"{prefix}:{expiry}:{sig}"


#: cinatra#6415: the sentence of a failure of an optional step that could not
#: be recorded. The run stops with it (a plain RuntimeError, which no catch node names).
_OPTIONAL_FAILURE_NOT_RECORDED = (
    "A step that may fail without stopping the run failed, and its failure could "
    "not be recorded; the run stops."
)


def _could_not_run_reason(exc: BaseException) -> Optional[Tuple[str, str]]:
    """cinatra#6415: (code, sentence) of a call that could not run because the
    network or the service did not answer, or None for any other error."""
    try:
        import httpx
    except Exception:  # pragma: no cover
        return None
    if isinstance(exc, httpx.TimeoutException):
        return ("service_timeout", "The step could not run: the service did not answer in time.")
    if isinstance(exc, httpx.TransportError):
        return ("network_unavailable", "The step could not run: the network or the service could not be reached.")
    return None


def _could_not_run_status(status: Any) -> bool:
    """cinatra#6415: an answer that means the service could not do the call: 5xx, 408 or 429."""
    return isinstance(status, int) and (status >= 500 or status in (408, 429))


def _patch_api_call_step_bridge_token() -> None:
    """Inject X-Cinatra-Bridge-Token on every outbound ApiNode HTTP call.

    Wraps ApiCallStep._execute_request to add the header before delegating.
    The token is read once at patch time (env vars don't change at runtime).

    The token decides only the auth headers the wrapper adds. The wrapper is
    installed whether or not the token is set: it puts the declared-failure stop
    (cinatra#4220, #4737) on every bridge call and keeps its other behaviour (the
    default timeout, the capability message) either way. When the env var is
    unset the wrapper adds no X-Cinatra-* header (as before) and the patch logs a
    one-line warning.
    """
    token: Optional[str] = os.environ.get("CINATRA_BRIDGE_TOKEN") or None
    if token is None:
        print(
            "[agent_loader] CINATRA_BRIDGE_TOKEN unset — X-Cinatra-Bridge-Token "
            "header NOT injected on ApiCallStep calls. Cinatra rejects requests "
            "with HTTP 403 when the token is missing or wrong "
            "(no BYPASS / XFF fallback). Set CINATRA_BRIDGE_TOKEN in this "
            "container's env to restore connectivity. The declared-failure stop "
            "is installed all the same."
        )

    # #907: dedicated per-node context-callback signing key. DISTINCT from the
    # bridge token so a caller holding only the run's shared bridge auth cannot
    # forge an attestation. Read once at patch time (env is stable at runtime).
    # Unset ⇒ warn + skip minting; the server fails CLOSED on the composed-child
    # path (context resolution for composed children stops working until it is
    # provisioned), so this is loud-by-consequence, not silent.
    attest_key = os.environ.get("CINATRA_CONTEXT_ATTEST_KEY")
    if token is not None and not attest_key:
        print(
            "[agent_loader] CINATRA_CONTEXT_ATTEST_KEY unset — per-node context "
            "attestation NOT injected. Composed-child context resolution "
            "(/api/context-resolve, /api/context-finalize) will be REJECTED (403) "
            "by the server until this key is set here AND on the app."
        )

    # #1192: host-anchor target. The bridge token, context id, and per-node
    # attestation attach ONLY to calls whose host:port equals CINATRA_BASE_URL
    # (matching the sibling _patch_a2a_agent_bridge_token). Parsed once at patch
    # time (env is stable at runtime). An unparseable base URL yields a None host
    # that matches nothing, so injection fails CLOSED (loud warning below).
    base_url = os.environ.get(
        "CINATRA_BASE_URL", "http://host.docker.internal:3000"
    )
    proxy_host, proxy_port = _effective_host_port(base_url)
    if token is not None and proxy_host is None:
        print(
            f"[agent_loader] WARNING: CINATRA_BASE_URL is unparseable ({base_url!r}) "
            "— host-anchored ApiNode credential/attestation injection will match NO "
            "host; internal callbacks will 403. Fix CINATRA_BASE_URL."
        )
    try:
        from wayflowcore.steps import ApiCallStep  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover
        print(f"[agent_loader] WARNING: bridge token patch import failed: {exc}")
        return

    # cinatra#5686: an ApiCallStep built while `_load_flow_text` loads flow text
    # records the url its node wrote there, before the base URL fill.
    _init = ApiCallStep.__init__
    if not getattr(_init, "__cinatra_patched__", False):

        def _init_recording_written_url(self: Any, *args: Any, **kwargs: Any) -> None:
            _init(self, *args, **kwargs)
            written = _WRITTEN_API_NODE_URLS.get()
            if written is not None:
                _record_written_url(self, written.get(getattr(self, "id", None)))
            # A step of a waiting conversation gets its id only after this
            # constructor; `_load_waiting_conversation` records its url then.
            rebuilt = _REBUILT_API_CALL_STEPS.get()
            if rebuilt is not None:
                rebuilt.append(self)

        _init_recording_written_url.__cinatra_patched__ = True  # type: ignore[attr-defined]
        _init_recording_written_url.__wrapped__ = _init  # type: ignore[attr-defined]
        ApiCallStep.__init__ = _init_recording_written_url  # type: ignore[method-assign]

    _current = ApiCallStep._execute_request
    if getattr(_current, "__cinatra_patched__", False):
        # Idempotent. The one exception: a wrapper made while the token was
        # unset adds no header, so the wrapper of a later call with the token
        # set replaces it (over the same original; nothing is chained).
        if token is None or getattr(_current, "__cinatra_bridge_token_set__", True):
            return
        _original = _current.__wrapped__  # type: ignore[attr-defined]
    else:
        _original = _current

    def _optional_scopes_of_step(step: Any) -> Optional[bool]:
        """cinatra#6415: None when `step` is inside no wrapped optional step of the
        executing declaration source; else whether a wrapper around it also
        tolerates a reported failure."""
        loaded = _WAYFLOW_EXECUTED_SOURCE.get()
        source = loaded.get("declarationSource") if loaded is not None else None
        step_id = getattr(step, "id", "") or ""
        if not isinstance(source, str) or not isinstance(step_id, str) or not step_id:
            return None
        return _optional_scopes_in(source).get(step_id)

    async def _optional_failed(step: Any, kind: str, code: str, sentence: str) -> None:
        """cinatra#6415: a call of `step` failed with a failure of `kind`.

        When the step is inside a step its agent declared optional and a wrapper
        around it tolerates `kind` (read from the executing declaration source,
        `_optional_scopes_in`), the failure is recorded with the host first, and
        a call that could not run raises OPTIONAL_COULD_NOT_RUN_CLASS (a
        reported failure is raised by the caller, as before). A failure that
        cannot be recorded raises a plain RuntimeError, which no catch node
        names, so the run stops. Any other step returns at once, unchanged."""
        loaded = _WAYFLOW_EXECUTED_SOURCE.get()
        scopes = _optional_scopes_of_step(step)
        step_id = getattr(step, "id", "")
        if scopes is None or (kind == "reported_failure" and not scopes):
            return
        ctx_id = _WAYFLOW_CONTEXT_ID.get()
        proof = _step_proof(attest_key, ctx_id, step_id, _WAYFLOW_EXECUTION_ATTEMPT.get(), loaded)
        if token is None or proof is None or proxy_host is None:
            raise RuntimeError(_OPTIONAL_FAILURE_NOT_RECORDED)
        headers = {"X-Cinatra-Bridge-Token": token, "X-Cinatra-A2A-Context-Id": ctx_id, **proof[0]}
        try:
            import httpx

            async with httpx.AsyncClient(timeout=30.0) as client:
                answer = await client.post(
                    base_url.rstrip("/") + OPTIONAL_STEP_FAILURE_PATH,
                    json={"kind": kind, "code": code, "sentence": sentence},
                    headers=headers,
                )
        except Exception:  # noqa: BLE001 — any failure to record stops the run
            raise RuntimeError(_OPTIONAL_FAILURE_NOT_RECORDED) from None
        if answer.status_code != 204:
            raise RuntimeError(_OPTIONAL_FAILURE_NOT_RECORDED)
        if kind == "could_not_run":
            raise OptionalStepCouldNotRun(code, sentence)

    async def _patched(self: Any, request: Dict[str, Any]) -> Any:
        # request["headers"] may be absent when the ApiNode declares no
        # headers. setdefault preserves any OAS-declared headers.
        request.setdefault("headers", {})
        _ctx_url = str(request.get("url", ""))
        # #1192 HOST-ANCHOR: attach the bridge token, context id, and per-node
        # attestation ONLY when this ApiNode call targets the configured
        # CINATRA_BASE_URL host:port. An OAS-declared or LLM-steered URL to any
        # OTHER host — even one whose PATH contains a context substring —
        # receives no secret. An unparseable URL yields (None, None) → not
        # internal → nothing injected (fail closed). Mirrors the sibling
        # httpx.AsyncClient.send patch's host gate.
        _req_host, _req_port = _effective_host_port(_ctx_url)
        # cinatra#5686: the host route of this call, read from the step's url
        # as its flow wrote it (`_step_host_route`); every header below that is
        # tied to a route is attached on that decision only. A step with no
        # route gets no bridge token on a call whose path resolves to one of the
        # routes; it is sent as a call to another host is.
        _route = _step_host_route(self, _ctx_url, base_url)
        # An unset token adds no header at all (token is None: never internal).
        _is_internal = (
            token is not None
            and proxy_host is not None
            and _req_host is not None
            and _req_host == proxy_host
            and _req_port == proxy_port
            and (_route is not None or _resolved_path(_ctx_url) not in _HOST_ROUTE_PATHS | {None})
        )
        if _is_internal:
            request["headers"]["X-Cinatra-Bridge-Token"] = token
            # Inject X-Cinatra-A2A-Context-Id for the internal bridge/context
            # ApiNode calls so the run context can be resolved + bound server-
            # side. The context routes (context-resolve/context-finalize) fail
            # closed when the header is present-but-unresolvable, so injecting it
            # for every in-conversation internal call keeps them context-bound
            # (not body-trusting).
            _ctx_id = _WAYFLOW_CONTEXT_ID.get()
            # The passthrough and auditor callbacks derive actor authority from
            # a body-selected agent_run_id. Inject the auth-path context id so
            # the server can bind that id to the run actually executing this
            # callback (it fails closed when the header is absent). The header
            # is set from a per-task ContextVar and is NOT writable by the OAS
            # author, so it is a trustworthy "which run is running" statement.
            if _ctx_id and _route is not None:
                request["headers"]["X-Cinatra-A2A-Context-Id"] = _ctx_id
            # #1193 run-token spine: attach the RAW per-run token on the
            # host-anchored first-party callbacks so the server resolves "which
            # run is calling" from the ONE minted credential (verifyRunToken →
            # unique-index row) rather than a body-selected id. This is now the
            # ONLY accepted run identity on these three surfaces — the a2a
            # context-id serving channel, the dev-loopback body id and the
            # dispatcher-signed `cinatra_run_binding` are all retired, and the
            # server fails CLOSED when the token is absent or unresolvable.
            #
            # The ContextVar is populated per TASK from either carrier (initial
            # message text part, or resume metadata), so a RESUMED leg attaches
            # its own credential — which is what makes /api/context-finalize
            # work, since the context subflow always interrupts at its HITL gate
            # before reaching it. Read from a ContextVar the OAS author cannot
            # write, and only ever sent to the internal host (_is_internal above).
            _run_tok = _WAYFLOW_RUN_TOKEN.get()
            if _run_tok and _route in ("context", "llm-bridge"):
                request["headers"]["X-Cinatra-Run-Token"] = _run_tok
            # #907/#1192: sign WHICH context step of WHICH run is calling: `self.id` is the
            # executing compiled step's own id, which the flow's author cannot substitute at
            # call time. For a context step of an embedded agent that declares its slots,
            # the loader also signs the mount's slot record (cinatra#5944). It names the
            # owner package and the slots the agent still asks for, with their limits.
            # Drop the flow's node and attestation headers and contextRecord body field.
            if _route == "context":
                body = request.get("json")
                if isinstance(body, dict):
                    body = body.copy()
                    body.pop("contextRecord", None)
                    request["json"] = body
                headers = request["headers"]
                for name in list(headers):
                    if str(name).lower() in (
                        "x-cinatra-context-node",
                        "x-cinatra-context-attestation",
                    ):
                        del headers[name]
                node_id = getattr(self, "id", "")
                if attest_key and _ctx_id and node_id:
                    encoded = None
                    if isinstance(body, dict):
                        record = _WAYFLOW_CONTEXT_RECORDS.get().get(node_id)
                        if record is not None:
                            encoded = encode_context_record(record)
                            body["contextRecord"] = encoded
                    headers["X-Cinatra-Context-Node"] = node_id
                    headers["X-Cinatra-Context-Attestation"] = sign_context_attestation(
                        attest_key, _ctx_id, node_id,
                        int(time.time()) + _CONTEXT_ATTESTATION_TTL_SECONDS, encoded,
                    )
            # cinatra#3745: sign the identity of the executing step, the
            # execution attempt the task's own message named, and the source of
            # the assistant that executes it on the model-bridge and passthrough
            # calls. `self.id` is the executing compiled step's own id; the
            # three digests are the executing mount's frozen binding. The
            # material `s2\n<ctx>\n<node>\n<attempt>\n<raw>\n<executed>\n<declaration>\n<expiry>`
            # carries a prefix of its own, distinct from the context pair's.
            # Step, attempt and source headers of these names that the flow's
            # source declared on an internal call are replaced by the runtime's
            # values (or dropped when the runtime has no key, context id, step
            # id, attempt or mount binding, or the context id, the step id or
            # the attempt holds a line break or is longer than 512 characters,
            # the length the application's verifier accepts).
            if _route in ("llm-bridge", "passthrough"):
                for _hname in list(request["headers"].keys()):
                    if str(_hname).lower() in (
                        "x-cinatra-step-node",
                        "x-cinatra-step-attestation",
                        "x-cinatra-executed-source",
                        "x-cinatra-declaration-source",
                        "x-cinatra-raw-source",
                        "x-cinatra-execution-attempt",
                        "x-cinatra-publish-decision",
                        "x-cinatra-publish-decision-attestation",
                        "x-cinatra-step-call",
                        "x-cinatra-step-call-attestation",
                    ):
                        del request["headers"][_hname]
                _step_id = getattr(self, "id", "") or ""
                _loaded = _WAYFLOW_EXECUTED_SOURCE.get()
                _attempt = _WAYFLOW_EXECUTION_ATTEMPT.get()
                _proof = _step_proof(attest_key, _ctx_id, _step_id, _attempt, _loaded)
                if _proof is not None:
                    request["headers"].update(_proof[0])
                    # cinatra#3745: the publish decision of this task's visit,
                    # signed beside this call's s2 pair (`s3`), in headers of
                    # its own so the s2 pair stays unchanged.
                    _decision = _WAYFLOW_PUBLISH_DECISION.get()
                    if (
                        _decision
                        and "\n" not in _decision
                        and "\r" not in _decision
                        and len(_decision) <= _RUN_SOURCE_PROOF_FIELD_MAX_CHARS
                    ):
                        request["headers"]["X-Cinatra-Publish-Decision"] = _decision
                        request["headers"]["X-Cinatra-Publish-Decision-Attestation"] = (
                            _sign_beside_step_proof("s3", _decision, attest_key, _ctx_id, _proof)
                        )
                    # cinatra#6469: the id of this one visit of a model step,
                    # signed beside the same s2 pair (`s4`). WayFlow's own
                    # retries run inside `_original` with this one request, so
                    # they carry the same id; the next visit gets another one.
                    if _route == "llm-bridge":
                        _step_call = str(uuid.uuid4())
                        request["headers"]["X-Cinatra-Step-Call"] = _step_call
                        request["headers"]["X-Cinatra-Step-Call-Attestation"] = (
                            _sign_beside_step_proof("s4", _step_call, attest_key, _ctx_id, _proof)
                        )
        # ApiNode timeout policy — aligned for batch LLM workloads.
        #
        # Default httpx timeout is 5 s. Real-world ApiNode calls span:
        #   - LLM-driven web_search calls: ~57 s
        #   - OpenAI batch API polling: minutes to 24 h
        #   - Streaming MCP tool responses: 60-300 s
        #
        # Setting a 24 h (86_400 s) default ApiNode timeout supports the
        # worst case (batch LLM SLA). Cinatra does not configure an
        # explicit BullMQ job timeout (src/lib/background-jobs.ts), so
        # this 24 h ceiling IS the practical upper bound for a single
        # in-flight ApiNode call. Operators who need a shorter cap should
        # declare it explicitly on the ApiNode in the OAS — `setdefault`
        # honors any caller-declared timeout.
        request.setdefault("timeout", _DEFAULT_APINODE_TIMEOUT_SECONDS)

        # A model step that answered a failure (cinatra#4220).
        #
        # When a bridge step's model answers a non-empty `error.code` that the
        # step does not list in `completed_error_codes`, /api/llm-bridge returns
        # HTTP 422 with body {error, code:"STEP_DECLARED_FAILURE",
        # stepErrorCode}: a fixed sentence and the step's escaped code, no model
        # text. That answer is final: asking the model again repeats a model
        # call that already ran (and may already have acted). But `_original`'s
        # legacy loop sends every non-2xx answer up to 3 times, and a retry
        # policy retries by status too. Stop it at the FIRST such answer: an
        # httpx auth hook (it sees each response inside the client, before the
        # loop decides to retry) raises a private exception, which is not an
        # httpx.TransportError, so it leaves the loop at once; it is turned
        # into a StepDeclaredFailureError (a RuntimeError), so the step ends
        # failed. Its str()/repr() — the run's error text and what the task
        # runner's logs print — name only the escaped error code.
        #
        # Scoped by the compiler's own rule: EVERY bridge call, and nothing
        # on the step bypasses it (_install_step_declared_failure_stop). Only
        # that exact status and code stop; every other answer keeps WayFlow's
        # handling as before.
        _install_step_declared_failure_stop(request)
        # The httpx.AsyncClient.send patch reads this, so a call this patch
        # gave no bridge token gets none there either (cinatra#5686).
        _withheld_mark = _WAYFLOW_BRIDGE_TOKEN_WITHHELD.set(not _is_internal)
        # cinatra#6415: a failure of a call inside a step its agent declared
        # optional is handled after the token mark is reset (`_optional_failed`).
        _declared_failure: Optional[StepDeclaredFailureError] = None
        _not_run: Optional[Tuple[BaseException, Tuple[str, str]]] = None
        try:
            resp = await _original(self, request)
        except _StepDeclaredFailureAnswer as stop:
            _declared_failure = stop.failure
        except Exception as exc:  # noqa: BLE001 — only a call that could not run is read
            reason = _could_not_run_reason(exc)
            if reason is None:
                raise
            _not_run = (exc, reason)
        finally:
            _WAYFLOW_BRIDGE_TOKEN_WITHHELD.reset(_withheld_mark)
        if _declared_failure is not None:
            if _route == "llm-bridge":
                await _optional_failed(
                    self,
                    "reported_failure",
                    _declared_failure.step_error_code or "step_failed",
                    _declared_failure.sentence,
                )
            elif _optional_scopes_of_step(self) is not None:
                # cinatra#6415: only the bridge route in its exact form (the
                # flow's written url, `_step_host_route`) reports a step's
                # failure. Another call inside an optional step whose url merely
                # ends with the bridge path is never tolerated as one: it stops
                # with an error no catch node names.
                raise RuntimeError(str(_declared_failure)) from None
            raise _declared_failure from None
        if _not_run is not None:
            await _optional_failed(self, "could_not_run", *_not_run[1])
            raise _not_run[0]

        # Actionable capability errors (engineering#417).
        #
        # When an agent needs an LLM capability (e.g. media_input → gemini)
        # that no installed+configured connector provides, /api/llm-bridge
        # returns HTTP 503 with body {code:"CAPABILITY_UNSATISFIABLE",
        # message:"<actionable sentence>", ...}. WayFlow's ApiCallStep would
        # otherwise surface that as the raw, buried failure text
        # "error executing POST request to .../api/llm-bridge: 503, {<json>}".
        # Pre-empt it here with a clean RuntimeError carrying ONLY the
        # actionable message, so the run's RUN_ERROR (packages/agents/src/
        # execution.ts reads task.status.message.parts[0].text) tells the user
        # exactly which connector to install/configure instead of a generic
        # "WayFlow task failed".
        #
        # Strictly scoped + defensive: ONLY for the bridge URL + that exact
        # code; any non-503 status, non-bridge URL, missing attr, or parse
        # failure falls through to `return resp` unchanged (WayFlow then
        # applies its own non-success handling exactly as before). The
        # `_original` retry loop has already run, so raising here is correct.
        if (
            "/api/llm-bridge" in _ctx_url
            and getattr(resp, "status_code", None) == 503
        ):
            try:
                _body = resp.json()
            except Exception:  # noqa: BLE001 — any decode/parse error → fall through
                _body = None
            if (
                isinstance(_body, dict)
                and _body.get("code") == "CAPABILITY_UNSATISFIABLE"
            ):
                # cinatra#6415: no model service can do the step; inside a step
                # declared optional that is a call that could not run.
                await _optional_failed(
                    self,
                    "could_not_run",
                    "capability_unsatisfiable",
                    "The step could not run: no connected model service can do it.",
                )
                _msg = _body.get("message")
                raise RuntimeError(
                    _msg
                    if isinstance(_msg, str) and _msg
                    else (
                        "This agent requires an LLM capability that no installed "
                        "and configured connector provides. Install and configure "
                        "the required LLM connector, then re-run."
                    )
                )

        # cinatra#6415: an answer that means the service could not do the call,
        # inside a step its agent declared optional. Any other step, and any
        # other answer, keeps WayFlow's own handling.
        if not getattr(self, "ignore_bad_http_requests", False) and _could_not_run_status(
            getattr(resp, "status_code", None)
        ):
            await _optional_failed(
                self,
                "could_not_run",
                f"http_{resp.status_code}",
                "The step could not run: the service answered with an error.",
            )

        # Name the written URL only for a step refusal the run panel can read.
        if (
            _route == "passthrough"
            and _is_internal
            and self.method == "POST"
            and getattr(resp, "status_code", None) == 403
            and not getattr(self, "ignore_bad_http_requests", False)
        ):
            text = resp.content.decode(errors="replace")
            if not re.fullmatch(r"\{[^\r\n\u2028\u2029]*\}", text):
                return resp
            try:
                body = json.loads(text)
            except (ValueError, RecursionError):
                return resp
            code = body.get("code")
            if (
                body.keys() == {"error", "code"}
                and isinstance(code, str)
                and code in _PASSTHROUGH_STEP_REFUSALS
                and body["error"] == _PASSTHROUGH_STEP_REFUSALS[code]
            ):
                raise RuntimeError(
                    f"error executing POST request to {HOST_PASSTHROUGH_URL}: 403, {text}"
                )

        return resp

    _patched.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched.__cinatra_bridge_token_set__ = token is not None  # type: ignore[attr-defined]
    _patched.__wrapped__ = _original  # type: ignore[attr-defined]
    ApiCallStep._execute_request = _patched  # type: ignore[method-assign]
    print(
        "[agent_loader] ApiCallStep._execute_request patched "
        + (
            "(X-Cinatra-Bridge-Token injection enabled)"
            if token is not None
            else "(declared-failure stop only: no bridge token to inject)"
        )
    )


def _patch_a2a_storage_scrub_run_token() -> None:
    """Keep the RAW per-run token out of the PERSISTED A2A task history.

    #1193 token hygiene. ``A2AStorage.submit_task`` builds the task with
    ``history=[message]`` and ``json.dumps``-es it into the datastore's
    extra-metadata column — BEFORE the broker ever dispatches to
    ``_patched_run_task``. The in-worker pop therefore came too late: the raw
    credential was already durably persisted, ``update_task`` reloads that row
    and rewrites it forward on every state change, and the submitted task is also
    the JSON-RPC response body, so the token was echoed back to the caller.

    This patch persists a SCRUBBED COPY while leaving the CALLER's message object
    — which ``send_message`` forwards to the broker as ``params["message"]``, and
    which must still carry the raw token for the ContextVar — untouched.
    ``submit_task`` stamps the authoritative ``task_id`` / ``context_id`` onto the
    dict it is handed, so those two routing fields are copied back onto the
    caller's object AFTER a successful submit. Only those two are copied back:
    copying the scrubbed metadata back would defeat the whole patch.

    Fails CLOSED: if the upstream class or method cannot be resolved this RAISES
    and the container does not start. Every other loader patch degrades to a
    warning because losing it costs a convenience; losing THIS one silently
    reintroduces durable credential persistence, which no operator would notice
    from a log line. A startup failure is the correct, visible outcome.
    """
    try:
        from wayflowcore.agentserver.a2a._storage import (  # type: ignore[import-not-found]
            A2AStorage,
        )
    except Exception as exc:  # pragma: no cover - import shape guard
        raise RuntimeError(
            "[agent_loader] FATAL: _patch_a2a_storage_scrub_run_token cannot import "
            f"wayflowcore.agentserver.a2a._storage.A2AStorage ({exc}). Without this "
            "patch the RAW per-run token is PERSISTED in A2A task history and echoed "
            "in the JSON-RPC response. Refusing to start — fix the patch binding."
        ) from exc

    if not hasattr(A2AStorage, "submit_task"):
        raise RuntimeError(
            "[agent_loader] FATAL: _patch_a2a_storage_scrub_run_token found no "
            "A2AStorage.submit_task; upstream renamed it. Without this patch the RAW "
            "per-run token is PERSISTED in A2A task history. Refusing to start."
        )

    if getattr(A2AStorage.submit_task, "__cinatra_patched__", False):
        return  # idempotent

    _orig = A2AStorage.submit_task

    async def _patched(self: Any, context_id: str, message: Any) -> Any:
        scrubbed = _scrub_run_token_from_message_for_storage(message)
        if scrubbed is message:
            # No carrier present (or an unrecognised shape) — nothing to protect.
            return await _orig(self, context_id, message)
        task = await _orig(self, context_id, scrubbed)
        # submit_task stamps these onto the dict it received; the caller's object
        # is the one the broker forwards, so it needs the same routing identity.
        if isinstance(message, dict) and isinstance(scrubbed, dict):
            for _routing_key in ("task_id", "context_id"):
                if _routing_key in scrubbed:
                    message[_routing_key] = scrubbed[_routing_key]
        return task

    _patched.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched.__wrapped__ = _orig  # type: ignore[attr-defined]
    A2AStorage.submit_task = _patched  # type: ignore[method-assign]
    print(
        "[agent_loader] A2AStorage.submit_task patched "
        "(run token scrubbed from persisted task history)"
    )


def _patch_a2a_agent_bridge_token() -> None:
    """Inject X-Cinatra-Bridge-Token on A2AAgent outbound A2A protocol calls.

    A2AAgent's HTTP calls (agent-card discovery GET + send_message POST) go
    through httpx.AsyncClient directly and bypass ApiCallStep. Wrap
    httpx.AsyncClient.send so any request whose host:port matches
    CINATRA_BASE_URL gets the token. External provider calls (openai.com,
    anthropic.com, etc.) do not match and are unaffected.
    """
    token = os.environ.get("CINATRA_BRIDGE_TOKEN")
    if not token:
        print(
            "[agent_loader] _patch_a2a_agent_bridge_token: "
            "CINATRA_BRIDGE_TOKEN unset — skipping"
        )
        return

    base_url = os.environ.get(
        "CINATRA_BASE_URL", "http://host.docker.internal:3000"
    )
    parsed = _urlparse.urlparse(base_url)
    proxy_host = (parsed.hostname or "host.docker.internal").lower()
    proxy_port = parsed.port or 3000

    try:
        import httpx as _httpx
    except Exception as exc:  # pragma: no cover
        print(
            f"[agent_loader] WARNING: _patch_a2a_agent_bridge_token: "
            f"httpx import failed: {exc}"
        )
        return

    if getattr(_httpx.AsyncClient.send, "__cinatra_patched__", False):
        return  # idempotent

    _orig_send = _httpx.AsyncClient.send

    async def _patched_send(self: Any, request: Any, **kwargs: Any) -> Any:
        if (
            (request.url.host or "").lower() == proxy_host
            and request.url.port == proxy_port
            and not _WAYFLOW_BRIDGE_TOKEN_WITHHELD.get()
        ):
            request.headers["X-Cinatra-Bridge-Token"] = token
            # cinatra#6310: a call to the host's A2A proxy also names the calling
            # task, which the proxy finds the calling run by. Read from the task,
            # never from the flow.
            ctx_id = _WAYFLOW_CONTEXT_ID.get()
            if ctx_id and request.url.path.lower().startswith("/api/a2a/agents/"):
                request.headers["X-Cinatra-A2A-Context-Id"] = ctx_id
        return await _orig_send(self, request, **kwargs)

    _patched_send.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched_send.__wrapped__ = _orig_send  # type: ignore[attr-defined]
    _httpx.AsyncClient.send = _patched_send  # type: ignore[method-assign]
    print(
        f"[agent_loader] httpx.AsyncClient.send patched (bridge token, "
        f"target {proxy_host}:{proxy_port})"
    )


def _patch_a2a_agent_no_shared_conversation() -> None:
    """Skip init-messages on A2AAgent.start_conversation.

    When AgentExecutionStep uses _share_conversation=True (the default), the
    full parent flow conversation is passed as init_messages to
    A2AAgent.start_conversation. A2AAgentExecutor.execute_async then sends ALL
    these messages to the remote A2A server (last_message_idx=-1 means 'send
    everything'), causing the child agent to receive the parent flow's full
    conversation history as separate send_message calls.

    Fix: initialize last_message_idx to len(messages)-1 so only messages
    added AFTER the A2AAgent conversation was created are sent.
    """
    try:
        from wayflowcore.a2a.a2aagent import A2AAgent  # type: ignore[import-not-found]
        from wayflowcore.messagelist import MessageList  # type: ignore[import-not-found]
    except Exception as exc:
        print(
            f"[agent_loader] WARNING: _patch_a2a_agent_no_shared_conversation: "
            f"import failed: {exc}"
        )
        return

    if getattr(A2AAgent.start_conversation, "__cinatra_patched__", False):
        return  # idempotent

    _orig_start = A2AAgent.start_conversation

    def _patched_start(
        self: Any, inputs: Any = None, messages: Any = None, **kw: Any
    ) -> Any:
        conv = _orig_start(self, inputs=inputs, messages=messages, **kw)
        # Advance last_message_idx to skip all init messages so execute_async
        # only sends messages added AFTER this conversation was started.
        if messages is not None:
            if isinstance(messages, MessageList):
                init_count = len(messages.messages)
            elif isinstance(messages, list):
                init_count = len(messages)
            else:
                init_count = 0
            if init_count > 0:
                conv.state.last_message_idx = init_count - 1
        return conv

    _patched_start.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched_start.__wrapped__ = _orig_start  # type: ignore[attr-defined]
    A2AAgent.start_conversation = _patched_start  # type: ignore[method-assign]
    print(
        "[agent_loader] A2AAgent.start_conversation patched "
        "(no shared conversation — init messages skipped)"
    )


def _print_task_exception(label: str, task_id: Any, exc: BaseException) -> None:
    """Log a task's exception and its traceback (the task runner's two sites).

    Prints ``str(exc)`` and the formatted traceback, as before. The traceback
    shows each exception through its ``str()``, so a StepDeclaredFailureError
    (cinatra#4220) logs only its escaped error code: the model's failure
    sentence, with any newline or control character in it, reaches no log.
    """
    import traceback as _tb

    print(f"[agent_loader] _patched_run_task {label} task={task_id}: {exc}")
    print("".join(_tb.format_exception(type(exc), exc, exc.__traceback__)))


def _patch_wayflow_flow_skip_pre_execute() -> None:
    """Skip the pre-execute phase in A2AAgentWorker for WayflowFlow agents.

    WayFlow 26.1.x pre-executes a WayflowFlow up to its first InputMessageStep
    before appending the caller's initial message. This sets
    `asked_user = True` inside the step, so the very next execute_async() call
    treats the caller's trigger message as the user's form response rather than
    a trigger.

    For Cinatra flows the trigger message is not form data. The correct
    behaviour is for the first execute_async() (after the trigger is appended)
    to hit the InputMessageStep in its INITIAL state (`asked_user` unset), so
    it yields and the task transitions to `input-required`. Cinatra then shows
    the HITL form, collects real form data, and resumes the task.

    Upstream issue: https://github.com/oracle/wayflow/issues/151
    """
    try:
        from wayflowcore.agentserver.a2a._worker import (  # type: ignore[import-not-found]
            A2AAgentWorker,
        )
        from wayflowcore.flow import Flow as WayflowFlow  # type: ignore[import-not-found]
        from wayflowcore.steps import InputMessageStep  # type: ignore[import-not-found]
    except Exception as exc:
        print(
            f"[agent_loader] WARNING: _patch_wayflow_flow_skip_pre_execute: "
            f"import failed: {exc}"
        )
        return

    if getattr(A2AAgentWorker.run_task, "__cinatra_patched__", False):
        return  # idempotent

    _orig_run_task = A2AAgentWorker.run_task

    async def _patched_run_task(self: Any, params: Any) -> None:
        # Temporarily suppress the pre-execute for WayflowFlow agents that
        # start with an InputMessageStep. We do this by monkey-patching the
        # `isinstance` check: before calling the original run_task, we mark
        # the assistant so the pre-execute block is skipped, then remove the
        # mark immediately after.
        #
        # Simpler approach: replace run_task wholesale, replicating its logic
        # minus the pre-execute block. We copy the upstream implementation
        # rather than wrapping so any future upstream change is visible at the
        # call site (the validate_live_class_names guard will catch renames).
        from typing import cast

        from wayflowcore.agentserver.a2a._converter import (  # type: ignore[import-not-found]
            _convert_a2a_messages_to_wayflow_messages,
            _convert_wayflow_messages_to_a2a_messages,
        )
        from wayflowcore.executors.executionstatus import (  # type: ignore[import-not-found]
            FinishedStatus,
            ToolRequestStatus,
            UserMessageRequestStatus,
        )

        # Capture task_id BEFORE any await — the outer finally must always
        # be able to notify, even if `storage.load_task` itself raises.
        _task_id_for_notify = params["id"]
        # #1193 run-token spine (W2): pre-initialise the ContextVar reset tokens
        # so the outer `finally` can reset UNCONDITIONALLY and SAFELY even if
        # `load_task` raises before either ContextVar is set. (The prior
        # `_ctx_token` capture was dead code — set but never reset; this wave
        # turns it into a real try/finally reset alongside the run token.)
        _ctx_token = None
        _rt_token = None
        _snap_token = None
        _source_token = None
        _records_token = None
        _attempt_token = None
        _decision_token = None

        try:
            task = await self.storage.load_task(params["id"])
            if task is None:
                raise ValueError(f'Task {params["id"]} not found')
            if task["status"]["state"] not in ["submitted"]:
                raise ValueError(
                    f'Task {params["id"]} has already been processed '
                    f'(state: {task["status"]["state"]})'
                )

            await self.storage.update_task(task_id=task["id"], state="working")

            # #1193 run-token spine: pop the RAW per-run token out of the A2A
            # message BEFORE it is parsed for start-inputs OR converted +
            # appended to the conversation (both below), so the bearer credential
            # never enters WayFlow prompt/history/persistence. Reassign
            # params["message"] to the scrubbed copy and hold the raw token in a
            # per-task ContextVar the patched ApiCallStep reads to attach
            # X-Cinatra-Run-Token on host-anchored callbacks.
            #
            # BOTH carriers are handled here, which is what makes a RESUMED task
            # carry run identity: an initial dispatch embeds the token in the
            # first text part's JSON, a resume puts it in message metadata (the
            # resume text is the operator's answer and must stay verbatim). This
            # runs on EVERY task, so each resumed leg re-populates the ContextVar
            # with that leg's own credential.
            _run_token, _scrubbed_message = _extract_and_scrub_run_token(
                params.get("message")
            )
            if _scrubbed_message is not None:
                params["message"] = _scrubbed_message
            _rt_token = _WAYFLOW_RUN_TOKEN.set(_run_token or "")
            # cinatra#3745 dispatch fence: a bound first task runs only on the
            # mount whose source the host bound; otherwise it fails here, before
            # any conversation is loaded or started.
            _fenced_message = _take_expected_source(params.get("message"), self.assistant)
            if _fenced_message is not None:
                params["message"] = _fenced_message

            # Propagate context_id to ApiCallStep via ContextVar so
            # X-Cinatra-A2A-Context-Id is injected on llm-bridge calls.
            _ctx_token = _WAYFLOW_CONTEXT_ID.set(task.get("context_id", "") or "")
            # cinatra#3745: the assistant that executes THIS task, never the active registry.
            _source_token = _set_executed_source_for(self.assistant)
            _records_token = _set_context_records_for(self.assistant)
            # cinatra#3745: the execution attempt THIS task's own message named.
            _attempt_token = _WAYFLOW_EXECUTION_ATTEMPT.set(
                _execution_attempt_from_message(params.get("message"))
            )
            # cinatra#3745: the publish decision THIS task's own message named.
            _decision_token = _WAYFLOW_PUBLISH_DECISION.set(
                _publish_decision_from_message(params.get("message"))
            )

            # cinatra#1194 — template-version-per-run: what executes is no
            # longer byte-identical to the published spec for agents with
            # loader-injected context subflows, so every run records WHICH
            # template version composed its graph (ids only; sidecar attached
            # at mount in _mount_one_sync).
            _ctx_inj = getattr(self.assistant, "_cinatra_context_injection", None)
            if isinstance(_ctx_inj, dict):
                print(
                    f"[agent_loader] context-injection run "
                    f"task={params['id']} "
                    f"templateVersion={_ctx_inj.get('templateVersion')} "
                    f"slots={_ctx_inj.get('slots')}"
                )

            # cinatra#4264 B1b: a Regenerate segment run executes only the
            # declared step and its filing node, of the flow version that
            # produced the reviewed revision. Everything that can refuse it
            # (the flow version first, then the snapshot bytes, the derivation
            # and the inputs) runs HERE, before any conversation or step; a
            # refusal raises into the outer handler, which fails the task.
            _segment_request = _regenerate_segment.read_segment_request(
                params.get("message")
            )
            _segment_run_id = None

            prioritize_task = params.get("metadata", {}).get("prioritize_task", False)
            tools_dict = self.assistant._referenced_tools_dict()
            if _segment_request is not None:
                conversation, _segment_run_id = _start_segment_conversation(
                    self.assistant, params.get("message"), _segment_request
                )
                # The snapshot values are read; the conversation and the
                # stored task history get the message without them.
                params["message"] = _regenerate_segment.redact_segment_request(params.get("message"))
            elif prioritize_task:
                conversation = await _load_waiting_conversation(
                    self.storage.load_task_conversation(
                        task_id=task["id"],
                        tools_dict=tools_dict,
                    ),
                    self.assistant,
                )
            else:
                conversation = await _load_waiting_conversation(
                    self.storage.load_context_conversation(
                        context_id=task["context_id"],
                        tools_dict=tools_dict,
                    ),
                    self.assistant,
                )

            _refusal_code = CONVERSATION_UNKNOWN_REFUSAL
            if _segment_request is None and _is_answer_message(params.get("message")):
                conversation, _refusal_code = await _take_waiting_conversation(
                    self.assistant, conversation, tools_dict, task
                )

            # cinatra#5989: an ANSWER (the host marks every resume) for a context
            # neither this runtime nor the host has a conversation for is refused
            # here, before anything below could start the flow from its
            # beginning: the runtime restarted, or the agent was installed
            # again, while the run waited, and its conversation was not kept, or
            # the flow that asked is not the one mounted now. The task is
            # stored failed with one agent message carrying the refusal code; the
            # host turns that into the run's failure reason. ONLY "no
            # conversation" is refused: a conversation that exists but is not
            # waiting for an answer keeps today's road below (the operator's
            # resume of a stopped orchestrator may rely on it). The mark is not
            # authenticated: a message without it is treated as today, so
            # dropping it restores today's behaviour and adding it only refuses
            # that message's own task.
            if (
                _segment_request is None
                and conversation is None
                and _is_answer_message(params.get("message"))
            ):
                print(
                    f"[agent_loader] _patched_run_task: answer refused, no "
                    f"conversation for its context task={task['id']}"
                )
                await self.storage.update_task(
                    task["id"],
                    state="failed",
                    new_messages=[_answer_refusal(str(task["id"]), _refusal_code)],
                )
                return

            needs_new_conv = _segment_request is None and (
                conversation is None
                or not isinstance(conversation.status, UserMessageRequestStatus)
            )

            if needs_new_conv:
                messages = None if conversation is None else conversation.message_list
                # Lift Cinatra dispatcher's JSON message body into
                # `start_conversation(inputs=...)`. See the
                # `_extract_start_inputs` docstring above for the run-id
                # propagation policy (preserve `cinatra_run_id`; alias to
                # `agent_run_id` when missing).
                _raw_start_inputs = _extract_start_inputs(params.get("message"))

                # WayFlow's `Flow.start_conversation(inputs=...)` raises
                # `ValueError: Input 'X' passed to start conversation is not
                # an expected input of the Flow` for ANY key not declared on
                # the Flow. Cinatra's dispatcher always sends
                # `cinatra_run_id`, and the run-id alias above adds
                # `agent_run_id` defensively — but the two are mutually
                # exclusive across our agent catalog (each flow declares
                # ONE or the OTHER, never both). Filter the parsed inputs
                # down to the keys this specific flow actually declares so
                # passing both aliases is safe regardless of convention.
                _start_inputs = _filter_inputs_to_flow_schema(
                    _raw_start_inputs, self.assistant
                )

                if _start_inputs:
                    try:
                        conversation = self.assistant.start_conversation(
                            messages=messages, inputs=_start_inputs
                        )
                    except TypeError as _start_exc:
                        # WayFlow signatures vary across pyagentspec / wayflowcore
                        # versions: 26.1.x accepts `inputs=`; older builds raise
                        # `TypeError: start_conversation() got an unexpected
                        # keyword argument 'inputs'`. Fall back ONLY for that
                        # exact signature mismatch — any other TypeError
                        # (e.g. a real bug inside start_conversation) must
                        # propagate. Other TypeErrors must surface normally.
                        _msg_str = str(_start_exc)
                        if "unexpected keyword argument" in _msg_str and "'inputs'" in _msg_str:
                            print(
                                "[agent_loader] start_conversation does not accept "
                                "inputs= on this wayflowcore build — falling back "
                                "to messages-only. Flow agents with required "
                                "StartNode inputs will hard-fail until the "
                                "wayflowcore pin is bumped."
                            )
                            conversation = self.assistant.start_conversation(
                                messages=messages
                            )
                        else:
                            raise
                else:
                    conversation = self.assistant.start_conversation(messages=messages)
                # Intentionally skip the upstream pre-execute block here.
                # See _patch_wayflow_flow_skip_pre_execute docstring and
                # https://github.com/oracle/wayflow/issues/151 for rationale.

            from typing import cast as _cast
            conversation = _cast(object, conversation)

            # cinatra#4264: record the listed nodes' inputs in THIS leg (the
            # initial message and every resume carry the list). The root
            # conversation is the one about to execute and the root flow is its
            # component (or the component's `flow` for an Agent-wrapped root):
            # only a step of that flow, running in that conversation (or in one
            # whose component is that flow), is recorded; a subflow's step is
            # not, even when it shares a root node's id.
            _snap_recorder = _step_snapshot.snapshot_recorder_for_leg(
                params.get("message"),
                flow_sha256=getattr(self.assistant, "_cinatra_flow_sha256", "") or "",
                key=os.environ.get("CINATRA_CONTEXT_ATTEST_KEY"),
                conversation=conversation,
            )
            _snap_token = _STEP_SNAPSHOT_RECORDER.set(_snap_recorder)

            a2a_input_message = params["message"]
            wayflow_input_message = _convert_a2a_messages_to_wayflow_messages(
                [a2a_input_message]
            )[0]
            conversation.append_message(wayflow_input_message)  # type: ignore[union-attr]

            try:
                status = await conversation.execute_async()  # type: ignore[union-attr]

                new_wayflow_messages = []
                for message in reversed(conversation.get_messages()):  # type: ignore[union-attr]
                    if message.role == "assistant":
                        new_wayflow_messages.append(message)
                    else:
                        break
                new_wayflow_messages.reverse()

                new_a2a_messages = _convert_wayflow_messages_to_a2a_messages(
                    new_wayflow_messages
                )
            except Exception as _exc:
                _print_task_exception("EXCEPTION", task["id"], _exc)
                if isinstance(_exc, _waiting_calls.StepLeftWaitingCalls):
                    refusal = _answer_refusal(str(task["id"]), _waiting_calls.STEP_LEFT_WAITING_CALLS_REFUSAL)
                    await self.storage.update_task(task["id"], state="failed", new_messages=[refusal])
                else:
                    await self.storage.update_task(task["id"], state="failed")
                raise
            else:
                # cinatra#4264 B1b: a segment that did not finish fails here,
                # before its outcome is stored (no input-required state and no
                # conversation; the task's working state already exists); it
                # is never parked for a resume
                # (a resumed leg carries no request, so it would sign no
                # receipt and pass no capability check).
                if _segment_request is not None:
                    _regenerate_segment.require_segment_finished(isinstance(status, FinishedStatus))
                if isinstance(status, UserMessageRequestStatus) or isinstance(
                    status, ToolRequestStatus
                ):
                    task_state = "input-required"
                    # cinatra#3745: record which step of the flow paused the run.
                    _gate_node_id = _find_yielding_step_id(status, conversation)
                    _gate_claim = _sign_gate_node_claim(os.environ.get("CINATRA_CONTEXT_ATTEST_KEY"), task.get("context_id"), task.get("id"), _gate_node_id)
                    _attach_gate_node_claim(new_a2a_messages, _gate_claim, str(task["id"]))
                elif isinstance(status, FinishedStatus):
                    task_state = "completed"
                    # Prepend (NOT append) a synthetic A2A DataPart message
                    # carrying the EndNode declared output values under the sentinel key
                    # `__cinatra_endnode_outputs__`. The Cinatra
                    # dispatcher
                    # (packages/agents/src/execution.ts:handleWayflowTaskState)
                    # recognizes the sentinel, surfaces the structured
                    # values as `stepResults[0].output_data`, and strips
                    # the sentinel from the persisted history so chat UIs
                    # never render it.
                    #
                    # Insertion position matters for mixed-version tolerance:
                    # older TS consumers walk
                    # `history.slice().reverse().find(role===agent)` to find
                    # the last assistant text. If the sentinel message
                    # (role="agent", DataPart-only, no TextPart) were appended
                    # last, older code would read finalText as empty. Inserting
                    # at index 0 keeps the real final-assistant text at the tail
                    # of history, while newer code can still find the sentinel.
                    #
                    # Defensive: only fires for FinishedStatus (never
                    # partial / interrupt / failed); extraction failures
                    # are swallowed so a missing/renamed wayflowcore
                    # attribute can't destabilize the completion path.
                    try:
                        end_outputs, output_names = _extract_endnode_outputs_with_names(
                            status, conversation, self.assistant
                        )
                        if end_outputs:
                            data: Dict[str, Any] = {CINATRA_ENDNODE_OUTPUTS_SENTINEL: end_outputs}
                            if output_names is not None:
                                data[CINATRA_ENDNODE_OUTPUT_NAMES] = output_names
                            new_a2a_messages.insert(
                                0,
                                {
                                    "kind": "message",
                                    "role": "agent",
                                    "message_id": f"cinatra-endnode-outputs-{task['id']}",
                                    "parts": [{"kind": "data", "data": data}],
                                },
                            )
                    except Exception as _outputs_exc:
                        print(
                            f"[agent_loader] _patched_run_task: end-node "
                            f"outputs extraction failed task={task['id']}: "
                            f"{_outputs_exc}"
                        )
                else:
                    task_state = "completed"

                # cinatra#4264 B1b: a finished segment carries its signed
                # receipt; the application refiles the write only with it.
                if _segment_request is not None and isinstance(status, FinishedStatus):
                    _regenerate_segment.attach_segment_receipt(
                        new_a2a_messages,
                        _regenerate_segment.segment_receipt(
                            os.environ.get("CINATRA_CONTEXT_ATTEST_KEY"),
                            _segment_run_id,
                            _segment_request,
                        ),
                        str(task["id"]),
                    )

                # cinatra#4264: the leg's step snapshots ride its last message.
                if _snap_recorder is not None:
                    _step_snapshot.attach_step_snapshots(
                        new_a2a_messages, _snap_recorder.snapshots(), str(task["id"])
                    )

                # cinatra#5989: the host keeps the conversation of a run that
                # stops at a question, before anyone can answer it.
                if _segment_request is None and task_state == "input-required":
                    await _waiting_conversation.keep(
                        self.assistant,
                        conversation,
                        run_token=_run_token or "",
                        context_id=task.get("context_id", "") or "",
                        task_id=str(task["id"]),
                        fill=_substitute_placeholders,
                    )

                # cinatra#4264 B1b: a segment's conversation holds the
                # snapshot values as start inputs; it is not stored.
                await _regenerate_segment.store_task_outcome(
                    self.storage,
                    task,
                    state=task_state,
                    new_messages=new_a2a_messages,
                    conversation=conversation,
                    segment=_segment_request is not None,
                )
        except Exception as _outer_exc:
            # CINATRA HANG FIX: a raise from BEFORE the inner try-block (e.g.
            # `start_conversation`, `_referenced_tools_dict`, conversion or
            # `append_message`) would otherwise leave the blocking-mode
            # handler waiting up to 24h. fasta2a's
            # `Worker._handle_task_operation` swallows the exception and
            # only marks the task failed in storage — it does NOT call
            # `notifier.notify`, so `TaskManager.send_message`'s
            # `notifier.wait_for(task_id, timeout=86400)` never wakes up.
            # Mark the task failed defensively, then re-raise. The outer
            # `finally` block guarantees `notify` runs on any exit path.
            _print_task_exception("OUTER EXCEPTION", _task_id_for_notify, _outer_exc)
            try:
                await self.storage.update_task(_task_id_for_notify, state="failed")
            except Exception as _store_exc:
                print(
                    f"[agent_loader] _patched_run_task: storage.update_task "
                    f"to failed also raised for task={_task_id_for_notify}: "
                    f"{_store_exc}"
                )
            raise
        finally:
            # #1193 run-token spine (W2): reset the per-task ContextVars so the
            # run token / context id never leak across asyncio tasks reusing this
            # coroutine chain. Reset ONLY when set (load_task may raise first) —
            # this is the real try/finally reset the prior dead _ctx_token
            # capture never performed. Reset the run token first (LIFO wrt set).
            if _snap_token is not None:
                _STEP_SNAPSHOT_RECORDER.reset(_snap_token)
            if _decision_token is not None:
                _WAYFLOW_PUBLISH_DECISION.reset(_decision_token)
            if _attempt_token is not None:
                _WAYFLOW_EXECUTION_ATTEMPT.reset(_attempt_token)
            if _records_token is not None:
                _WAYFLOW_CONTEXT_RECORDS.reset(_records_token)
            if _source_token is not None:
                _WAYFLOW_EXECUTED_SOURCE.reset(_source_token)
            if _rt_token is not None:
                _WAYFLOW_RUN_TOKEN.reset(_rt_token)
            if _ctx_token is not None:
                _WAYFLOW_CONTEXT_ID.reset(_ctx_token)
            # CINATRA HANG FIX: always notify, regardless of success/failure
            # path. anyio.Event.set() is idempotent, so success paths that
            # already notified are unaffected. This guarantees blocking-mode
            # HTTP requests return promptly when the task transitions to a
            # terminal state — defense-in-depth against any early-raise path
            # not anticipated above.
            try:
                await self.notifier.notify(_task_id_for_notify)
            except Exception as _notify_exc:
                print(
                    f"[agent_loader] _patched_run_task: notifier.notify "
                    f"raised for task={_task_id_for_notify}: {_notify_exc}"
                )

    _patched_run_task.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched_run_task.__wrapped__ = _orig_run_task  # type: ignore[attr-defined]
    A2AAgentWorker.run_task = _patched_run_task  # type: ignore[method-assign]
    print(
        "[agent_loader] A2AAgentWorker.run_task patched "
        "(WayflowFlow pre-execute skipped — see github.com/oracle/wayflow/issues/151)"
    )


# ---------------------------------------------------------------------------


def _start_segment_conversation(
    assistant: Any, message: Any, request: Dict[str, Any]
) -> Tuple[Any, Optional[str]]:
    """cinatra#4264 B1b: the conversation of a Regenerate segment run, and the
    run id its receipt is signed for.

    In order, before any step: the mounted flow version against the request
    (``REGENERATE_FLOW_CHANGED``), each snapshot's sha256 over its bytes, the
    segment derived from the mounted pre-substitution document (cached per
    flow version and entry), the segment's start inputs. The segment document
    is loaded by the same loader and placeholder substitution as the mount,
    and cached on the mounted agent per (flowSha256, step, artifactNode,
    noteInput). Every refusal raises RegenerateSegmentError.
    """
    message_inputs = _extract_start_inputs(message) or {}
    derivation, inputs = _regenerate_segment.prepare_segment_run(
        request,
        mounted_flow_sha256=getattr(assistant, "_cinatra_flow_sha256", "") or "",
        working_doc=getattr(assistant, "_cinatra_working_doc", None),
        message_inputs=message_inputs,
    )
    key = (
        request["flowSha256"],
        request["step"],
        request["artifactNode"],
        request["noteInput"],
    )
    cache = getattr(assistant, "_cinatra_segment_flows", None)
    if not isinstance(cache, dict):
        cache = {}
        try:
            setattr(assistant, "_cinatra_segment_flows", cache)
        except Exception:
            pass
    flow = cache.get(key)
    if flow is None:
        loader = getattr(assistant, "_cinatra_spec_loader", None)
        if loader is None:
            raise _regenerate_segment.RegenerateSegmentError(
                _regenerate_segment.REGENERATE_SEGMENT_INVALID,
                "the mounted agent has no loader for its segment",
            )
        flow, _ = _load_flow_text(loader, json.dumps(derivation["doc"]))
        cache[key] = flow
    print(
        f"[agent_loader] regenerate segment step={request['step']} "
        f"artifactNode={request['artifactNode']} flow={request['flowSha256'][:12]}"
    )
    run_id = inputs.get("cinatra_run_id") or message_inputs.get("cinatra_run_id")
    return flow.start_conversation(inputs=inputs), run_id if isinstance(run_id, str) else None


def _is_apinode_only_flow(agent: Any) -> bool:
    """Return True if `agent` is a Flow whose steps lack BOTH InputMessageStep AND AgentExecutionStep.

    Replaces the fragile `"Only support Flow" not in str(exc)` substring match
    with a structural check.

    Inverts the predicate from a positive allowlist, which silently rejected
    `StartStep`, `OutputMessageStep`, and `CompleteStep` even though a flow
    containing those still lacks the chat steps wayflowcore requires. The
    wayflowcore validation rejects any flow without an InputMessageStep OR
    AgentExecutionStep — so the correct bypass condition is exactly
    `flow has neither step type`. Any other shape falls through and re-raises
    the original ValueError.

    The check inspects `agent.steps` (when `agent` IS a Flow) or
    `agent.flow.steps` (when the agent wraps a flow). False when there are
    no steps to inspect (defensive — let the unrelated ValueError bubble up
    unchanged).
    """
    # Flow may be the agent itself (drupal/wordpress content editors are
    # `component_type: Flow` at the OAS root) or nested under `agent.flow`.
    steps = getattr(agent, "steps", None)
    if steps is None:
        flow = getattr(agent, "flow", None)
        if flow is None:
            return False
        steps = getattr(flow, "steps", None)
    if isinstance(steps, dict):
        step_iter = list(steps.values())
    elif isinstance(steps, (list, tuple)):
        step_iter = list(steps)
    else:
        return False
    if not step_iter:
        return False
    chat_step_classes = {"InputMessageStep", "AgentExecutionStep"}
    for step in step_iter:
        if type(step).__name__ in chat_step_classes:
            return False
    return True


def _patch_serve_agent_flow_validation() -> None:
    """Bypass serve_agent validation for ApiNode-only flows (content editors).

    WayFlow 26.1.x raises ValueError inside serve_agent when a Flow has no
    InputMessageStep or AgentExecutionStep. One-shot content-editor flows
    (drupal/wordpress) use only ApiNode and are valid but fail this check.

    Gate the bypass on a STRUCTURAL check (`_is_apinode_only_flow`) rather
    than a substring of the upstream error message. Unrelated ValueErrors are
    re-raised unchanged. We also assert `self.agent` is set before relying on
    it, so a future wayflowcore change that rearranges serve_agent's assignment
    order surfaces loudly rather than constructing a worker with a None
    assistant.
    """
    try:
        from wayflowcore.agentserver.server import (  # type: ignore[import-not-found]
            A2AServer as _Server,
        )
        from wayflowcore.agentserver.a2a._task_manager import (  # type: ignore[import-not-found]
            TaskNotifier,
        )
        from wayflowcore.agentserver.a2a._worker import (  # type: ignore[import-not-found]
            A2AAgentWorker,
        )
    except Exception as exc:
        print(
            f"[agent_loader] WARNING: _patch_serve_agent_flow_validation: "
            f"import failed: {exc}"
        )
        return

    if getattr(_Server.serve_agent, "__cinatra_patched__", False):
        return  # idempotent

    _orig = _Server.serve_agent

    def _patched(self: Any, agent: Any, url: Any = None) -> None:
        try:
            _orig(self, agent, url)
            return
        except ValueError as exc:
            # Structural gate. Unrelated ValueErrors propagate.
            if not _is_apinode_only_flow(agent):
                raise
            # Defensive: serve_agent's upstream impl is expected to set
            # self.agent BEFORE raising. If a future wayflowcore version
            # rearranges this, fall back to the input parameter and log
            # loudly so the regression is visible at startup.
            if getattr(self, "agent", None) is None:
                print(
                    "[agent_loader] WARNING: serve_agent raised before "
                    "assigning self.agent; using input agent as fallback. "
                    f"Original error: {exc}"
                )
                self.agent = agent
            self._task_notifier = TaskNotifier()
            self._worker = A2AAgentWorker(
                broker=self._broker,
                storage=self._storage,
                assistant=self.agent,
                notifier=self._task_notifier,
            )
            self.url = url
            print(
                f"[agent_loader] serve_agent validation bypassed for "
                f"ApiNode-only flow: {getattr(agent, 'id', '?')}"
            )

    _patched.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched.__wrapped__ = _orig  # type: ignore[attr-defined]
    _Server.serve_agent = _patched  # type: ignore[method-assign]
    print(
        "[agent_loader] A2AServer.serve_agent patched "
        "(ApiNode-only flow validation bypassed)"
    )


# ---------------------------------------------------------------------------
# Module-level helpers for in-progress-marker bookkeeping.
#
# Lifted out of the closure in `_patch_pyagentspec_deserialization_error_mask`
# so they can be unit-tested directly. The closure-internal version
# can't be exercised in isolation because the patched `deserialize`
# captures `_orig_deserialize` at patch-installation time; any attempt
# to stub-out the recovery path post-installation re-enters the same
# closure-captured fallback. Hoisting these to module scope gives the
# regression test a clean seam.
#
# `_DeserializationInProgressMarker` is imported lazily at first call
# (NOT at module load) so the import failure mode is no different from
# inside the closure: if the symbol moves or disappears in a future
# pyagentspec release, the helpers no-op gracefully and the cycle
# false-positive may resurface — error path is no worse than the stock
# container.
# ---------------------------------------------------------------------------


def _resolve_inprogress_marker_class() -> Optional[type]:
    """Lazy lookup of `_DeserializationInProgressMarker`.

    Returns None on layout drift so callers can short-circuit cleanly.
    """
    try:
        from pyagentspec.serialization.deserializationcontext import (  # type: ignore[import-not-found]
            _DeserializationInProgressMarker,
        )
    except Exception:
        return None
    return _DeserializationInProgressMarker


def _snapshot_inprogress_marker_keys(deserialization_context: Any) -> set:
    """Return the set of `loaded_references` keys whose value is currently
    an in-progress marker. Empty set on any layout drift.
    """
    marker_cls = _resolve_inprogress_marker_class()
    if marker_cls is None:
        return set()
    ctx_refs = getattr(deserialization_context, "loaded_references", None)
    if not isinstance(ctx_refs, dict):
        return set()
    return {k for k, v in ctx_refs.items() if isinstance(v, marker_cls)}


def _scrub_stale_inprogress_markers(
    deserialization_context: Any, baseline_keys: set
) -> None:
    """Remove `_DeserializationInProgressMarker` entries from
    `loaded_references` whose key is NOT in `baseline_keys`.

    Used by `_patch_pyagentspec_deserialization_error_mask` to scrub
    markers added during a failed first pass of
    `_resolve_content_and_build` so the `_orig_deserialize` retry does
    not re-enter `_load_reference` on a stale marker and raise a
    false-positive circular-dependency error that masks the real
    underlying ValidationError / TypeError. Defensive on layout drift:
    silently no-ops if `_DeserializationInProgressMarker` import fails
    or `loaded_references` is not a dict.

    See `_patch_pyagentspec_deserialization_error_mask` for the full diagnosis.
    """
    marker_cls = _resolve_inprogress_marker_class()
    if marker_cls is None:
        return
    ctx_refs = getattr(deserialization_context, "loaded_references", None)
    if not isinstance(ctx_refs, dict):
        return
    stale = {
        k
        for k, v in ctx_refs.items()
        if isinstance(v, marker_cls) and k not in baseline_keys
    }
    for k in stale:
        del ctx_refs[k]


def _patch_pyagentspec_deserialization_error_mask() -> None:
    """Unmask pyagentspec 26.1.0's `'error' required in context`.

    Upstream defect in
    `pyagentspec/serialization/pydanticdeserializationplugin.py:52-60`:
    on validation failure, the plugin constructs
    `InitErrorDetails(type=e.type, loc=e.loc, input=())` and feeds it to
    `ValidationError.from_exception_data(...)`. Pydantic v2 raises
    `TypeError: ValueError: 'error' required in context` whenever
    `type == "value_error"` and `ctx['error']` is missing — the real
    validation message is swallowed inside the secondary TypeError.

    This patch wraps the plugin's `deserialize` so that when it constructs
    `InitErrorDetails` for a `value_error`, we inject
    `ctx={"error": ValueError(<msg>)}` (preserving any pre-existing `ctx`).
    Non-`value_error` types are passed through unchanged. The result: the
    real pyagentspec validation message surfaces directly to the
    `agent_loader` per-agent loop instead of the misleading TypeError.

    Implementation notes:
    - Idempotent via the `_cinatra_error_mask_patch_applied` sentinel on
      the plugin class — re-imports are a no-op.
    - Touches `deserialize` only. `_partial_deserialize` already returns
      `validation_errors` as a list (no raise), so it's unaffected.
    - Preserves the original method signature exactly.
    - Diagnostic-only: does not change which agents mount or what
      validation rules apply; just makes the existing rejection legible.
    - If the upstream layout changes (no `InitErrorDetails` import,
      attribute renamed, etc.), the broad `except Exception` falls back
      to logging a warning and leaves the original `deserialize` in
      place. `_validate_live_class_names` will then catch the missing
      binding at startup.

    Remove this helper once pyagentspec ships the fix upstream and the
    pinned version in docker/wayflow/Dockerfile is bumped past it.
    """
    try:
        from pyagentspec.serialization.pydanticdeserializationplugin import (  # type: ignore[import-not-found]
            PydanticComponentDeserializationPlugin,
        )
        from pydantic_core import (  # type: ignore[import-not-found]
            InitErrorDetails,
            ValidationError,
        )
    except Exception as exc:
        print(
            f"[agent_loader] WARNING: _patch_pyagentspec_deserialization_error_mask: "
            f"import failed: {exc}"
        )
        return

    if getattr(
        PydanticComponentDeserializationPlugin,
        "_cinatra_error_mask_patch_applied",
        False,
    ):
        return  # idempotent — re-import / test re-run safe

    _orig_deserialize = PydanticComponentDeserializationPlugin.deserialize

    def _patched_deserialize(
        self: Any,
        serialized_component: Dict[str, Any],
        deserialization_context: Any,
    ) -> Any:
        # Snapshot in-progress marker keys BEFORE the first pass so we can
        # scrub markers added during a failed pass before the
        # `_orig_deserialize` retry.
        _baseline_inprogress = _snapshot_inprogress_marker_keys(
            deserialization_context
        )
        # Fast path: try the real deserialize. Almost all calls succeed
        # without producing validation_errors, so we should not impose
        # any cost on the success path.
        try:
            component, validation_errors = self._resolve_content_and_build(
                serialized_component=serialized_component,
                deserialization_context=deserialization_context,
            )
        except Exception:
            # Signature drift in `_resolve_content_and_build` (positional vs
            # keyword args, return-shape change, etc.) or inner
            # ValidationError / TypeError raised during a partial first pass
            # should fall back to the original `deserialize` so the loader
            # fails closed in exactly the same way as a stock container — but
            # scrub any in-progress markers placed during the failed pass FIRST
            # so the retry doesn't hit a false-positive `_load_reference` cycle
            # on the stale marker.
            _scrub_stale_inprogress_markers(
                deserialization_context, _baseline_inprogress
            )
            return _orig_deserialize(
                self, serialized_component, deserialization_context
            )
        if len(validation_errors) == 0:
            return component

        # Rewrap pyagentspec's `validation_errors` list with the missing
        # ctx so pydantic_core stops raising TypeError instead of the
        # real ValidationError. Mirrors the upstream code exactly except
        # for the value_error ctx injection.
        try:
            line_errors = []
            for e in validation_errors:
                kwargs: Dict[str, Any] = {
                    "type": e.type,
                    "loc": e.loc,
                    "input": (),
                }
                existing_ctx = getattr(e, "ctx", None)
                if e.type == "value_error":
                    merged_ctx: Dict[str, Any] = (
                        dict(existing_ctx)
                        if isinstance(existing_ctx, dict)
                        else {}
                    )
                    if "error" not in merged_ctx:
                        merged_ctx["error"] = ValueError(getattr(e, "msg", ""))
                    kwargs["ctx"] = merged_ctx
                elif isinstance(existing_ctx, dict):
                    kwargs["ctx"] = dict(existing_ctx)
                line_errors.append(InitErrorDetails(**kwargs))

            raise ValidationError.from_exception_data(
                title=component.__class__.__name__,
                line_errors=line_errors,
            )
        except (TypeError, KeyError, AttributeError) as exc:
            # `InitErrorDetails(**kwargs)` constructor drift or attribute
            # rename on `PyAgentSpecErrorDetails` means our rewrap path
            # broke. Fall back to the original `deserialize` — operators
            # see the original masked TypeError (no worse than the stock
            # container) and the breakage surfaces loudly on the next
            # rebuild via `_validate_live_class_names`.
            # Scrub stale markers from the failed first pass so the fallback
            # retry doesn't false-positive a cycle.
            _scrub_stale_inprogress_markers(
                deserialization_context, _baseline_inprogress
            )
            print(
                f"[agent_loader] WARNING: pyagentspec error-mask fallback "
                f"engaged ({type(exc).__name__}: {exc}); delegating to "
                f"upstream PydanticComponentDeserializationPlugin.deserialize"
            )
            return _orig_deserialize(
                self, serialized_component, deserialization_context
            )

    _patched_deserialize.__wrapped__ = _orig_deserialize  # type: ignore[attr-defined]
    PydanticComponentDeserializationPlugin.deserialize = _patched_deserialize  # type: ignore[method-assign]
    PydanticComponentDeserializationPlugin._cinatra_error_mask_patch_applied = True  # type: ignore[attr-defined]
    print(
        "[agent_loader] PydanticComponentDeserializationPlugin.deserialize patched "
        "(unmask pyagentspec 'error' required in context)"
    )


# ---------------------------------------------------------------------------
# Live-class-name guard. Runs once at startup after all patches are applied.
#
# Why: the four method-level patches above fail loudly if the bound method
# disappears (`Class.method = patched` raises AttributeError). The single
# string-name predicate `_is_apinode_only_flow` does NOT — it compares
# `type(step).__name__` against a hard-coded set, so a wayflowcore rename
# would silently misclassify flows. This guard fails the container at startup
# with an actionable message instead of letting requests silently route through
# the wrong branch in production.
# ---------------------------------------------------------------------------


# Symbols the loader binds against. Each tuple: (qualified import path,
# attribute name to verify on the imported class). Method bindings cover the
# four patches; the bare-class entries cover the string-name predicate set.
_LIVE_CLASS_BINDINGS: Tuple[Tuple[str, str, Optional[str]], ...] = (
    ("wayflowcore.steps", "ApiCallStep", "_execute_request"),
    ("wayflowcore.steps", "InputMessageStep", "_invoke_step_async"),
    ("wayflowcore.steps", "AgentExecutionStep", None),
    ("wayflowcore.a2a.a2aagent", "A2AAgent", "start_conversation"),
    ("wayflowcore.agentserver", "A2AServer", "serve_agent"),
    # cinatra#4264 step snapshots: the capture wraps Step.invoke_async
    # (`_patch_step_snapshot_capture`, which also checks its parameters).
    ("wayflowcore", "Step", "invoke_async"),
    # #1193 token hygiene. `A2AStorage.submit_task` persists the inbound A2A
    # message into task history BEFORE the worker's pop runs, so an unpatched
    # submit_task durably stores the RAW per-run credential and echoes it in the
    # JSON-RPC response. The patch is startup-FATAL (see
    # `_patch_a2a_storage_scrub_run_token`); this binding makes an upstream
    # rename surface here too, rather than only as a patch-install failure.
    (
        "wayflowcore.agentserver.a2a._storage",
        "A2AStorage",
        "submit_task",
    ),
    (
        "pyagentspec.serialization.pydanticdeserializationplugin",
        "PydanticComponentDeserializationPlugin",
        "deserialize",
    ),
    # wayflowcore Extended ParallelFlowNode ordering patch. Bound at
    # `_patch_parallel_flow_node_extended_order`. We list both the basic and
    # Extended pyagentspec classes (bare-class entries, `method_attr=None`) so
    # a future wayflowcore bump that renames or removes either trips
    # `_validate_live_class_names` at startup instead of silently letting the
    # Extended class go unhandled.
    (
        "pyagentspec.flows.nodes.parallelflownode",
        "ParallelFlowNode",
        None,
    ),
    (
        "wayflowcore.agentspec.components",
        "ExtendedParallelFlowNode",
        None,
    ),
    (
        "wayflowcore.steps.parallelflowexecutionstep",
        "ParallelFlowExecutionStep",
        None,
    ),
    # pyagentspec `_is_python_primitive_type` guard. Bound at
    # `_patch_pyagentspec_is_python_primitive_type_guard`. The patched method
    # lives on the private `_DeserializationContextImpl` subclass; if
    # pyagentspec ever renames or hoists the method to a different class, the
    # patch installation logs a warning and skips, but the startup guard
    # surfaces the binding loss explicitly.
    (
        "pyagentspec.serialization.deserializationcontext",
        "_DeserializationContextImpl",
        "_is_python_primitive_type",
    ),
    # pyagentspec A2A timeout defaults patched in
    # `_patch_a2a_pydantic_timeouts`. If pyagentspec renames these classes the
    # patch silently skips; the live class-name guard surfaces the binding loss
    # at startup instead.
    (
        "pyagentspec.a2aagent",
        "A2ASessionParameters",
        None,
    ),
    (
        "pyagentspec.a2aagent",
        "A2AConnectionConfig",
        None,
    ),
)


def _wayflowcore_version() -> str:
    try:
        from importlib.metadata import version  # type: ignore[import-not-found]

        return version("wayflowcore")
    except Exception:  # pragma: no cover — defensive
        return "unknown"


def _patch_blocking_timeout() -> None:
    """Raise wayflowcore's blocking-task timeout to the batch-LLM SLA
    (`_DEFAULT_BLOCKING_TIMEOUT_SECONDS`, currently 24 h).

    When a WayFlow task uses configuration.blocking=True the task manager
    waits up to _BLOCKING_REQUESTS_MAX_TIME_SECONDS before returning a
    -32603 "Time out error". This patch aligns it with the ApiNode + A2A
    Pydantic timeouts so a blocking step in a batch-LLM-orchestrating flow can
    wait for the batch to land (up to 24 h per OpenAI batch SLA). The A2A spec
    does not mandate a particular blocking-timeout value — this is a
    wayflowcore implementation detail, so extending it is spec-compliant. Cinatra
    does NOT currently configure a BullMQ job timeout, so this 24 h
    ceiling IS the practical upper bound for a single blocking task
    slot; operators who want a shorter cap should declare it explicitly
    on the WayFlow request or upstream (MCP `agent_run.timeoutSeconds`
    accepts values 1-86400).
    """
    try:
        import wayflowcore.agentserver.a2a._task_manager as _tm  # type: ignore[import-not-found]
    except Exception as exc:
        print(f"[agent_loader] WARNING: blocking-timeout patch import failed: {exc}")
        return

    current = getattr(_tm, "_BLOCKING_REQUESTS_MAX_TIME_SECONDS", None)
    if current is None:
        print(
            "[agent_loader] WARNING: _BLOCKING_REQUESTS_MAX_TIME_SECONDS not found in "
            "_task_manager — blocking timeout not patched"
        )
        return

    _tm._BLOCKING_REQUESTS_MAX_TIME_SECONDS = _DEFAULT_BLOCKING_TIMEOUT_SECONDS
    print(
        f"[agent_loader] _BLOCKING_REQUESTS_MAX_TIME_SECONDS patched "
        f"{current} → {_DEFAULT_BLOCKING_TIMEOUT_SECONDS} s "
        f"(aligned with ApiNode SLA for batch LLM workloads)"
    )


def _patch_a2a_pydantic_timeouts() -> None:
    """Align pyagentspec A2A Pydantic default timeouts with the global batch
    LLM SLA.

    Two pyagentspec defaults are too short for batch-LLM workflows:
      - A2ASessionParameters.timeout = 60.0   — overall session timeout
      - A2AConnectionConfig.timeout  = 600.0  — per-HTTP-request timeout

    A batch-LLM-orchestrating A2A agent flow can take 24 h. Both defaults
    trip well before that, surfacing as cryptic `session timed out` errors.
    Patch the field defaults at module load so any A2AAgent declared in an
    OAS Flow without explicit `connection_config`/`session_parameters`
    inherits the longer SLA. Operators who NEED a shorter timeout for a
    specific A2A delegation still get it via explicit OAS declaration.

    Idempotent (no-op if already patched).
    """
    try:
        from pyagentspec.a2aagent import (  # type: ignore[import-not-found]
            A2AConnectionConfig,
            A2ASessionParameters,
        )
    except Exception as exc:
        print(
            f"[agent_loader] WARNING: a2a-timeout patch import failed: {exc}"
        )
        return

    patched_any = False
    for cls, field_name, target in (
        (A2ASessionParameters, "timeout", _DEFAULT_HTTPX_TIMEOUT_SECONDS),
        (A2AConnectionConfig, "timeout", _DEFAULT_HTTPX_TIMEOUT_SECONDS),
    ):
        try:
            field = cls.model_fields[field_name]
            current = field.default
        except (AttributeError, KeyError) as exc:
            print(
                f"[agent_loader] WARNING: a2a-timeout patch: "
                f"{cls.__name__}.{field_name} not introspectable ({exc})"
            )
            continue
        if current == target:
            continue  # already aligned (idempotent)
        field.default = target
        try:
            cls.model_rebuild(force=True)
        except Exception as exc:
            # model_rebuild may fail in obscure ways; the field-default
            # mutation alone is usually sufficient for the runtime
            # behavior. Log + continue.
            print(
                f"[agent_loader] WARNING: a2a-timeout: model_rebuild for "
                f"{cls.__name__} raised ({exc}); field default still set"
            )
        patched_any = True
        print(
            f"[agent_loader] {cls.__name__}.{field_name} default patched "
            f"{current} → {target} s (batch LLM SLA)"
        )

    if not patched_any:
        print(
            "[agent_loader] a2a-timeout patch: no fields needed update (idempotent)"
        )


def _patch_pyagentspec_is_python_primitive_type_guard() -> None:
    """Guard `_is_python_primitive_type` against non-class annotations.

    Upstream defect in
    `pyagentspec/serialization/deserializationcontext.py:163` (26.1.0):

        def _is_python_primitive_type(self, annotation):
            if annotation is None:
                return False
            return issubclass(annotation, (bool, int, float, str))

    `issubclass()` raises `TypeError: issubclass() arg 1 must be a class`
    whenever `annotation` is a typing construct such as
    `Annotated[Enum, SerializeAsEnum(...)]` (the shape used by
    wayflowcore's `ExtendedAgentNode.caller_input_mode`). The TypeError
    propagates up through `_load_field` → `_load_component_with_plugin`
    and back into the patched `deserialize`, whose broad `except Exception`
    catches it and falls back to `_orig_deserialize`.
    The fallback re-enters `_load_reference` with a stale in-progress
    marker on the parent component, raising a *false-positive* cycle
    error that masks the real TypeError.

    Sibling fix to `_patch_pyagentspec_deserialization_error_mask` and the
    marker-cleanup logic inside it: this guard makes the TypeError disappear
    at its source so the failure path becomes "annotation not supported, try
    the next Union member" — pyagentspec's intended behavior at this code site.

    Implementation notes:
    - Idempotent via the `_cinatra_primitive_type_guard_patch_applied`
      sentinel on the deserialization context class.
    - Defensive imports: layout drift in the deserializer module is a
      warning-only no-op; the deserializer falls back to the upstream
      method and any new failure mode surfaces via
      `_validate_live_class_names` at startup.
    - Preserves the upstream method signature exactly.

    Remove once pyagentspec ships the guard upstream and the pinned
    version in `docker/wayflow/Dockerfile` is bumped past it.
    """
    try:
        from pyagentspec.serialization.deserializationcontext import (  # type: ignore[import-not-found]
            _DeserializationContextImpl,
        )
    except Exception as exc:
        print(
            f"[agent_loader] WARNING: _patch_pyagentspec_is_python_primitive_type_guard: "
            f"import failed: {exc}"
        )
        return

    if getattr(
        _DeserializationContextImpl,
        "_cinatra_primitive_type_guard_patch_applied",
        False,
    ):
        return  # idempotent — re-import / test re-run safe

    _orig_method = _DeserializationContextImpl._is_python_primitive_type

    def _patched_is_python_primitive_type(self: Any, annotation: Optional[type]) -> bool:
        if annotation is None:
            return False
        try:
            return issubclass(annotation, (bool, int, float, str))
        except TypeError:
            # Annotation is not a class (typing construct like
            # `Annotated[Enum, SerializeAsEnum(...)]`). Treat as "not a
            # python primitive" so the caller falls through to the
            # next Union member / explicit error path instead of
            # crashing the whole load with the stale-marker side
            # effect.
            return False

    _patched_is_python_primitive_type.__wrapped__ = _orig_method  # type: ignore[attr-defined]
    _DeserializationContextImpl._is_python_primitive_type = _patched_is_python_primitive_type  # type: ignore[method-assign]
    _DeserializationContextImpl._cinatra_primitive_type_guard_patch_applied = True  # type: ignore[attr-defined]
    print(
        "[agent_loader] _DeserializationContextImpl._is_python_primitive_type patched "
        "(guard against TypeError on non-class annotations)"
    )


def _patch_input_step_asks_for_waiting_calls() -> None:
    """cinatra#6469: what a waiting step does (`waiting_calls.py`).

    Every other input step runs as before. A waiting step asks the application,
    with the signed identity of the AI step in front of it. No: it is done, the
    flow goes on, no message is added. Yes: StepLeftWaitingCalls ends the task.
    A task whose message named no execution attempt is not asked about: its AI
    step's call carried no signed identity, and the application records a
    waiting call under one only.
    """
    from wayflowcore.steps import InputMessageStep  # type: ignore[import-not-found]
    from wayflowcore.steps.step import StepResult  # type: ignore[import-not-found]

    _original = InputMessageStep._invoke_step_async
    if getattr(_original, "__cinatra_patched__", False):
        return
    prefix = _waiting_calls.WAITING_STEP_ID_PREFIX

    async def _patched(self: Any, inputs: Dict[str, Any], conversation: Any) -> Any:
        own_id = getattr(self, "id", "")
        if not isinstance(own_id, str) or not own_id.startswith(prefix):
            return await _original(self, inputs, conversation)
        attempt = _WAYFLOW_EXECUTION_ATTEMPT.get()
        if attempt:
            step_id = own_id[len(prefix):]
            ctx_id = _WAYFLOW_CONTEXT_ID.get()
            token = os.environ.get("CINATRA_BRIDGE_TOKEN")
            proof = _step_proof(
                os.environ.get("CINATRA_CONTEXT_ATTEST_KEY"), ctx_id, step_id, attempt, _WAYFLOW_EXECUTED_SOURCE.get()
            )
            if not token or proof is None:
                raise _waiting_calls.WaitingCallsUnread(
                    "The AI step's identity cannot be signed, so its waiting calls cannot be read."
                )
            headers = {"X-Cinatra-Bridge-Token": token, "X-Cinatra-A2A-Context-Id": ctx_id, **proof[0]}
            if await _waiting_calls.ask(os.environ.get("CINATRA_BASE_URL", "http://host.docker.internal:3000"), headers):
                raise _waiting_calls.StepLeftWaitingCalls(step_id)
        return StepResult(outputs={self.USER_PROVIDED_INPUT: ""})

    _patched.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched.__wrapped__ = _original  # type: ignore[attr-defined]
    InputMessageStep._invoke_step_async = _patched  # type: ignore[method-assign]


def _patch_step_snapshot_capture() -> None:
    """cinatra#4264: record a listed node's FULL resolved inputs before it runs.

    wayflowcore calls ``Step.invoke_async(inputs, conversation)`` with the
    inputs the flow resolved for the step. When the leg's recorder (set by the
    patched run_task from the message's ``cinatra_snapshot_nodes``) is present,
    the wrapper hands it the step id, the inputs and the conversation; the
    recorder keeps only a listed TOP-LEVEL node of the root flow (its
    conversation is the root conversation itself). No recorder (the message
    listed no node): nothing is read and the step runs exactly as before. A
    fault of the recorder is logged and never fails the step.

    Startup-FATAL on drift: a missing ``Step.invoke_async``, or one whose
    parameters after ``self`` no longer begin with ``(inputs, conversation)``,
    raises RuntimeError (``install_invoke_capture``), and
    ``_LIVE_CLASS_BINDINGS`` names the method, so a wayflowcore bump cannot
    silently drop the capture or sign the wrong dictionary.
    """
    try:
        from wayflowcore import Step  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover
        # The live-class guard (`_validate_live_class_names`) names
        # wayflowcore.Step.invoke_async and fails the startup on this import.
        print(f"[agent_loader] WARNING: step snapshot patch import failed: {exc}")
        return
    _step_snapshot.install_invoke_capture(Step, _STEP_SNAPSHOT_RECORDER.get)


def _patch_parallel_flow_node_extended_order() -> None:
    """Fix Extended/Basic elif-ordering for ParallelFlowNode.

    Mirror of the documented `AgentSpecAgentNode` / `AgentSpecExtendedAgentNode`
    ordering bug. wayflowcore 26.1.1
    `_builtins_deserialization_plugin.py::convert_to_wayflow` checks
    `isinstance(comp, AgentSpecParallelFlowNode)` BEFORE the analogous
    `AgentSpecExtendedParallelFlowNode` branch. Because Extended* inherits
    from the basic class, the basic branch fires first for any Extended
    instance and the extended branch is unreachable.

    Concrete failure: the basic branch constructs
    `RuntimeParallelFlowExecutionStep(flows=[convert(sf) for sf in
    agentspec_component.subflows], max_workers=None, **_get_node_arguments(...))`
    — it never reads `inputs` / `outputs` / `max_workers` from the
    Extended class. So any OAS that declares `ParallelFlowNode.inputs` /
    `.outputs` to bridge parent DataFlowEdges loses those declarations
    silently and the parallel container runs with empty descriptors.

    Any OAS that uses the Extended ParallelFlowNode shape relies on the
    Extended fields. Without this patch, declared DataFlowEdges into the
    parallel container would silently lose their descriptors at runtime.

    This patch wraps the plugin's `convert_to_wayflow` so that when the
    incoming `agentspec_component` is an `AgentSpecExtendedParallelFlowNode`,
    we construct the runtime step ourselves using the Extended-shape
    fields (`flows`, `max_workers`, `_get_rt_nodes_arguments`). All other
    component types delegate to the upstream method unchanged.

    Implementation notes:
    - Idempotent via `_cinatra_parallel_extended_patch_applied` sentinel
      on the plugin class — re-imports / test re-runs are no-ops.
    - Defensive imports: if the wayflowcore layout drifts (module renamed,
      class missing, method missing), the broad `except Exception` falls
      back to logging a warning and leaving the original method in place.
      `_validate_live_class_names` then catches the missing binding at
      startup so operators see the regression loudly.
    - Preserves the original method signature exactly via `*args, **kwargs`.

    Remove this helper once wayflowcore ships the elif-ordering fix
    upstream and the pinned version in docker/wayflow/Dockerfile is bumped
    past it.
    """
    try:
        from wayflowcore.serialization import (  # type: ignore[import-not-found]
            _builtins_deserialization_plugin as _plugin_mod,
        )
        from pyagentspec.flows.nodes.parallelflownode import (  # type: ignore[import-not-found]
            ParallelFlowNode as AgentSpecParallelFlowNode,
        )
        from wayflowcore.agentspec.components import (  # type: ignore[import-not-found]
            ExtendedParallelFlowNode as AgentSpecExtendedParallelFlowNode,
        )
        from wayflowcore.steps.parallelflowexecutionstep import (  # type: ignore[import-not-found]
            ParallelFlowExecutionStep as RuntimeParallelFlowExecutionStep,
        )
    except Exception as exc:
        print(
            f"[agent_loader] WARNING: _patch_parallel_flow_node_extended_order: "
            f"import failed: {exc}"
        )
        return

    # Locate the deserialization plugin class. The exported class name in
    # wayflowcore 26.1.1 is `BuiltinsDeserializationPlugin`; fall back to
    # scanning the module if a future bump renames it.
    plugin_cls = getattr(_plugin_mod, "BuiltinsDeserializationPlugin", None)
    if plugin_cls is None:
        for attr in dir(_plugin_mod):
            obj = getattr(_plugin_mod, attr, None)
            if (
                isinstance(obj, type)
                and "Plugin" in attr
                and hasattr(obj, "convert_to_wayflow")
            ):
                plugin_cls = obj
                break
    if plugin_cls is None or not hasattr(plugin_cls, "convert_to_wayflow"):
        print(
            "[agent_loader] WARNING: _patch_parallel_flow_node_extended_order: "
            "deserialization-plugin class with convert_to_wayflow not found "
            "in wayflowcore.serialization._builtins_deserialization_plugin"
        )
        return

    if getattr(plugin_cls, "_cinatra_parallel_extended_patch_applied", False):
        return  # idempotent — re-import / test re-run safe

    _orig_convert = plugin_cls.convert_to_wayflow

    def _patched_convert(self: Any, *args: Any, **kwargs: Any) -> Any:
        # The basic-branch shadow ONLY triggers for genuine Extended
        # instances. For everything else (StartNode, AgentNode, ApiNode,
        # plain ParallelFlowNode, FlowNode, …) delegate to upstream
        # unchanged so the rest of the elif chain runs intact.
        comp = args[0] if args else kwargs.get("agentspec_component")
        if not isinstance(comp, AgentSpecExtendedParallelFlowNode):
            return _orig_convert(self, *args, **kwargs)

        # Mirror lines 1140-1148 of the upstream Extended branch verbatim.
        # `conversion_context.convert` is the canonical recursion the plugin
        # uses for sub-Flows, so we re-use it here. `metadata_info` is
        # consumed by `_get_rt_nodes_arguments`; the upstream caller passes
        # it via a positional/keyword arg that the wrapper relays.
        conversion_context = (
            args[1] if len(args) > 1 else kwargs.get("conversion_context")
        )
        tool_registry = (
            args[2] if len(args) > 2 else kwargs.get("tool_registry")
        )
        converted_components = (
            args[3] if len(args) > 3 else kwargs.get("converted_components")
        )
        metadata_info = (
            args[4] if len(args) > 4 else kwargs.get("metadata_info", None)
        )
        try:
            flows = [
                conversion_context.convert(f, tool_registry, converted_components)
                for f in comp.flows
            ]
            return RuntimeParallelFlowExecutionStep(
                flows=flows,
                max_workers=comp.max_workers,
                **self._get_rt_nodes_arguments(comp, metadata_info),
            )
        except (AttributeError, TypeError) as exc:
            # DO NOT delegate Extended instances to the original
            # `convert_to_wayflow` on layout drift. The original is the
            # known-bad basic-branch shadow path — falling back here would
            # silently strip the Extended fields. Raise a clear RuntimeError so
            # operators see the regression immediately and
            # `_validate_live_class_names` can corroborate which symbol drifted.
            raise RuntimeError(
                f"[agent_loader] Extended ParallelFlowNode patch failed to construct "
                f"ParallelFlowExecutionStep for ExtendedParallelFlowNode "
                f"(layout drift: {type(exc).__name__}: {exc}). Refusing to "
                f"delegate to the known-bad basic branch of "
                f"{plugin_cls.__name__}.convert_to_wayflow — that would drop "
                f"the Extended inputs/outputs silently. Rebuild the WayFlow "
                f"container against a compatible wayflowcore version, or "
                f"update _patch_parallel_flow_node_extended_order to match "
                f"the new layout."
            ) from exc

    # Silence the otherwise-unused class reference: imported for symmetry
    # with the basic branch and for clarity at the call site, but the
    # patched function only needs the Extended class to decide who owns
    # the conversion.
    _ = AgentSpecParallelFlowNode

    _patched_convert.__cinatra_patched__ = True  # type: ignore[attr-defined]
    _patched_convert.__wrapped__ = _orig_convert  # type: ignore[attr-defined]
    plugin_cls.convert_to_wayflow = _patched_convert  # type: ignore[method-assign]
    plugin_cls._cinatra_parallel_extended_patch_applied = True  # type: ignore[attr-defined]
    print(
        f"[agent_loader] {plugin_cls.__name__}.convert_to_wayflow patched "
        f"(ExtendedParallelFlowNode wins over basic ParallelFlowNode "
        f"in convert_to_wayflow elif chain)"
    )


def _validate_live_class_names() -> None:
    """Assert every wayflowcore symbol the loader depends on still exists.

    Raises RuntimeError listing every missing symbol so an operator bumping
    wayflowcore sees the full delta in one message rather than discovering
    breakage one bug at a time.
    """
    import importlib

    missing: List[str] = []
    for module_path, class_name, method_name in _LIVE_CLASS_BINDINGS:
        try:
            mod = importlib.import_module(module_path)
        except ImportError as exc:
            missing.append(f"{module_path} (ImportError: {exc})")
            continue
        cls = getattr(mod, class_name, None)
        if cls is None:
            missing.append(f"{module_path}.{class_name}")
            continue
        if method_name is not None and not hasattr(cls, method_name):
            missing.append(f"{module_path}.{class_name}.{method_name}")

    if missing:
        version = _wayflowcore_version()
        details = "\n  - ".join(missing)
        raise RuntimeError(
            f"[agent_loader] wayflowcore class-name guard failed against "
            f"wayflowcore=={version}. The following symbols the Cinatra "
            f"loader binds against are missing — patches and/or the "
            f"_is_apinode_only_flow predicate will not work as intended. "
            f"Update _LIVE_CLASS_BINDINGS and the affected patch/predicate "
            f"to match the new wayflowcore surface, then re-run the "
            f"smoke test:\n  - {details}"
        )

    print(
        f"[agent_loader] live-class-name guard passed "
        f"(wayflowcore=={_wayflowcore_version()}, "
        f"{len(_LIVE_CLASS_BINDINGS)} bindings verified)"
    )


# ---------------------------------------------------------------------------
# Draft/published separation via hash-signed marker file.
#
# The WayFlow runtime only mounts agents whose source dir has a valid
# `.cinatra-published.json` marker AND whose `cinatra/oas.json` hash matches
# the marker's `oasSha256`. Drafts written by `agent_source_write` overwrite
# the oas.json without updating the marker — the hash mismatch
# auto-invalidates the marker, so the loader treats the dir as unpublished
# until the next publish refreshes it.
#
# Marker file shape:
#   {
#     "packageName":    "@<vendor>/<slug>",
#     "packageVersion": "<semver>",
#     "oasSha256":      "<hex>",
#     "publishedAt":    "<ISO 8601>"
#   }
# ---------------------------------------------------------------------------

_PUBLISHED_MARKER_FILENAME = ".cinatra-published.json"

# In-progress marker. Written by `agent_source_write` immediately after each
# chat-builder OAS save; removed when `materializeAgentPackageToDisk` rebuilds
# the slug dir at publish time. Presence at the slug-dir level tells the reload
# reporter "this draft is intentional, not corruption" — surfaces a distinct
# `marker_in_progress_draft` kind_hint in the failed[] report (vs the alarming
# `marker_missing` / `marker_malformed` for genuinely corrupted or
# never-published dirs).
_IN_PROGRESS_MARKER_FILENAME = ".cinatra-in-progress.json"


def _has_in_progress_marker(slug_dir: Path) -> bool:
    """Return True iff `<slug_dir>/.cinatra-in-progress.json` exists.

    Cheap existence check — does NOT parse the marker. Used purely as a
    boolean signal to reclassify a marker-gate failure as a benign draft
    session vs marker corruption. We don't validate the contents because
    the in-progress signal is intent-annotation, not transaction state.
    """
    return (slug_dir / _IN_PROGRESS_MARKER_FILENAME).exists()


# ---------------------------------------------------------------------------
# Loader-owned marker STATE dir (cinatra#2873 "D7").
#
# The agent SOURCE tree is mounted READ-ONLY (`./extensions:/agents:ro` in
# docker-compose.yml and in the per-clone template) — a deliberate security
# posture, not an accident: the runtime must never mutate an operator's agent
# sources. It also must not try: `cinatra-cli`'s dev repo sync treats a
# `.cinatra-published.json` inside a companion checkout as TOOL-GENERATED
# DEBRIS and deletes it on the pinned-sync path.
#
# But the loader GATES every mount on that marker, and a fresh install ships
# none of them (the marker is not committed in the agent source repos), so the
# migration backfill below had nowhere to write: every write failed on the
# `ro` mount, every agent was skipped, and a fresh install served ZERO agents.
#
# Fix: the backfill writes the marker it DERIVES into a writable dir the
# LOADER owns, mirroring the source tree shape:
#
#     <state root>/<vendor>/<slug>/.cinatra-published.json
#
# and the marker gate consults it ONLY when the source dir carries no marker
# of its own. The precedence is absolute — a marker inside the source tree
# always wins, whatever its status — so the draft/published separation is
# untouched: a post-publish source edit still invalidates its published marker
# by hash, and the agent still gates.
#
# The state root holds DERIVED state, never a source of truth: it is rebuilt
# from the on-disk OAS bytes at every boot and every reload, so the fix needs
# no volume and no compose change to work. Mounting a volume at the state root
# only saves the (microsecond) re-derivation.
# ---------------------------------------------------------------------------

#: Operator override for the state root. Optional — the default works.
_MARKER_STATE_DIR_ENV = "CINATRA_AGENT_STATE_DIR"

#: Default state root inside the container image. Sibling of `/agents` so an
#: operator who WANTS persistence has an obvious path to mount a volume at.
_DEFAULT_MARKER_STATE_DIR = "/agents-state"

#: Sentinel for "resolve the loader-owned state root for me". An explicit
#: `None` DISABLES the state dir (source-tree markers only) — used by tests
#: that pin the pre-#2873 behavior.
_AUTO_STATE_ROOT: Any = object()


def _marker_state_fallback_root(agents_dir: Path) -> Path:
    """Per-tree fallback state root under the system temp dir.

    Keyed by the agents dir so two trees in one process (and two test runs)
    never share derived markers, while the SAME tree resolves the SAME root on
    every boot.
    """
    try:
        key_src = str(agents_dir.resolve())
    except OSError:
        key_src = str(agents_dir)
    digest = hashlib.sha256(key_src.encode("utf-8")).hexdigest()[:12]
    return Path(tempfile.gettempdir()) / f"cinatra-agent-state-{digest}"


def _state_root_usable(root: Path, *, create: bool) -> bool:
    """True iff `root` is a directory this process can write into.

    The writability PROBE runs in both modes so `create=True` (backfill) and
    `create=False` (discovery) always select the SAME candidate — otherwise a
    present-but-unwritable `/agents-state` would split the two apart and the
    gate would look for markers the backfill never wrote there.
    """
    if create:
        try:
            root.mkdir(parents=True, exist_ok=True)
        except OSError:
            return False
    if not root.is_dir():
        return False
    probe = root / f".cinatra-state-probe-{os.getpid()}"
    try:
        probe.write_text("", encoding="utf-8")
    except OSError:
        return False
    finally:
        try:
            probe.unlink()
        except OSError:
            pass
    return True


def resolve_marker_state_root(
    agents_dir: Path, *, create: bool
) -> Optional[Path]:
    """Resolve the writable state root for derived publish markers.

    Order: `$CINATRA_AGENT_STATE_DIR` (when set) → `/agents-state` → a
    per-tree dir under the system temp dir. Returns None only when NONE of
    them is writable, in which case the loader behaves exactly as it did
    before #2873 (source-tree markers only).
    """
    configured = (os.environ.get(_MARKER_STATE_DIR_ENV) or "").strip()
    candidates: List[Path] = []
    if configured:
        candidates.append(Path(configured))
    else:
        candidates.append(Path(_DEFAULT_MARKER_STATE_DIR))
    candidates.append(_marker_state_fallback_root(agents_dir))
    for index, candidate in enumerate(candidates):
        if _state_root_usable(candidate, create=create):
            if index > 0 and configured and create:
                print(
                    f"[agent_loader] WARNING: {_MARKER_STATE_DIR_ENV}="
                    f"{configured} is not writable — deriving publish markers "
                    f"under {candidate} instead"
                )
            return candidate
    return None


def _sidecar_marker_dir(
    state_root: Optional[Path], agents_dir: Path, slug_dir: Path
) -> Optional[Path]:
    """`<state root>/<vendor>/<slug>` for a slug dir inside `agents_dir`.

    Keyed off the RESOLVED relative path so the backfill (which walks raw
    entries) and the marker gate (which walks resolved dirs) always agree on
    one path per agent.
    """
    if state_root is None:
        return None
    try:
        rel = slug_dir.resolve().relative_to(agents_dir.resolve())
    except (OSError, ValueError):
        return None
    return state_root / rel


def _inspect_marker_file(
    marker_path: Path,
    oas_path: Path,
    *,
    precomputed_oas_sha256: Optional[str] = None,
) -> Dict[str, Any]:
    """Inspect ONE marker file; return the structured outcome.

    Outcome shapes:
      { "status": "valid",        "marker": <parsed dict> }
      { "status": "missing"  }                       # no marker file on disk
      { "status": "malformed",    "error": str }     # marker JSON parse / schema fail
      { "status": "hash_mismatch","marker_sha": str, "actual_sha": str }
      { "status": "io_error",     "error": str }

    Callers gate mounting on `status == "valid"`. The reload-discovery path
    uses the `missing`/`malformed`/`hash_mismatch` distinction to surface a
    `draft_overrides_published` kind in the reload report.

    When the caller has already read the OAS bytes for some other purpose
    (fingerprint computation, etc.), it MUST pass that hash via
    `precomputed_oas_sha256` so this function does not re-read the file.
    Re-reading opens a TOCTOU window where the host backing the `:ro` mount can
    flip the file between marker validation and actual mount. Pinning the hash
    means the marker validates against EXACTLY the bytes the caller is about to
    use.
    """
    if not marker_path.exists():
        return {"status": "missing"}
    try:
        raw = marker_path.read_text(encoding="utf-8")
    except OSError as exc:
        return {"status": "io_error", "error": f"{type(exc).__name__}: {exc}"}
    except UnicodeDecodeError as exc:
        # Invalid UTF-8 in the marker file MUST surface as malformed, not
        # bubble up as an unhandled exception that would crash startup
        # discovery and 500 the reload endpoint.
        print(
            f"[agent_loader] WARNING: {marker_path} not valid UTF-8 — treating "
            f"as malformed: {exc}"
        )
        return {"status": "malformed", "error": f"UnicodeDecodeError: {exc}"}
    try:
        parsed = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as exc:
        print(
            f"[agent_loader] WARNING: {marker_path} parse failed — treating "
            f"as missing: {type(exc).__name__}: {exc}"
        )
        return {"status": "malformed", "error": str(exc)}
    if not isinstance(parsed, dict):
        return {"status": "malformed", "error": "marker is not a JSON object"}
    required_keys = {"packageName", "packageVersion", "oasSha256", "publishedAt"}
    missing_keys = required_keys - set(parsed.keys())
    if missing_keys:
        return {
            "status": "malformed",
            "error": f"marker missing required keys: {sorted(missing_keys)}",
        }
    marker_sha = parsed.get("oasSha256")
    if not isinstance(marker_sha, str):
        return {"status": "malformed", "error": "oasSha256 must be a string"}
    if precomputed_oas_sha256 is not None:
        actual_sha = precomputed_oas_sha256
    else:
        try:
            actual_sha = hashlib.sha256(oas_path.read_bytes()).hexdigest()
        except OSError as exc:
            return {"status": "io_error", "error": f"{type(exc).__name__}: {exc}"}
    if marker_sha != actual_sha:
        return {
            "status": "hash_mismatch",
            "marker_sha": marker_sha,
            "actual_sha": actual_sha,
        }
    return {"status": "valid", "marker": parsed}


def _inspect_published_marker(
    slug_dir: Path,
    oas_path: Path,
    *,
    precomputed_oas_sha256: Optional[str] = None,
    sidecar_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Inspect the effective marker for `slug_dir`; return structured outcome.

    Outcome shapes are `_inspect_marker_file`'s, plus `"marker_source":
    "state-dir"` on an outcome that came from the loader-owned state dir.

    PRECEDENCE (cinatra#2873): a marker INSIDE the source dir always wins,
    whatever its status. The state-dir marker is consulted only when the
    source dir carries no marker at all, i.e. exactly the fresh-install case
    the source mount is read-only for. That ordering is what keeps the
    draft/published separation intact: an agent that WAS published carries a
    source marker, so a later source edit still resolves to `hash_mismatch`
    and still gates — a derived state-dir marker can never un-gate it.
    """
    source_outcome = _inspect_marker_file(
        slug_dir / _PUBLISHED_MARKER_FILENAME,
        oas_path,
        precomputed_oas_sha256=precomputed_oas_sha256,
    )
    if source_outcome["status"] != "missing" or sidecar_dir is None:
        return source_outcome
    state_outcome = _inspect_marker_file(
        sidecar_dir / _PUBLISHED_MARKER_FILENAME,
        oas_path,
        precomputed_oas_sha256=precomputed_oas_sha256,
    )
    if state_outcome["status"] == "missing":
        return source_outcome
    state_outcome["marker_source"] = "state-dir"
    return state_outcome


def _read_published_marker(
    slug_dir: Path,
    oas_path: Path,
    *,
    sidecar_dir: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    """Convenience wrapper for `_inspect_published_marker` — returns the
    parsed marker dict if status is "valid", None otherwise.

    Used by `discover_agents` (startup) where the only decision is mount
    vs skip. Reload uses `_inspect_published_marker` directly to surface
    the distinct failure kinds (`draft_overrides_published`,
    `marker_missing`, `marker_malformed`, `marker_io_error`, and the
    `marker_in_progress_draft` override when `.cinatra-in-progress.json`
    is present).
    """
    inspect = _inspect_published_marker(
        slug_dir, oas_path, sidecar_dir=sidecar_dir
    )
    return inspect["marker"] if inspect["status"] == "valid" else None


def _resolve_package_version_for_backfill(
    slug_dir: Path, parsed_oas: Dict[str, Any]
) -> str:
    """Cascade resolution for packageVersion during backfill.

    Order:
      1. sibling `package.json` `version` field
      2. `metadata.cinatra.packageVersion` from oas.json (older agents)
      3. literal "0.0.0-backfill" fallback
    """
    pkg_json_path = slug_dir / "package.json"
    if pkg_json_path.exists():
        try:
            pkg = json.loads(pkg_json_path.read_text(encoding="utf-8"))
            v = pkg.get("version") if isinstance(pkg, dict) else None
            if isinstance(v, str) and v.strip():
                return v.strip()
        except (OSError, ValueError, UnicodeDecodeError):
            pass
    if isinstance(parsed_oas, dict):
        meta_cinatra = (parsed_oas.get("metadata") or {}).get("cinatra") or {}
        if isinstance(meta_cinatra, dict):
            v = meta_cinatra.get("packageVersion")
            if isinstance(v, str) and v.strip():
                return v.strip()
    return "0.0.0-backfill"


def _backfill_missing_markers(
    agents_dir: Path,
    *,
    marker_state_root: Any = _AUTO_STATE_ROOT,
) -> int:
    """Derive a publish marker for every agent dir that lacks one.

    Writes the marker INTO the agent dir when that dir is writable, and into
    the loader-owned state root (`<state>/<vendor>/<slug>/`) when it is not —
    which is the normal case, because the agent SOURCE tree is mounted `:ro`
    (cinatra#2873). Before that fallback existed, every write failed on a
    fresh install and the loader served zero agents.

    Per-agent outcomes:
      - `.cinatra-in-progress.json` present  → skipped entirely. The
        chat-authoring flow is mid-draft; minting a marker for it would
        "publish" a draft that never went through `agent_source_publish`.
        (Mirrors the TS `backfillPublishedMarkers` guard.)
      - marker already in the SOURCE dir     → left untouched, even when
        stale. The source marker is the operator's/publisher's record; the
        loader's hash-mismatch path gates it, and the host-side TS backfill
        owns repairing it. Unchanged from before #2873.
      - marker in the state dir, matching the current OAS hash → no write.
      - otherwise → write (or re-derive) the marker, source dir first.

    Idempotent: a second run over an unchanged tree writes nothing. The state
    dir is derived state and is re-derived whenever the source OAS changes, so
    an operator who updates the sources under a read-only mount keeps serving
    them — a stale derived marker must never re-gate an agent that has no
    published marker of its own.

    Runs in `build_parent_app(agents_dir)` and at the head of every reload,
    NOT at module import — test fixtures that call `discover_agents` directly
    are unaffected unless they run the backfill themselves.

    Returns the count of markers written. Logs each one.
    """
    if not agents_dir.exists():
        return 0
    state_root = (
        resolve_marker_state_root(agents_dir, create=True)
        if marker_state_root is _AUTO_STATE_ROOT
        else marker_state_root
    )
    written = 0
    announced_readonly = False
    for vendor_entry in sorted(agents_dir.iterdir()):
        if vendor_entry.name.startswith(".") or not vendor_entry.is_dir():
            continue
        for slug_entry in sorted(vendor_entry.iterdir()):
            if slug_entry.name.startswith(".") or not slug_entry.is_dir():
                continue
            oas_path = slug_entry / "cinatra" / "oas.json"
            if not oas_path.exists():
                continue
            # In-progress draft guard — never promote a mid-draft dir.
            if _has_in_progress_marker(slug_entry):
                continue
            marker_path = slug_entry / _PUBLISHED_MARKER_FILENAME
            if marker_path.exists():
                continue  # already marked — leave alone
            try:
                raw_bytes = oas_path.read_bytes()
                oas_sha = hashlib.sha256(raw_bytes).hexdigest()
                parsed_oas = json.loads(raw_bytes.decode("utf-8"))
            except (OSError, ValueError, UnicodeDecodeError) as exc:
                print(
                    f"[agent_loader] backfill: skip {oas_path} "
                    f"({type(exc).__name__}: {exc})"
                )
                continue
            state_dir = _sidecar_marker_dir(state_root, agents_dir, slug_entry)
            state_marker_path = (
                state_dir / _PUBLISHED_MARKER_FILENAME
                if state_dir is not None
                else None
            )
            if state_marker_path is not None:
                already = _inspect_marker_file(
                    state_marker_path, oas_path, precomputed_oas_sha256=oas_sha
                )
                if already["status"] == "valid":
                    continue  # derived marker still matches these bytes
            meta_cinatra = (
                parsed_oas.get("metadata") or {}
            ).get("cinatra") or {} if isinstance(parsed_oas, dict) else {}
            pkg_name = meta_cinatra.get("packageName") if isinstance(meta_cinatra, dict) else None
            if not isinstance(pkg_name, str) or not pkg_name.startswith("@"):
                # Backfill using disk path when OAS metadata lacks packageName.
                pkg_name = f"@{vendor_entry.name}/{slug_entry.name}"
            pkg_version = _resolve_package_version_for_backfill(slug_entry, parsed_oas)
            try:
                mtime = oas_path.stat().st_mtime
                published_at = _datetime.datetime.fromtimestamp(
                    mtime, tz=_datetime.timezone.utc
                ).isoformat()
            except OSError:
                published_at = _datetime.datetime.now(
                    _datetime.timezone.utc
                ).isoformat()
            marker = {
                "packageName": pkg_name,
                "packageVersion": pkg_version,
                "oasSha256": oas_sha,
                "publishedAt": published_at,
            }
            payload = json.dumps(marker, indent=2) + "\n"
            label = f"{vendor_entry.name}/{slug_entry.name}"
            try:
                marker_path.write_text(payload, encoding="utf-8")
            except OSError as source_exc:
                if state_marker_path is None:
                    print(
                        f"[agent_loader] backfill: failed to write "
                        f"{marker_path} ({type(source_exc).__name__}: "
                        f"{source_exc}) and no writable state dir is "
                        f"available — {label} stays gated"
                    )
                    continue
                if not announced_readonly:
                    announced_readonly = True
                    print(
                        f"[agent_loader] backfill: {agents_dir} is not "
                        f"writable (expected — the agent sources mount "
                        f"read-only); deriving publish markers under "
                        f"{state_root}"
                    )
                try:
                    state_marker_path.parent.mkdir(parents=True, exist_ok=True)
                    state_marker_path.write_text(payload, encoding="utf-8")
                except OSError as state_exc:
                    print(
                        f"[agent_loader] backfill: failed to write "
                        f"{state_marker_path} ({type(state_exc).__name__}: "
                        f"{state_exc}) — {label} stays gated"
                    )
                    continue
                written += 1
                print(
                    f"[agent_loader] backfill marker {label} in state dir "
                    f"(oasSha256={oas_sha[:12]} version={pkg_version})"
                )
                continue
            written += 1
            print(
                f"[agent_loader] backfill marker {label} "
                f"(oasSha256={oas_sha[:12]} version={pkg_version})"
            )
    return written


# ---------------------------------------------------------------------------
# Discovery: walk agents/<vendor>/<slug>/cinatra/oas.json.
# ---------------------------------------------------------------------------


def extract_vendor_slug(oas_path: Path) -> Tuple[str, str]:
    """Read OAS JSON and return (vendor, slug) from metadata.cinatra.packageName.

    Format: `@<vendor>/<slug>` (npm scoped package name convention).

    Raises ValueError if metadata.cinatra.packageName is missing or malformed.
    """
    raw = oas_path.read_text(encoding="utf-8")
    substituted = _substitute_placeholders(raw)
    body = json.loads(substituted)
    md = body.get("metadata") or {}
    # Note: 'cinatra' here is the OAS metadata namespace key (per agent
    # packaging spec), NOT a vendor name. Vendor is derived from packageName.
    cmd = md.get("cinatra") or {}
    pkg = cmd.get("packageName")
    if not isinstance(pkg, str) or not pkg.startswith("@") or "/" not in pkg:
        raise ValueError(
            f"{oas_path}: metadata.cinatra.packageName missing or malformed "
            f"(expected '@<vendor>/<slug>', got {pkg!r})"
        )
    vendor, _, slug = pkg[1:].partition("/")
    if not vendor or not slug:
        raise ValueError(
            f"{oas_path}: metadata.cinatra.packageName empty vendor or slug "
            f"({pkg!r})"
        )
    return vendor, slug


def discover_agents(
    agents_dir: Path,
    *,
    marker_state_root: Any = _AUTO_STATE_ROOT,
) -> List[Tuple[str, str, Path, str]]:
    """Two-level scan: agents_dir/<vendor>/<slug>/cinatra/oas.json.

    Returns a list of (vendor, slug, oas_path, oas_sha256) tuples. The SAME
    bytes used to validate the published-marker hash are pinned via this
    returned fingerprint, and `_mount_one_sync` re-verifies its own read
    against it before mounting. This pins the contract: marker validates →
    these bytes → these bytes mounted, with no window for a host-side writer
    to flip the file in between.

    Skips:
      - dotfiles (.DS_Store, .gitkeep)
      - non-directory entries
      - vendor directories with no agent subdirs
      - subdirectories without cinatra/oas.json (probe pattern)
      - paths that escape agents_dir (path-traversal guard)
      - OAS files larger than 1 MB

    Reconciles the on-disk vendor/slug with the OAS metadata. If they differ,
    the OAS metadata wins (the runtime needs to mount under the canonical
    packageName, not whatever the operator named the directory). A warning
    is printed so renames are surfaced rather than silenced.
    """
    if not agents_dir.exists():
        return []
    agents_base = agents_dir.resolve()
    # Loader-owned markers for agents whose (read-only) source dir has none.
    # Read-only resolution: discovery never CREATES the state root — the
    # backfill that owns it does.
    state_root = (
        resolve_marker_state_root(agents_dir, create=False)
        if marker_state_root is _AUTO_STATE_ROOT
        else marker_state_root
    )

    def _safe_resolve(p: Path) -> "Path | None":
        if p.name.startswith("."):
            return None
        try:
            r = p.resolve(strict=True)
            r.relative_to(agents_base)  # path-traversal guard
            return r if r.is_dir() else None
        except (OSError, ValueError):
            return None

    results: List[Tuple[str, str, Path, str]] = []
    for vendor_entry in sorted(agents_dir.iterdir()):
        vendor_dir = _safe_resolve(vendor_entry)
        if vendor_dir is None:
            continue
        for slug_entry in sorted(vendor_dir.iterdir()):
            slug_dir = _safe_resolve(slug_entry)
            if slug_dir is None:
                continue
            # 'cinatra' here is the per-agent subdirectory marker baked into
            # the agent packaging spec, NOT a vendor name. Vendor is the
            # name of vendor_dir, NOT a literal here.
            oas_path = slug_dir / "cinatra" / "oas.json"
            if not oas_path.exists():
                continue  # probe pattern: skip dirs without oas.json
            try:
                if oas_path.stat().st_size > 1_048_576:
                    print(
                        f"[agent_loader] skipping {oas_path}: "
                        f"file exceeds 1 MB limit"
                    )
                    continue
            except OSError:
                continue
            # Read OAS bytes ONCE and bind the hash to the published-marker
            # check + downstream mount, closing the window for a host-side
            # writer to flip bytes in between.
            try:
                raw_bytes = oas_path.read_bytes()
            except OSError as exc:
                print(
                    f"[agent_loader] skipping {oas_path}: cannot read OAS "
                    f"bytes — {type(exc).__name__}: {exc}"
                )
                continue
            oas_sha256 = hashlib.sha256(raw_bytes).hexdigest()
            try:
                parsed_oas = json.loads(raw_bytes.decode("utf-8"))
                vendor, slug = _extract_vendor_slug_from_parsed(parsed_oas)
            except (ValueError, UnicodeDecodeError) as exc:
                print(
                    f"[agent_loader] skipping {oas_path}: cannot parse "
                    f"metadata.cinatra.packageName — {exc}"
                )
                continue
            disk_vendor = vendor_dir.name
            disk_slug = slug_dir.name
            if (vendor, slug) != (disk_vendor, disk_slug):
                print(
                    f"[agent_loader] WARNING: disk path "
                    f"{disk_vendor}/{disk_slug} does not match OAS "
                    f"packageName @{vendor}/{slug}; using OAS metadata "
                    f"(mount path will be /agents/{vendor}/{slug}/)"
                )
            # Gate on hash-signed marker, pinned to the bytes we just hashed.
            marker_inspect = _inspect_published_marker(
                slug_dir,
                oas_path,
                precomputed_oas_sha256=oas_sha256,
                sidecar_dir=_sidecar_marker_dir(
                    state_root, agents_dir, slug_dir
                ),
            )
            if marker_inspect["status"] != "valid":
                print(
                    f"[agent_loader] skipping {disk_vendor}/{disk_slug}: "
                    f"marker status={marker_inspect['status']} — treating "
                    f"as draft/unpublished"
                )
                continue
            results.append((vendor, slug, oas_path, oas_sha256))
    return results


def _extract_vendor_slug_from_parsed(parsed_oas: Any) -> Tuple[str, str]:
    """Same as `extract_vendor_slug(oas_path)` but operates on already-parsed
    JSON and avoids a second read of oas.json.

    Raises ValueError on missing/malformed packageName.
    """
    if not isinstance(parsed_oas, dict):
        raise ValueError("oas.json is not a JSON object")
    meta = parsed_oas.get("metadata", {})
    cinatra = meta.get("cinatra", {}) if isinstance(meta, dict) else {}
    pkg = cinatra.get("packageName") if isinstance(cinatra, dict) else None
    if not isinstance(pkg, str) or not pkg.startswith("@"):
        raise ValueError(
            f"metadata.cinatra.packageName missing or invalid: {pkg!r}"
        )
    body = pkg[1:]
    if "/" not in body:
        raise ValueError(
            f"metadata.cinatra.packageName missing slash separator: {pkg!r}"
        )
    vendor, slug = body.split("/", 1)
    if not vendor or not slug:
        raise ValueError(
            f"metadata.cinatra.packageName empty vendor or slug: {pkg!r}"
        )
    return vendor, slug


# ---------------------------------------------------------------------------
# Parent Starlette app: per-agent Mount + /.health.
# ---------------------------------------------------------------------------


def _discover_a2a_asgi_app(server: Any, label: str) -> Any:
    """Return an A2AServer's ASGI app, probing the wayflowcore 26.1.x surface.

    Discovery order:
      1. server.get_app(host, port)  — wayflowcore 26.1.x (verified accessor;
         returns a fresh A2AApp instance whose lifespan starts the worker).
      2. getattr(server, 'app', None) — legacy attribute, kept for forward
         compat with hypothetical wayflowcore versions that switch back.
      3. getattr(server, 'asgi_app', None) / server._app — same.
      4. Introspection: any callable attribute with a `router` attr.

    Note on get_app(host, port): `host` and `port` are used ONLY when
    `server.url` is None — to synthesize an AgentCard fallback URL. Since
    `serve_agent(agent, url=mount_url)` sets `server.url`, the host/port we
    pass here are effectively ignored. We still pass localhost defaults for
    safety.
    """
    if hasattr(server, "get_app") and callable(server.get_app):
        try:
            app = server.get_app(host="127.0.0.1", port=8000)
            print(f"[agent_loader] {label}: ASGI accessor = server.get_app()")
            return app
        except Exception as exc:  # pragma: no cover
            print(
                f"[agent_loader] {label}: server.get_app() raised "
                f"{type(exc).__name__}: {exc}; falling back to attribute probe"
            )

    # Deterministic attribute probe in a fixed order. Reject bound methods
    # (those would be method objects, not ASGI apps — `Mount(..., app=method)`
    # raises at first request, not at startup). We accept any attribute whose
    # value has a `router` (ASGI app shape).
    for attr_name in ("app", "asgi_app", "_app"):
        candidate = getattr(server, attr_name, None)
        if (
            candidate is not None
            and hasattr(candidate, "router")
            and not inspect.ismethod(candidate)
            and not inspect.isfunction(candidate)
        ):
            print(
                f"[agent_loader] {label}: ASGI accessor = server.{attr_name}"
            )
            return candidate

    raise RuntimeError(
        f"No ASGI accessor found on A2AServer for {label} "
        f"(tried .get_app(), .app, .asgi_app, ._app)"
    )


# ---------------------------------------------------------------------------
# Disk-walk discovery for hot-reload.
#
# `discover_agents()` (above) is the STARTUP discovery — it reconciles disk
# path vs OAS `metadata.cinatra.packageName` and uses OAS metadata for the
# mount label when they differ. That reconciliation is safe at startup but
# unsafe for reload: an existing-mounted agent whose oas.json becomes
# malformed mid-flight would be SKIPPED by `discover_agents()` and the
    # reload diff would treat it as removed, unmounting a still-serving agent.
#
# For reload, we walk the disk by DIRECTORY STRUCTURE (vendor/slug from the
# path itself) and split into two buckets:
#   - valid: file exists AND parses → eligible for mount/remount
#   - parse_failed: file exists but cannot be parsed → preserve any prior
#     mount, report the failure
#
# A label is considered "absent from disk" (true removed) ONLY if it appears
# in neither bucket. The reload diff uses (parsed + parse_failed) as the
# "present on disk" set.
# ---------------------------------------------------------------------------


def discover_agents_for_reload(
    agents_dir: Path,
    *,
    marker_state_root: Any = _AUTO_STATE_ROOT,
) -> Tuple[
    List[Tuple[str, str, Path, str]],  # valid: (vendor, slug, oas_path, fingerprint)
    List[Tuple[str, str, Path, str, Optional[str]]],  # parse_failed: (vendor, slug, oas_path, error, kind_hint)
]:
    """Reload-time discovery — directory-keyed, parse-failure-preserving.

    Walks `agents_dir/<vendor>/<slug>/cinatra/oas.json`. Returns two lists
    (valid, parse_failed). All present-on-disk labels (that should be
    reportable) appear in one of the two — labels absent from both buckets
    are eligible to be unmounted by the caller.

    Keys by DISK path (not OAS metadata), so two dirs whose OAS metadata
    claims the same packageName mount at distinct paths and don't collide at
    the label level.

    Gates on the `.cinatra-published.json` marker. Per-dir outcomes:
      - marker valid (hash match)        → emit to `valid`
      - marker missing/malformed AND label IS currently mounted
                                         → emit to parse_failed with
                                           kind_hint="draft_overrides_published"
        (the caller will surface this kind in the report AND preserve the
        prior live mount).
      - marker missing/malformed AND label is NOT currently mounted
                                         → silent skip (never been
        published; staying that way is correct).
      - actual JSON / file-read failures → emit to parse_failed with
                                           kind_hint=None (caller derives
                                           parse_failed / parse_failed_new).

    Note: this function does NOT know which labels are currently mounted.
    The caller (`MountedAgentRegistry.reload`) carries the
    `currently_mounted_labels` set in via a parameter. The function returns
    BOTH "valid" and "parse_failed" plus, separately, a third list of
    `unpublished_silent` labels — labels that have a present dir but lack a
    marker AND are not in the currently_mounted_labels. To keep the call
    site simple and the tuple shapes stable, we return `parse_failed`
    entries with `kind_hint="draft_overrides_published"` ONLY when the
    caller's mounted set includes the label; otherwise the function silently
    skips. To preserve a no-knowledge mode (tests calling this function
    directly without a caller), we accept an optional argument.
    """
    return _discover_agents_for_reload_inner(
        agents_dir,
        currently_mounted=frozenset(),
        marker_state_root=marker_state_root,
    )


def _discover_agents_for_reload_inner(
    agents_dir: Path,
    currently_mounted: "frozenset[str]",
    *,
    marker_state_root: Any = _AUTO_STATE_ROOT,
) -> Tuple[
    List[Tuple[str, str, Path, str]],
    List[Tuple[str, str, Path, str, Optional[str]]],
]:
    """Internal reload discovery that knows which labels are currently
    mounted. Lets `discover_agents_for_reload` (no arg) keep its no-knowledge
    behavior — useful for tests — while `MountedAgentRegistry.reload` passes
    the live set so `draft_overrides_published` can be reported on labels
    that ARE in the registry.
    """
    valid: List[Tuple[str, str, Path, str]] = []
    parse_failed: List[Tuple[str, str, Path, str, Optional[str]]] = []
    if not agents_dir.exists():
        return valid, parse_failed
    agents_base = agents_dir.resolve()
    state_root = (
        resolve_marker_state_root(agents_dir, create=False)
        if marker_state_root is _AUTO_STATE_ROOT
        else marker_state_root
    )

    def _safe_resolve(p: Path) -> "Path | None":
        if p.name.startswith("."):
            return None
        try:
            r = p.resolve(strict=True)
            r.relative_to(agents_base)  # path-traversal guard
            return r if r.is_dir() else None
        except (OSError, ValueError):
            return None

    for vendor_entry in sorted(agents_dir.iterdir()):
        vendor_dir = _safe_resolve(vendor_entry)
        if vendor_dir is None:
            continue
        for slug_entry in sorted(vendor_dir.iterdir()):
            slug_dir = _safe_resolve(slug_entry)
            if slug_dir is None:
                continue
            oas_path = slug_dir / "cinatra" / "oas.json"
            if not oas_path.exists():
                continue
            disk_vendor = vendor_dir.name
            disk_slug = slug_dir.name
            # Containment check on oas_path itself — a symlinked oas.json
            # could otherwise escape agents_dir.
            try:
                resolved_oas = oas_path.resolve(strict=True)
                resolved_oas.relative_to(agents_base)
            except (OSError, ValueError) as guard_exc:
                parse_failed.append(
                    (
                        disk_vendor,
                        disk_slug,
                        oas_path,
                        f"path-traversal guard: {type(guard_exc).__name__}: {guard_exc}",
                        None,
                    )
                )
                continue
            try:
                raw_bytes = oas_path.read_bytes()
            except OSError as exc:
                parse_failed.append(
                    (
                        disk_vendor,
                        disk_slug,
                        oas_path,
                        f"{type(exc).__name__}: {exc}",
                        None,
                    )
                )
                continue
            if len(raw_bytes) > 1_048_576:
                parse_failed.append(
                    (
                        disk_vendor,
                        disk_slug,
                        oas_path,
                        f"file exceeds 1 MB limit ({len(raw_bytes)} bytes)",
                        None,
                    )
                )
                continue
            fingerprint = hashlib.sha256(raw_bytes).hexdigest()
            # JSON parse here is the gate, not a side effect. Parse failures
            # go into parse_failed (not valid) so downstream diff treats them
            # as parse-failed-but-present.
            try:
                parsed = json.loads(raw_bytes.decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as exc:
                parse_failed.append(
                    (
                        disk_vendor,
                        disk_slug,
                        oas_path,
                        f"{type(exc).__name__}: {exc}",
                        None,
                    )
                )
                continue
            # Metadata-vs-disk warning is informational only — disk path wins
            # as the mount label.
            meta = (
                parsed.get("metadata", {}).get("cinatra", {})
                if isinstance(parsed, dict)
                else {}
            )
            pkg_name = meta.get("packageName") if isinstance(meta, dict) else None
            if isinstance(pkg_name, str) and pkg_name.startswith("@"):
                meta_label = pkg_name[1:]
                if meta_label != f"{disk_vendor}/{disk_slug}":
                    print(
                        f"[agent_loader] WARNING: disk path "
                        f"{disk_vendor}/{disk_slug} differs from OAS "
                        f"packageName @{meta_label}; mounting at disk "
                        f"path (disk path wins for reload)"
                    )
            # Gate on hash-signed marker. Drafts and stale post-publish edits
            # don't get mounted. If a currently-mounted label fails the gate,
            # we report it via parse_failed with a kind_hint that distinguishes
            # the FOUR failure modes so the caller can tell a benign draft
            # override from real corruption.
            marker_inspect = _inspect_published_marker(
                slug_dir,
                oas_path,
                precomputed_oas_sha256=fingerprint,
                sidecar_dir=_sidecar_marker_dir(
                    state_root, agents_dir, slug_dir
                ),
            )
            marker_status = marker_inspect["status"]
            if marker_status != "valid":
                label = f"{disk_vendor}/{disk_slug}"
                if label in currently_mounted:
                    # In-progress marker overrides all other kinds. When
                    # `agent_source_write` wrote the `.cinatra-in-progress.json`
                    # marker, the draft is intentional — distinguish from
                    # genuine corruption.
                    in_progress = _has_in_progress_marker(slug_dir)
                    if in_progress:
                        kind_hint = "marker_in_progress_draft"
                    else:
                        # Map marker status → reload report kind.
                        kind_for_status = {
                            "hash_mismatch": "draft_overrides_published",
                            "missing": "marker_missing",
                            "malformed": "marker_malformed",
                            "io_error": "marker_io_error",
                        }
                        kind_hint = kind_for_status.get(marker_status, "marker_invalid")
                    parse_failed.append(
                        (
                            disk_vendor,
                            disk_slug,
                            oas_path,
                            f"marker status={marker_status}"
                            f"{' (in-progress draft)' if in_progress else ''} "
                            f"(prior mount preserved)",
                            kind_hint,
                        )
                    )
                # else: silently skip — never been mounted; staying that way
                # is correct. Don't pollute the reload report.
                continue
            valid.append((disk_vendor, disk_slug, oas_path, fingerprint))
    return valid, parse_failed


# ---------------------------------------------------------------------------
# MountedAgentRegistry + reload endpoint.
# ---------------------------------------------------------------------------


class MountedAgent:
    """A single mounted agent's runtime state.

    `stack` is None during the brief window between `_mount_one_sync` (called
    from `build_parent_app`) and `registry.start()` (which enters the lifespan
    via `_enter_lifespan`). After startup, all `_active` agents have a stack.
    """

    __slots__ = (
        "label",
        "vendor",
        "slug",
        "oas_path",
        "fingerprint",
        "server",
        "sub_app",
        "stack",
        "mount",
        "composed_oas",
        "composed_sha256",
        "context_injection",
        "selected_source_binding",
    )

    def __init__(
        self,
        vendor: str,
        slug: str,
        oas_path: Path,
        fingerprint: str,
        server: Any,
        sub_app: Any,
        mount: Mount,
        composed_oas: Optional[Dict[str, Any]] = None,
        composed_sha256: Optional[str] = None,
        context_injection: Optional[List[Dict[str, Any]]] = None,
        selected_source_binding: Optional[Mapping[str, str]] = None,
    ) -> None:
        self.label = f"{vendor}/{slug}"
        self.vendor = vendor
        self.slug = slug
        self.oas_path = oas_path
        self.fingerprint = fingerprint
        self.server = server
        self.sub_app = sub_app
        self.stack: Optional["_AgentLifespan"] = None
        self.mount = mount
        self.selected_source_binding = selected_source_binding
        # cinatra#1194 — mount-time context-subflow injection sidecar. When the
        # loader injected declared slots, `composed_oas` holds the PRE-
        # placeholder-substitution composed document (what actually executes,
        # minus env values — safe to expose on the gated debug view),
        # `composed_sha256` fingerprints it (the source fingerprint alone no
        # longer identifies the runtime graph), and `context_injection` is the
        # per-slot report ({slot, definition, packageName, templateVersion}).
        # All None for a legacy / declaration-free agent.
        self.composed_oas = composed_oas
        self.composed_sha256 = composed_sha256
        self.context_injection = context_injection


def _read_bridge_token() -> Optional[str]:
    """Return the bridge token, or None if unset or whitespace-only."""
    tok = os.environ.get("CINATRA_BRIDGE_TOKEN") or ""
    tok = tok.strip()
    return tok or None


#: A declared-input title we are willing to fold into a synthesized
#: ``message_template``. Restricted to plain Jinja identifiers so the
#: generated ``{% if <name> %}{% endif %}`` guard can never inject markup.
# ---------------------------------------------------------------------------
# cinatra#2949 — derive `output_schema` for bridge ApiNodes from their own
# declared outputs.
#
# `/api/llm-bridge` accepts an OPTIONAL `output_schema` on the request body and
# forwards it to the orchestration layer, which is what makes a provider answer
# in a declared SHAPE rather than in prose (host: `src/app/api/llm-bridge/
# route.ts` -> `packages/llm/src/index.ts`; the development scripted provider
# shapes its deterministic answer from the same field). Authored OAS files never
# write that field — a bridge ApiNode ships `agent_id`, `system`, `user`,
# `agent_run_id` and the compiler-injected `cinatra_llm`, and nothing else.
#
# So a node could DECLARE typed outputs (`title`, `content`, ...) and still ask
# for free text. The host route parses the answer as JSON and spreads its keys;
# prose parses to nothing, so every declared output came back EMPTY while the
# call itself reported success, and the run failed one frame later at
# materialisation ("titleFrom output \"title\" did not resolve to a non-empty
# string") instead of at the call that actually went wrong.
#
# This is the load-time counterpart of `_reconcile_input_message_gates`: the
# shipped OAS on the read-only mount is never touched, EVERY installed agent
# benefits without an extension-repo change, and — because the request body is
# what changes — the scripted development provider and a real provider are
# asked for the same shape and cannot drift apart.
#
# Each property follows the SAME agentspec-property -> JSON-Schema convention
# the host compiler uses for an agent's own output schema
# (`packages/agents/src/oas-compiler.ts`, step 8 "Derive outputSchema"):
# `{type, title, format?, description?, items?}`.
#
# The ROOT additionally carries `required` (EVERY declared output) and
# `additionalProperties: false`. That is not decoration: this schema is
# forwarded VERBATIM into the OpenAI Responses API `text.format.json_schema`
# (by the provider connector's adapter), and
# the strict structured-output contract requires `required` to name every key in
# `properties` — an under-specified `required` is a deterministic 400 at the real
# provider (cinatra#1891 walk-2 DEFECT-2, pinned in
# `src/lib/artifacts/__tests__/matcher-runtime.test.ts`). The one other place in
# the repo that hands this path a schema, the artifact matcher
# (`src/lib/artifacts/matcher-runtime.ts`), emits exactly this root shape, so
# this pass matches the caller that is already proven against a live provider.
# A declared output is not optional — the node names it as an output it will
# read — so "every property is required" is the truthful reading, not a
# tightening. The compiler's step 8 omits both keywords because its schema is
# STORED on the template and never sent verbatim to a provider on this path.
#
# THE SAME RULE HOLDS BELOW THE ROOT (the second walk of cinatra#2949). The
# first version stopped at the root, so a node declaring `ideas: array<object>`
# asked for an array and said NOTHING about what belongs in an entry: a shaped
# answer came back as `{"ideas": [{}]}` — a non-empty list of empty entries, and
# the gate that offers those entries had nothing to offer. `required` +
# `additionalProperties: false` are not a root-only decoration: the strict
# structured-output surface applies the same rule to EVERY `properties` map it
# is handed, so a DECLARED member map at any depth needs exactly what the root
# needs. `_strict_declared_subschema` therefore walks the declaration and
# supplies those two keywords wherever the author declared members — and
# NOTHING else: every keyword the author actually wrote (`type`, `enum`,
# `format`, `description`, bounds) reaches the provider verbatim.
#
# The same holds for an ARRAY whose `items` the author never declared: the
# request then asks for a list and says nothing about its elements, which is
# the weakest thing this pass can ask for — a provider is free to answer with
# an empty list, and the compiled INPUT path has already been observed to be
# refused outright for an array with no `items` (see the step-7 note in
# `packages/agents/src/oas-compiler.ts`). Inventing an element shape would be
# worse: it would send a list shape the agent never declared. So the pass
# leaves it exactly as declared and names the path out loud instead.
#
# WHERE THE AUTHOR DECLARED NO MEMBERS the pass invents none — but it may not
# stay silent about the KEYWORDS either (cinatra#3133). `{"type": "object"}` is
# a declaration that says nothing about the inside, and the strict contract has
# no way to ask for that: `additionalProperties: false` is required on EVERY
# object node, so there is no open map to request, and ONE node without the
# keyword makes the provider refuse the WHOLE schema:
#
#     Invalid schema for response_format 'response': ...
#     'additionalProperties' is required to be supplied and to be false.
#
# Three shapes could stand in for "any object" under that contract: a CLOSED
# EMPTY object, a JSON string the caller parses, or an enumerated key set. The
# last two are not this pass's to take — it would have to invent the keys, or
# change the TYPE the calling node declared and every consumer of that output
# reads (the host route spreads the answer's keys). Dropping strictness is not
# per-node either: the schema is submitted as one strict request. So the pass
# emits the closed empty object — `{"type": "object", "properties": {},
# "required": [], "additionalProperties": false}` — which asks for an object and
# promises nothing inside it. That is exactly what the declaration said, and it
# is the shape the issue's own desired outcome names.
#
# An answer therefore still carries nothing there, and the pass SAYS SO — each
# such path is named in the per-node report and printed at load. That disclosure
# is the actionable half: the fix for a free-form member is one line in the
# AGENT's own OAS (`json_schema.items` / `json_schema.properties`), which is the
# other branch the issue itself names, and this pass then carries it without
# further change.
#
# A STEP OF PLAIN OUTPUTS WITH AN OPEN LEVEL is the exception (cinatra#7092): the
# closed empty object made such a step report success with an empty output. It
# carries its outputs, the open levels left open, under `open_output_schema`
# INSTEAD of `output_schema`. No provider enforces that: the bridge describes it
# in the request and checks the answer (`src/app/api/llm-bridge/_open-outputs.ts`).
# `_plain_schema` decides which declarations are plain; one list holds both sides
# to it: `docker/wayflow/tests/fixtures/plain_outputs.json`.
# ---------------------------------------------------------------------------

#: The host route the derivation applies to. Mirrors `targetsLlmBridge` in
#: `packages/agents/src/artifact-binding.ts`: the bare path, the authored
#: `{{CINATRA_BASE_URL}}` template form, or any absolute URL ending in it.
#: The declared-failure stop reads the same rule at call time
#: (`_install_step_declared_failure_stop`).
_LLM_BRIDGE_PATH = "/api/llm-bridge"


def _targets_llm_bridge(url: Any) -> bool:
    """True when an ApiNode `url` addresses the host's LLM bridge."""
    return isinstance(url, str) and url.endswith(_LLM_BRIDGE_PATH)


def _declared_members(node: Any) -> Optional[Dict[str, Any]]:
    """The member map a declaration carries, in EITHER agentspec spelling.

    A top-level `properties` and a nested `json_schema.properties` are the same
    declaration — the same fallback the host compiler applies to an object-typed
    input (`packages/agents/src/oas-compiler.ts`, step 7). An EMPTY map is not a
    declaration of members, so it reads as "nothing declared".
    """
    if not isinstance(node, dict):
        return None
    members = node.get("properties")
    if not isinstance(members, dict):
        nested = node.get("json_schema")
        members = nested.get("properties") if isinstance(nested, dict) else None
    return members if isinstance(members, dict) and members else None


def _declared_items(node: Any) -> Any:
    """The item declaration a declaration carries, in EITHER spelling."""
    if not isinstance(node, dict):
        return None
    items = node.get("items")
    if items is None:
        nested = node.get("json_schema")
        items = nested.get("items") if isinstance(nested, dict) else None
    return items


#: Schema keywords whose value is a LIST OF SUBSCHEMAS. An object node reached
#: through one of them is still an object node the provider validates, so the
#: pass has to carry the strict keywords into each branch (cinatra#3133).
_BRANCH_KEYWORDS = ("anyOf", "oneOf", "allOf")


def _declared_types(node: Any) -> List[str]:
    """Every type a declaration names, in EITHER spelling.

    `"object"` and the nullable list `["object", "null"]` say the same thing
    about the level: an answer may put an object there, so the strict contract
    asks the same two keywords of it (cinatra#3133). Reading only the string
    spelling would let a nullable object out of the pass unclosed.
    """
    if not isinstance(node, dict):
        return []
    declared = node.get("type")
    if isinstance(declared, str):
        return [declared]
    if isinstance(declared, list):
        return [entry for entry in declared if isinstance(entry, str)]
    return []


def _strict_declared_subschema(
    node: Any, path: str, free_form: List[str]
) -> Any:
    """One declared subschema -> the JSON Schema the request carries for it.

    Returns a COPY (the document's own declaration is read, never adopted), with
    exactly two keywords supplied on every OBJECT level: `required` naming every
    member listed under that level's own `properties`, and
    `additionalProperties: False`. Everything else the author wrote rides
    through byte-for-byte.

    An object level that declares NO members (`{"type": "object"}`) gets both
    keywords too, over an EMPTY member map (cinatra#3133): the strict contract
    has no open map, so a node without `additionalProperties` makes the provider
    refuse the whole schema, and the closed empty object is the honest shape for
    a declaration that says nothing about its inside. No member is invented. An
    ARRAY with no `items` at all is a different case — the strict contract asks
    nothing of it, and inventing an element shape would send a list the agent
    never declared — so that one is left exactly as declared. Both are appended
    to ``free_form``, so the caller reports what the request cannot promise.

    An OBJECT level is recognised in either spelling — `"object"` and the
    nullable `["object", "null"]` — and object levels reached through `anyOf` /
    `oneOf` / `allOf` or through the tuple spelling of `items` are carried down
    into as well, because the provider validates every one of them and a single
    node left open refuses the whole schema. A `$ref` is NOT followed: this pass
    resolves no references, so a referenced level is not one it emits.

    An authored `required` that names a SUBSET of the declared members is
    WIDENED, for the same reason the root widens: the strict surface has no
    notion of an optional key, and a member a node declares is a member it will
    read. That is the one authored keyword this pass overrides, and it overrides
    it only where it also supplies `additionalProperties`.
    """
    if not isinstance(node, dict):
        return node
    shape: Dict[str, Any] = {
        key: value for key, value in node.items() if key != "json_schema"
    }
    members = _declared_members(node)
    if members is not None:
        shape["properties"] = {
            name: _strict_declared_subschema(member, f"{path}.{name}", free_form)
            for name, member in members.items()
        }
        shape["required"] = list(shape["properties"])
        shape["additionalProperties"] = False
    elif "object" in _declared_types(node):
        # No members declared. The closed EMPTY object is the only shape the
        # strict contract can carry for "an object this declaration says nothing
        # about" — see the block comment above (cinatra#3133). The same two
        # keywords the declared branch supplies, over an empty member map: no
        # member is invented, and the path is still reported.
        shape["properties"] = {}
        shape["required"] = []
        shape["additionalProperties"] = False
        free_form.append(path)
    for keyword in _BRANCH_KEYWORDS:
        branches = node.get(keyword)
        if isinstance(branches, list):
            # An object node inside `anyOf`/`oneOf`/`allOf` is validated by the
            # provider exactly like one reached through `properties`, so it gets
            # the same treatment. Descending costs nothing where the keyword is
            # absent, and one branch left open refuses the whole schema.
            shape[keyword] = [
                _strict_declared_subschema(
                    branch, f"{path}|{keyword}[{index}]", free_form
                )
                for index, branch in enumerate(branches)
            ]
    items = _declared_items(node)
    if isinstance(items, list):
        # The tuple spelling: one declaration per position.
        shape["items"] = [
            _strict_declared_subschema(item, f"{path}[{index}]", free_form)
            for index, item in enumerate(items)
        ]
    elif items is not None:
        shape["items"] = _strict_declared_subschema(items, f"{path}[]", free_form)
    elif "array" in _declared_types(node):
        free_form.append(f"{path}[]")
    return shape


def _output_property_json_schema(
    prop: Any, free_form: Optional[List[str]] = None
) -> Optional[Dict[str, Any]]:
    """One declared output -> its JSON-Schema property, or None if unusable.

    `items` (and a nested `properties` map) accept BOTH the agentspec spellings
    the shipped OAS files use — a top-level key and the `json_schema` nesting —
    the same fallback the host compiler applies. The declared member shapes are
    carried down to every level by `_strict_declared_subschema`; a level that
    declares no members is emitted as the closed EMPTY object the strict
    contract requires (cinatra#3133), and its path lands in ``free_form`` for
    the caller to report.
    """
    if not isinstance(prop, dict):
        return None
    title = prop.get("title")
    type_ = prop.get("type")
    if not isinstance(title, str) or not title:
        return None
    if not isinstance(type_, str) or not type_:
        return None
    unreported: List[str] = []
    collected = unreported if free_form is None else free_form
    shape: Dict[str, Any] = {"type": type_, "title": title}
    fmt = prop.get("format")
    if isinstance(fmt, str) and fmt:
        shape["format"] = fmt
    description = prop.get("description")
    if isinstance(description, str) and description:
        shape["description"] = description
    members = _declared_members(prop)
    if members is not None:
        shape["properties"] = {
            name: _strict_declared_subschema(member, f"{title}.{name}", collected)
            for name, member in members.items()
        }
        shape["required"] = list(shape["properties"])
        shape["additionalProperties"] = False
    elif type_ == "object":
        # A whole declared output of type `object` naming no members: the same
        # closed EMPTY object, for the same reason (cinatra#3133).
        shape["properties"] = {}
        shape["required"] = []
        shape["additionalProperties"] = False
        collected.append(title)
    items = _declared_items(prop)
    if isinstance(items, list):
        # The tuple spelling: one declaration per position, each carried down
        # the same way (cinatra#3133).
        shape["items"] = [
            _strict_declared_subschema(item, f"{title}[{index}]", collected)
            for index, item in enumerate(items)
        ]
    elif items is not None:
        shape["items"] = _strict_declared_subschema(items, f"{title}[]", collected)
    elif type_ == "array":
        collected.append(f"{title}[]")
    return shape


#: Every keyword of a PLAIN declaration (cinatra#7092). A closed list: whatever
#: else is written (a branch, a condition, a pattern of names, a reference, a
#: positional item) makes the output one that is sent as before. The bridge has
#: the same list (`src/app/api/llm-bridge/_open-outputs.ts`).
_PLAIN_KEYWORDS = frozenset(
    "type title description default examples format pattern enum const properties "
    "required additionalProperties items minItems maxItems uniqueItems minLength "
    "maxLength minimum maximum".split()
)
_PLAIN_TYPES = frozenset("object array string number integer boolean null".split())


def _plain_schema(node: Any, path: str, open_levels: List[str]) -> Optional[Dict[str, Any]]:
    """A PLAIN declaration as the schema of an open step; None if it is not plain.

    Both agentspec spellings are read as one. An object level is OPEN, and its
    path is added to ``open_levels``, when it admits fields it does not name:
    `additionalProperties` is `true` or a schema, or it names none and does not
    close itself. Every other object level is closed.

    A member is required only where the author wrote it into `required`.
    ``_strict_declared_subschema`` widens that list because an enforcing provider
    knows no optional key, and then makes the model write every one. Nobody makes
    it write them here, and the bridge stops the step on a missing one.
    """
    nested = node.get("json_schema", {}) if isinstance(node, dict) else None
    if not isinstance(nested, dict):
        return None
    shape = {**nested, **{key: value for key, value in node.items() if key != "json_schema"}}
    types = shape.get("type")
    types = types if isinstance(types, list) else [types]
    members = shape.get("properties", {})
    required = shape.get("required", [])
    extra = shape.get("additionalProperties")
    if (
        not _PLAIN_KEYWORDS.issuperset(shape)
        or not types
        or not all(isinstance(entry, str) and entry in _PLAIN_TYPES for entry in types)
        or not isinstance(members, dict)
        or not (isinstance(required, list) and all(isinstance(name, str) for name in required))
        or ("additionalProperties" in shape and not isinstance(extra, (bool, dict)))
        or ("properties" in shape and "object" not in types)
    ):
        return None
    plain = {
        name: _plain_schema(member, f"{path}.{name}", open_levels)
        for name, member in members.items()
    }
    parts = list(plain.values())
    if isinstance(extra, dict) and extra:
        shape["additionalProperties"] = _plain_schema(extra, f"{path}.*", open_levels)
        parts.append(shape["additionalProperties"])
    if "items" in shape:
        shape["items"] = _plain_schema(shape["items"], f"{path}[]", open_levels)
        parts.append(shape["items"])
    if any(part is None for part in parts):
        return None
    if "object" in types:
        if extra not in (None, False) or (extra is None and not members):
            open_levels.append(path)
        else:
            shape["additionalProperties"] = False
            # A closed level cannot hold a field it does not name.
            required = [name for name in required if name in members]
        if "properties" in shape:
            shape["properties"] = plain
        shape.pop("required", None)
        if required:
            shape["required"] = required
    return shape


def _derive_bridge_output_schemas(
    doc: Any, label: str
) -> List[Dict[str, Any]]:
    """Give every bridge ApiNode that DECLARES outputs an `output_schema`.

    Mutates ``doc`` in place; returns a per-node report (empty when nothing was
    derived). Walks the WHOLE document, so a bridge ApiNode nested in a subflow
    — including one the context-subflow injection just composed in — is reached.

    Conservative on every edge:
      - a node whose `data` is missing or not an object is left alone (there is
        no request body to describe);
      - an AUTHORED `data.output_schema` always wins, so a hand-written shape is
        never overwritten (this also makes the pass idempotent);
      - a node that declares no outputs, or whose outputs are not ALL usable
        (a plain string `title` and `type`), is left alone rather than sent a
        partial shape that would silently drop a declared output.

    The root names every declared output in ``required`` and sets
    ``additionalProperties: False`` — see the block comment above for why that
    is load-bearing at the real provider and not cosmetic. EVERY object level
    below the root gets the same two keywords, including one that declares no
    members (emitted as the closed EMPTY object, cinatra#3133); such a level is
    still named in that node's report entry (and printed), because the request
    can then promise nothing about its contents.

    A node whose outputs are all plain and hold an open level gets
    ``open_output_schema`` instead (cinatra#7092, ``_plain_schema``).
    """
    report: List[Dict[str, Any]] = []

    def _walk(obj: Any) -> None:
        if isinstance(obj, dict):
            if obj.get("component_type") == "ApiNode" and _targets_llm_bridge(
                obj.get("url")
            ):
                _visit_bridge_node(obj)
            for value in obj.values():
                _walk(value)
        elif isinstance(obj, list):
            for value in obj:
                _walk(value)

    def _visit_bridge_node(node: Dict[str, Any]) -> None:
        data = node.get("data")
        if not isinstance(data, dict):
            return
        if data.get("output_schema") is not None or data.get("open_output_schema") is not None:
            return  # authored override — never overwritten
        outputs = node.get("outputs")
        if not isinstance(outputs, list) or not outputs:
            return
        properties: Dict[str, Any] = {}
        free_form: List[str] = []
        for prop in outputs:
            shape = _output_property_json_schema(prop, free_form)
            if shape is None:
                print(
                    f"[agent_loader] WARNING: {label}: bridge ApiNode "
                    f"{_quote_node_id(node.get('id') or node.get('name'))} declares an output "
                    f"without a usable title/type ({prop!r}); deriving NO "
                    f"output_schema for it — it keeps asking for free text."
                )
                return
            properties[shape["title"]] = shape
        open_levels: List[str] = []
        plain = {
            prop["title"]: _plain_schema(prop, prop["title"], open_levels)
            for prop in outputs
        }
        is_open = bool(open_levels) and None not in plain.values()
        data["open_output_schema" if is_open else "output_schema"] = {
            "type": "object",
            "properties": plain if is_open else properties,
            # Every declared output, and nothing else — the strict
            # structured-output contract the real provider enforces. An open step
            # keeps this at its root: the flow reads each output by its name.
            "required": list(properties),
            "additionalProperties": False,
        }
        node_id = node.get("id") or node.get("name")
        free_form = sorted(set(free_form))
        if is_open:
            free_form = sorted({*free_form, *open_levels})
            print(
                f"[agent_loader] NOTE: {label}: bridge ApiNode {_quote_node_id(node_id)} "
                f"does not name what is inside {', '.join(free_form)}; no "
                f"provider enforces its outputs, the bridge checks the answer."
            )
        elif free_form:
            # Not a defect in this pass: the agent declared no members here, so
            # the request cannot promise what is inside. Said out loud because
            # it is exactly what an answer will come back EMPTY inside — and
            # because the fix is one declaration in the agent's own OAS.
            print(
                f"[agent_loader] NOTE: {label}: bridge ApiNode {_quote_node_id(node_id)} "
                f"declares no members for {', '.join(free_form)}; the request "
                f"can promise nothing about them. An object level with no "
                f"declared members is sent CLOSED and EMPTY (the strict "
                f"structured-output contract has no open map), so an answer "
                f"carries nothing there. Declare the members in the agent's own "
                f"OAS (`json_schema.items` / `json_schema.properties`) to close "
                f"it properly."
            )
        report.append(
            {
                "node": node_id,
                "outputs": sorted(properties),
                "free_form": free_form,
            }
        )

    _walk(doc)
    return report


#: Matched with ``fullmatch`` (no anchors) so a trailing newline cannot sneak
#: past a ``$``-anchored ``match``.
_GATE_INPUT_TITLE_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _reconcile_input_message_gates(
    doc: Any, label: str
) -> List[Dict[str, Any]]:
    """cinatra#1830 — make HITL ``InputMessageNode`` gates mountable on the pin.

    pyagentspec 26.1.2 derives an ``InputMessageNode``'s expected inputs SOLELY
    from ``{{placeholder}}`` tokens in its optional ``message`` field
    (``_get_inferred_inputs``); the base component validator then rejects any
    explicitly-declared ``inputs`` title that is not in that inferred set
    ("received a property titled `X`, but did not expect any properties"). The
    cinatra HITL authoring form (the #1794 primitives doc, and the host
    ``oas-compiler`` which pins ``component_type == "InputMessageNode"``)
    deliberately declares the gate's inputs and feeds them via a
    ``DataFlowEdge`` — a shape the host needs (it surfaces the gate's declared
    DFE inputs to the renderer via the runtime interrupt payload) but the pinned
    runtime rejects.

    This load-time shim reconciles the two WITHOUT touching the shipped OAS or
    the host compiler contract: for every ``InputMessageNode`` that declares
    non-empty ``inputs``, it rewrites the node to wayflowcore's
    ``PluginInputMessageNode`` and synthesizes a ``message_template`` whose Jinja
    placeholders reproduce exactly the declared input titles — so the runtime
    infers the SAME inputs and the existing ``DataFlowEdge`` keeps delivering
    their values to the interrupt payload (and thus to the renderer). The
    synthesized template uses ``{% if <name> %}{% endif %}`` guards, which
    render to the empty string, so no gate payload text leaks into the
    conversation / renderer surface. The declared ``inputs`` descriptor is then
    dropped (the runtime rebuilds it from the template).

    OPT-IN VALUE SURFACING (#1625, D2): a gate that sets
    ``metadata.cinatra.surfaceGateInputs == True`` (strict identity) instead
    gets a JSON-object ``message_template`` that RENDERS each declared input's
    value (``"<name>": {% if <name> %}{{ <name> | tojson }}{% else %}null{%
    endif %}``). This is the ONLY channel that reaches the host on the pinned
    runtime: wayflowcore 26.1.2's a2a worker never writes ``task.metadata`` on
    an interrupt (so the host's ``pendingApproval`` path is dead) — the gate's
    input values reach the renderer only as the assistant-message JSON the host
    parses via its generic ``historyText → spreadFromOutput`` merge. Every gate
    WITHOUT the flag keeps the byte-identical empty-guard template, so no other
    gate-bearing agent's behavior changes. A publish gate (cinatra#4150: an id
    with ``PUBLISH_GATE_ID_PREFIX``, which only ``_insert_publish_gates`` can
    give) renders each value exactly, a falsy one included
    (``"<name>": {% if <name> is none %}null{% else %}{{ <name> | tojson }}{%
    endif %}``); ``is none`` keeps the input optional on the pin.

    Idempotent (skips a node already at ``PluginInputMessageNode`` or one that
    already carries a ``message_template``) and conservative (a node whose
    declared input titles are not all plain identifiers is left untouched, so it
    fails to mount LOUDLY into ``/.health`` ``failed_agents`` rather than being
    silently rewritten with unsafe markup). Mutates ``doc`` in place; returns a
    per-gate report (empty when nothing was rewritten).

    Runtime equivalence: both ``InputMessageNode`` and ``PluginInputMessageNode``
    deserialize to a wayflowcore ``InputMessageStep`` at runtime, so the interrupt
    semantics the dispatcher relies on (``state="input-required"`` →
    ``pending_approval``) are unchanged.
    """
    report: List[Dict[str, Any]] = []

    def _walk(obj: Any) -> None:
        if isinstance(obj, dict):
            if (
                obj.get("component_type") == "InputMessageNode"
                and isinstance(obj.get("inputs"), list)
                and len(obj["inputs"]) > 0
            ):
                # Map EVERY declared input to its title (None when the descriptor
                # is malformed or unnamed) — we must never drop the `inputs` list
                # unless every entry contributed a fold-able identifier, or the
                # DataFlowEdge feeding a silently-dropped input would dangle.
                titles = [
                    i.get("title") if isinstance(i, dict) else None
                    for i in obj["inputs"]
                ]
                already_templated = bool(obj.get("message_template"))
                all_ok = (
                    bool(titles)
                    and all(
                        isinstance(t, str) and _GATE_INPUT_TITLE_RE.fullmatch(t)
                        for t in titles
                    )
                    and len(set(titles)) == len(titles)  # no duplicate titles
                )
                # #1625 (D2) — OPT-IN value-surfacing gate template.
                # wayflowcore 26.1.2's a2a worker
                # (agentserver/a2a/_worker.py:run_task) surfaces an
                # input-required interrupt to the host SOLELY via the assistant
                # message(s) it appends (``update_task(new_messages=…)``) — it
                # NEVER writes ``task.metadata``. So the host's
                # ``task.metadata.pendingApproval`` channel (execution.ts) is
                # structurally always empty on the pin, and the ONLY way a gate's
                # DFE input VALUES reach the renderer is by RENDERING them into
                # the gate's own message text (the host's generic
                # ``historyText → spreadFromOutput`` path parses a whole-object
                # JSON agent message and spreads its keys into the renderer
                # values). The default empty ``{% if x %}{% endif %}`` guards
                # render to "" and thus surface NOTHING.
                #
                # A gate node that sets ``metadata.cinatra.surfaceGateInputs ==
                # True`` (STRICT identity — never a truthy coercion) opts into a
                # JSON-object template that renders each declared input as
                # ``"<t>": <t|null>`` via ``| tojson`` — grounded to compile,
                # stay optional, and produce parseable JSON both on the first
                # (all-None) visit and on re-entry in the pinned runtime. Every
                # other gate (the flag absent / not True) keeps the
                # BYTE-IDENTICAL empty-guard template — no other gate-bearing
                # agent's behavior changes.
                node_meta = obj.get("metadata")
                surface_gate_inputs = (
                    isinstance(node_meta, dict)
                    and isinstance(node_meta.get("cinatra"), dict)
                    and node_meta["cinatra"].get("surfaceGateInputs") is True
                )
                publish_gate = isinstance(obj.get("id"), str) and obj["id"].startswith(
                    PUBLISH_GATE_ID_PREFIX
                )
                if all_ok and not already_templated:
                    obj["component_type"] = "PluginInputMessageNode"
                    if surface_gate_inputs and publish_gate:
                        obj["message_template"] = (
                            "{"
                            + ", ".join(
                                '"' + t + '": {% if ' + t + " is none %}null{% else %}{{ "
                                + t + " | tojson }}{% endif %}"
                                for t in titles
                            )
                            + "}"
                        )
                    elif surface_gate_inputs:
                        obj["message_template"] = (
                            "{"
                            + ", ".join(
                                '"' + t + '": {% if ' + t + " %}{{ " + t
                                + " | tojson }}{% else %}null{% endif %}"
                                for t in titles
                            )
                            + "}"
                        )
                    else:
                        obj["message_template"] = "".join(
                            "{% if " + t + " %}{% endif %}" for t in titles
                        )
                    obj.pop("inputs", None)
                    report.append(
                        {
                            "node": obj.get("id") or obj.get("name"),
                            "inputs": titles,
                            "surfaceGateInputs": surface_gate_inputs,
                        }
                    )
                elif not already_templated:
                    print(
                        f"[agent_loader] WARNING: {label}: InputMessageNode "
                        f"{obj.get('id') or obj.get('name')!r} declares inputs whose "
                        f"titles are not all unique plain identifiers ({titles!r}); "
                        f"leaving it unrewritten — it will fail to mount on the "
                        f"pinned runtime (fail-loud into /.health failed_agents)."
                    )
            for v in obj.values():
                _walk(v)
        elif isinstance(obj, list):
            for item in obj:
                _walk(item)

    _walk(doc)
    return report


# ---------------------------------------------------------------------------
# cinatra#4150 — stop the run in front of a declared publishing step.
#
# A pack marks the node that publishes with `metadata.cinatra.publishes: true`
# (the host compiler reads the same key into `publishingSteps`). A model call
# cannot pause a run, and a flow of ApiNodes only runs straight through, so the
# stop has to be a real step: this pass puts ONE host-owned InputMessageNode,
# id `cinatra_publish_gate__<node>`, in front of each declared node. The gate
# runs through `_reconcile_input_message_gates` like any pack gate, and the
# runtime signs it in the gate claim of the pause, so the host can tell a
# publish gate from every other pause by its verified id.
#
# The flag may only ADD a stop. Anything that carries the key and is not a
# clean declaration refuses the load (that version does not mount; on a reload
# the version mounted before keeps serving), and so does a declared node the
# pass cannot put a gate in front of with certainty.
# ---------------------------------------------------------------------------

PUBLISH_GATE_ID_PREFIX = "cinatra_publish_gate__"
#: The node kinds that can be the publishing action (the compiler's set).
_PUBLISH_ACTION_KINDS = frozenset({"ApiNode", "AgentNode", "FlowNode", "ParallelFlowNode"})
#: The gate's one output. An InputMessageNode must declare exactly one string
#: output; nothing consumes this one.
_PUBLISH_GATE_OUTPUT = "cinatra_publish_gate_answer"


class PublishGateError(ValueError):
    """A publishing-step declaration the loader refuses to mount."""


# cinatra#6415 — a step its agent declared optional (`metadata.cinatra.optional`).
#
# The agent in charge of a step declares, in its own flow, that the step may
# fail without stopping the run (the compiler checks the declaration:
# checkOptionalSteps in packages/agents/src/validate-oas-runtime-invariants.ts):
#
#   metadata.cinatra.optional = { tolerates: ["could_not_run"(, "reported_failure")],
#                                 defaults: { <output title>: <value> }, reason?: <text> }
#
# At mount the loader WRAPS each declared step in the runtime library's catch
# node (`_wrap_optional_steps`), as it puts the publish stop in front of a
# publishing step. An author never writes the catch construct: a catch node, or
# an id or key with the reserved prefix, refuses the mount
# (`_refuse_reserved_optional_constructs`, the compiler's OAS-RUNTIME-018).
#
# The catch node names exception CLASSES (`except_on`), never catch-all: a
# person's stop reaches a running step as a refused host call (a plain
# RuntimeError), and a catch-all node would swallow it
# (docker/wayflow/tests/test_catch_node_runtime_behaviour.py). It names
#   - OPTIONAL_COULD_NOT_RUN_CLASS, raised by the patched ApiCallStep for a
#     call inside a wrapped step that could not run: the network or the
#     service did not answer, or it answered 5xx, 408 or 429;
#   - OPTIONAL_REPORTED_FAILURE_CLASS, the bridge's declared failure (the step
#     ran and reported that it could not do its work), only when the step
#     declares `reported_failure`.
# Before raising either one the patched step records the failure with the host
# (OPTIONAL_STEP_FAILURE_PATH); the host refuses a run that no longer
# runs. A failure that cannot be recorded raises a plain RuntimeError, which no
# catch node names, so the run stops. Both branches of the catch node lead to
# the step's one normal next step, which receives the declared defaults.
OPTIONAL_STEP_ID_PREFIX = "cinatra_optional_"
_CATCH_NODE_KINDS = ("PluginCatchExceptionNode", "CatchExceptionNode")
#: The exception class names the catch node of a wrapped step names. MUST equal
#: OPTIONAL_COULD_NOT_RUN_EXCEPTION and OPTIONAL_REPORTED_FAILURE_EXCEPTION in
#: packages/agents/src/validate-oas-runtime-invariants.ts.
OPTIONAL_COULD_NOT_RUN_CLASS = "OptionalStepCouldNotRun"
OPTIONAL_REPORTED_FAILURE_CLASS = "StepDeclaredFailureError"
#: The branch a caught failure takes; it leads where the normal branch leads.
OPTIONAL_TOLERATED_BRANCH = "cinatra_optional_tolerated"
#: The plugin version the pinned runtime library writes on its catch node.
_CATCH_NODE_PLUGIN_VERSION = "26.1.2"
_OPTIONAL_KINDS = ("could_not_run", "reported_failure")
_OPTIONAL_REASON_MAX = 200
_OPTIONAL_STEP_KINDS = frozenset({"ApiNode", "FlowNode"})
_INPUT_MESSAGE_KINDS = frozenset({"InputMessageNode", "PluginInputMessageNode"})
_UNREADABLE_KINDS = frozenset({"AgentNode", "ToolNode", "ManagerWorkers", "Swarm"})
#: The component kinds an optional step may hold (cinatra#6415 S3): anything
#: else is refused, never judged by a deny list. A template node only renders
#: text from its inputs and writes nothing. The compiler's
#: OPTIONAL_STEP_INNER_KINDS holds the same set.
_OPTIONAL_INNER_KINDS = frozenset(
    {
        "Flow",
        "StartNode",
        "EndNode",
        "ApiNode",
        "FlowNode",
        "MapNode",
        "ParallelFlowNode",
        "BranchingNode",
        "ControlFlowEdge",
        "DataFlowEdge",
        "PluginCatchExceptionNode",
        "PluginTemplateNode",
    }
)
#: The written url of a model step (the compiler's exact bridge route, S1).
_LLM_BRIDGE_WRITTEN_URL = "{{CINATRA_BASE_URL}}/api/llm-bridge"
#: Context-step markers (CONTEXT_MARKER_PREFIXES in packages/agents/src/artifact-binding.ts).
_CONTEXT_MARKER_PREFIXES = (
    "author-placed-context-resolution-for-",
    "loader-injected-context-resolution-for-",
)


class OptionalStepError(ValueError):
    """An optional-step declaration, or a catch construct, the loader refuses to mount."""


class OptionalStepCouldNotRun(RuntimeError):
    """A call inside a step its agent declared optional could not run.

    Raised by the patched ApiCallStep only for a call inside a wrapped step, and
    only after the failure was recorded with the host; the catch node of the
    wrapped step names this class. Its text names the short code only, never an
    answer's body.
    """

    def __init__(self, code: str, sentence: str) -> None:
        self.code = code
        self.sentence = sentence
        super().__init__(f"The step could not run ({code}).")


def _component_ref_or_id(value: Any) -> Optional[str]:
    """The id a reference names: a bare id or `{"$component_ref": id}`."""
    if isinstance(value, str):
        return value
    return _component_ref_of(value)


def _resolve_held(value: Any, scopes: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The component a held value is: the entry a reference names in the first
    scope (innermost first) that holds it, or a component written in place.
    None for a reference that no scope resolves."""
    ref = _component_ref_or_id(value)
    if ref is not None:
        for scope in scopes:
            if ref in scope:
                held = scope[ref]
                return held if isinstance(held, dict) else None
        return None
    if isinstance(value, dict) and "$component_ref" not in value:
        return value
    return None


def _cinatra_of(component: Any) -> Optional[Dict[str, Any]]:
    meta = component.get("metadata") if isinstance(component, dict) else None
    cinatra = meta.get("cinatra") if isinstance(meta, dict) else None
    return cinatra if isinstance(cinatra, dict) else None


def _held_flows(node: Dict[str, Any]) -> List[Any]:
    """The flows a node holds: a `subflow`, a ParallelFlowNode's `subflows`, a catch node's `flow`."""
    held: List[Any] = [node.get("subflow")]
    if isinstance(node.get("subflows"), list):
        held.extend(node["subflows"])
    if node.get("component_type") in _CATCH_NODE_KINDS:
        held.append(node.get("flow"))
    return held


def _subtree_of(
    node: Dict[str, Any], scopes: List[Dict[str, Any]]
) -> Tuple[List[Tuple[Dict[str, Any], List[Dict[str, Any]]]], bool]:
    """The node and every component it holds through `_NESTING_KEYS` (a
    reference resolved in the scopes), each with the scopes its own references
    resolve in; and whether a held reference resolves nowhere."""
    out: List[Tuple[Dict[str, Any], List[Dict[str, Any]]]] = []
    seen: set = set()
    unresolved = [False]

    def visit(value: Any, in_scopes: List[Dict[str, Any]]) -> None:
        if isinstance(value, list):
            for item in value:
                visit(item, in_scopes)
            return
        if isinstance(value, str) or (
            isinstance(value, dict) and isinstance(value.get("$component_ref"), str)
        ):
            target = _resolve_held(value, in_scopes)
            if target is None:
                unresolved[0] = True
            else:
                visit(target, in_scopes)
            return
        if not isinstance(value, dict) or id(value) in seen:
            return
        seen.add(id(value))
        own = value.get("$referenced_components")
        inner = [own] + in_scopes if isinstance(own, dict) else in_scopes
        out.append((value, inner))
        for key in _NESTING_KEYS:
            if key != "$referenced_components" and key in value:
                visit(value[key], inner)

    visit(node, scopes)
    return out, unresolved[0]


def _refuse_reserved_optional_constructs(doc: Any, label: str) -> None:
    """cinatra#6415 — refuse what only the loader's wrapping may write, before
    anything else reads the flow: a catch node of the runtime library
    (PluginCatchExceptionNode, CatchExceptionNode), or an id or a
    `$referenced_components` key with the reserved prefix (OPTIONAL_RESERVED,
    the compiler's OAS-RUNTIME-018). Reached only through `_NESTING_KEYS` (a
    step's payload is never read); the text names node ids only. Changes nothing.
    """

    def walk(node: Any, name: Optional[str]) -> None:
        if isinstance(node, list):
            for value in node:
                walk(value, None)
            return
        if not isinstance(node, dict):
            return
        cid = node.get("id")
        who = _quote_node_id(name if name is not None else cid)
        if node.get("component_type") in _CATCH_NODE_KINDS:
            raise OptionalStepError(
                f"{label}: OPTIONAL_RESERVED: node {who} is a catch node of the runtime "
                f"library; a flow does not write one (declare metadata.cinatra.optional on the step)"
            )
        for candidate in (name, cid):
            if isinstance(candidate, str) and candidate.startswith(OPTIONAL_STEP_ID_PREFIX):
                raise OptionalStepError(
                    f"{label}: OPTIONAL_RESERVED: node {_quote_node_id(candidate)} uses the "
                    f"reserved prefix {OPTIONAL_STEP_ID_PREFIX!r}"
                )
        for key in _NESTING_KEYS:
            child = node.get(key)
            if key == "$referenced_components":
                if isinstance(child, dict):
                    for entry_name, entry in child.items():
                        walk(entry, entry_name if isinstance(entry_name, str) else None)
            else:
                walk(child, None)

    walk(doc, None)


def _read_optional_shape(value: Any) -> Tuple[Optional[Dict[str, Any]], str]:
    """(the declaration, "") or (None, why it is not the exact shape); the compiler's readShape."""
    if not isinstance(value, dict):
        return None, "is not an object"
    if any(key not in ("tolerates", "defaults", "reason") for key in value):
        return None, "holds a key other than tolerates, defaults and reason"
    tolerates = value.get("tolerates")
    if not isinstance(tolerates, list) or not tolerates:
        return None, "has no list tolerates"
    kinds: List[str] = []
    for kind in tolerates:
        if not isinstance(kind, str) or kind not in _OPTIONAL_KINDS:
            return None, "lists in tolerates a value other than could_not_run and reported_failure"
        if kind in kinds:
            return None, "lists a kind in tolerates twice"
        kinds.append(kind)
    if "could_not_run" not in kinds:
        return None, "does not list could_not_run in tolerates"
    if not isinstance(value.get("defaults"), dict):
        return None, "has no object defaults"
    if "reason" in value:
        reason = value["reason"]
        if not isinstance(reason, str) or not reason.strip() or len(reason) > _OPTIONAL_REASON_MAX:
            return None, f"has a reason that is not a text of 1 to {_OPTIONAL_REASON_MAX} characters"
    return {"tolerates": [k for k in _OPTIONAL_KINDS if k in kinds], "defaults": dict(value["defaults"])}, ""


def _declared_optional_nodes(doc: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Every component (through `_NESTING_KEYS`, the root excluded) that carries `metadata.cinatra.optional`."""
    found: List[Dict[str, Any]] = []
    seen: set = set()

    def walk(node: Any) -> None:
        if isinstance(node, list):
            for value in node:
                walk(value)
            return
        if not isinstance(node, dict):
            return
        cinatra = _cinatra_of(node)
        if node is not doc and cinatra is not None and "optional" in cinatra and id(node) not in seen:
            seen.add(id(node))
            found.append(node)
        for key in _NESTING_KEYS:
            child = node.get(key)
            if key == "$referenced_components":
                if isinstance(child, dict):
                    for entry in child.values():
                        walk(entry)
            else:
                walk(child)

    walk(doc)
    return found


def _optional_placements(doc: Dict[str, Any]) -> Dict[int, List[Dict[str, Any]]]:
    """Where each component is listed as a node of a flow (by `id()` of the
    component): the flow, the name it is listed by, the entry, and the scopes there."""
    placed: Dict[int, List[Dict[str, Any]]] = {}
    seen_flows: set = set()

    def visit_flow(flow: Dict[str, Any], outer: List[Dict[str, Any]]) -> None:
        if id(flow) in seen_flows:
            return
        seen_flows.add(id(flow))
        own = flow.get("$referenced_components")
        scopes = [own] + outer if isinstance(own, dict) else outer
        for entry in flow.get("nodes") if isinstance(flow.get("nodes"), list) else []:
            node = _resolve_held(entry, scopes)
            if node is None:
                continue
            ref = _component_ref_or_id(entry)
            key = ref if ref is not None else (node.get("id") if isinstance(node.get("id"), str) else "")
            placed.setdefault(id(node), []).append(
                {"flow": flow, "key": key, "scopes": scopes, "entry": entry, "node": node}
            )
            for held in _held_flows(node):
                child = _resolve_held(held, scopes)
                if isinstance(child, dict) and child.get("component_type") == "Flow":
                    visit_flow(child, scopes)

    visit_flow(doc, [])
    return placed


def _used_api_nodes_outside(doc: Dict[str, Any], declared: set) -> Tuple[set, set]:
    """(`id()` of each ApiNode, the ids of those ApiNodes) that the flow USES
    outside every declared optional step: reached from the root through the
    nesting keys and references, never into a declared node, and never through
    a `$referenced_components` entry (a definition is no use)."""
    objects: set = set()
    names: set = set()
    seen: set = set()

    def visit(value: Any, scopes: List[Dict[str, Any]]) -> None:
        if isinstance(value, list):
            for item in value:
                visit(item, scopes)
            return
        if isinstance(value, str) or (
            isinstance(value, dict) and isinstance(value.get("$component_ref"), str)
        ):
            target = _resolve_held(value, scopes)
            if target is not None:
                visit(target, scopes)
            return
        if not isinstance(value, dict) or id(value) in seen or id(value) in declared:
            return
        seen.add(id(value))
        own = value.get("$referenced_components")
        inner = [own] + scopes if isinstance(own, dict) else scopes
        if value.get("component_type") == "ApiNode":
            objects.add(id(value))
            if isinstance(value.get("id"), str):
                names.add(value["id"])
        for key in _NESTING_KEYS:
            if key != "$referenced_components" and key in value:
                visit(value[key], inner)

    visit(doc, [])
    return objects, names


def _judge_optional_step(
    node: Dict[str, Any], at: Dict[str, Any], decl: Dict[str, Any]
) -> Optional[str]:
    """Why one placed declaration is refused (the compiler's judge, as far as the
    loader can read it), or None. The loader cannot read core's tool
    classifications. Compile checks passthrough tools and the run limits model tools."""
    who = f"node {_quote_node_id(at['key'])}"
    subtree, unresolved = _subtree_of(node, at["scopes"])

    def inside(comp: Dict[str, Any]) -> str:
        return who if comp is node else f"node {_quote_node_id(comp.get('id'))} inside {who}"

    for comp, _ in subtree:
        if (_cinatra_of(comp) or {}).get("publishes") is True:
            return f"OPTIONAL_PUBLISHES: {inside(comp)} declares publishes: true; a step that publishes or sends cannot be optional"
    if (_cinatra_of(node) or {}).get("riskClass") != "read_only":
        return f'OPTIONAL_NOT_READ_ONLY: {who} declares metadata.cinatra.optional but not metadata.cinatra.riskClass "read_only"'
    for comp, _ in subtree:
        kind = comp.get("component_type")
        cinatra = _cinatra_of(comp) or {}
        if kind in _INPUT_MESSAGE_KINDS:
            return f"OPTIONAL_WAITS: {inside(comp)} asks a person a question; an optional step never waits for a person"
        if kind == "FlowNode" and (
            cinatra.get("requiresApproval") is True
            or (isinstance(cinatra.get("gateSteps"), list) and cinatra["gateSteps"])
        ):
            return f"OPTIONAL_WAITS: {inside(comp)} asks a person for approval (requiresApproval or gateSteps)"
        if kind == "TriggerWaitNode":
            return f"OPTIONAL_WAITS: {inside(comp)} waits for a trigger"
        purpose = cinatra.get("purpose")
        if isinstance(purpose, str) and any(
            purpose.startswith(p) and len(purpose) > len(p) for p in _CONTEXT_MARKER_PREFIXES
        ):
            return f"OPTIONAL_WAITS: {inside(comp)} is a context step"
    if unresolved:
        return f"OPTIONAL_NOT_READ_ONLY: {who} holds a reference that resolves nowhere, so its work cannot be read"
    for comp, _ in subtree:
        kind = comp.get("component_type")
        cinatra = _cinatra_of(comp) or {}
        if "riskClass" in cinatra and cinatra["riskClass"] != "read_only":
            return f'OPTIONAL_NOT_READ_ONLY: {inside(comp)} declares a risk class other than "read_only"'
        if isinstance(kind, str) and (
            kind in _UNREADABLE_KINDS
            or kind.endswith("Agent")
            or (kind != "ApiNode" and ("tools" in comp or "toolboxes" in comp))
        ):
            return f"OPTIONAL_NOT_READ_ONLY: {inside(comp)} is an agent or a tool step whose work this flow does not show"
        if "component_type" in comp and kind not in _OPTIONAL_INNER_KINDS:
            return f"OPTIONAL_NOT_READ_ONLY: {inside(comp)} is a component of a kind an optional step cannot hold"
        if kind != "ApiNode":
            continue
        url = comp.get("url")
        if url == _LLM_BRIDGE_WRITTEN_URL:
            continue
        if url == HOST_PASSTHROUGH_URL:
            data = comp.get("data")
            if not (isinstance(data, dict) and isinstance(data.get("tool"), str)):
                return f"OPTIONAL_NOT_READ_ONLY: {inside(comp)} is a passthrough step whose tool cannot be read"
            continue
        method = comp.get("http_method")
        if not (isinstance(method, str) and method.upper() == "GET"):
            return f"OPTIONAL_NOT_READ_ONLY: {inside(comp)} is a call with a method other than GET"
    flow = at["flow"]
    control = flow.get("control_flow_connections") if isinstance(flow.get("control_flow_connections"), list) else []
    outgoing = [e for e in control if isinstance(e, dict) and _component_ref_or_id(e.get("from_node")) == at["key"]]
    if len(outgoing) != 1:
        return f"OPTIONAL_NEXT_STEP: {who} has {len(outgoing)} outgoing control edges; it needs exactly one"
    titles = {p.get("title") for p in _step_properties(node, at["scopes"], "outputs")}
    for title in decl["defaults"]:
        if title not in titles:
            return f"OPTIONAL_DEFAULTS: {who} declares a default for an output the step does not have"
    data = flow.get("data_flow_connections") if isinstance(flow.get("data_flow_connections"), list) else []
    for edge in data:
        if isinstance(edge, dict) and _component_ref_or_id(edge.get("source_node")) == at["key"]:
            if edge.get("source_output") not in decl["defaults"]:
                return f"OPTIONAL_DEFAULTS: {who} has an output that a data edge reads and that has no declared default"
    return None


def _step_properties(node: Dict[str, Any], scopes: List[Dict[str, Any]], which: str) -> List[Dict[str, Any]]:
    """A step's `inputs` or `outputs`: its own list, or for a FlowNode without one, its subflow's."""
    props = node.get(which)
    if not isinstance(props, list) and node.get("component_type") == "FlowNode":
        sub = _resolve_held(node.get("subflow"), scopes)
        props = sub.get(which) if isinstance(sub, dict) else None
    return [p for p in (props if isinstance(props, list) else []) if isinstance(p, dict) and isinstance(p.get("title"), str)]


def _wrap_optional_steps(doc: Any, label: str) -> List[Dict[str, Any]]:
    """cinatra#6415 — wrap each step its agent declared optional in a catch node.

    For each component that declares `metadata.cinatra.optional` and is listed
    as a node of exactly one flow (the root flow or a nested one: a child
    agent's declarations travel with its flow), in that flow:
      1. a PluginCatchExceptionNode `cinatra_optional_<node>` takes the node's
         place in the flow's `nodes`; its `flow` (written in place) runs
         start -> the node -> end, with the node's inputs and the outputs the
         flow reads, each output carrying its declared default;
      2. every control edge into the node and data edge to or from it now
         names the catch node (same branch, input and output names); the node's
         one outgoing control edge leaves the catch node's normal branch, and a
         second edge leaves OPTIONAL_TOLERATED_BRANCH for the same next step;
      3. the catch node names OPTIONAL_COULD_NOT_RUN_CLASS, and
         OPTIONAL_REPORTED_FAILURE_CLASS only when the declaration tolerates
         `reported_failure`; nothing else is caught.

    Refuses (OptionalStepError, before changing anything) what the compile
    refuses, as far as the loader can read it (`_judge_optional_step`), and
    what the wrapping cannot do with certainty (OPTIONAL_UNSUPPORTED): a node
    listed by no flow, in more than one place, written in place in `nodes`, or
    referenced anywhere but its flow's nodes and edges; an edge list that is not
    a list of inline edges between references; a call inside it that the flow
    also uses outside it. Error texts name node ids only.

    Mutates `doc` in place; returns one report entry per wrapped step (empty,
    and `doc` untouched, when nothing is declared).
    """
    if not isinstance(doc, dict):
        return []
    root_cinatra = _cinatra_of(doc)
    if root_cinatra is not None and "optional" in root_cinatra:
        raise OptionalStepError(
            f"{label}: OPTIONAL_MISPLACED: the flow root declares metadata.cinatra.optional; "
            f"declare it on the step that may fail"
        )
    declared = _declared_optional_nodes(doc)
    if not declared:
        return []
    placements = _optional_placements(doc)
    declared_ids = {id(node) for node in declared}
    used_objects, used_names = _used_api_nodes_outside(doc, declared_ids)

    plans: List[Dict[str, Any]] = []
    for node in declared:
        who = f"node {_quote_node_id(node.get('id'))}"
        decl, why = _read_optional_shape((_cinatra_of(node) or {}).get("optional"))
        if decl is None:
            raise OptionalStepError(f"{label}: OPTIONAL_MALFORMED: {who} declares metadata.cinatra.optional that {why}")
        places = placements.get(id(node), [])
        if not places:
            raise OptionalStepError(f"{label}: OPTIONAL_MISPLACED: {who} declares metadata.cinatra.optional but no flow lists it as a node")
        if node.get("component_type") not in _OPTIONAL_STEP_KINDS:
            raise OptionalStepError(
                f"{label}: OPTIONAL_MISPLACED: {who} declares metadata.cinatra.optional, but only an "
                f"ApiNode or a FlowNode can be an optional step"
            )
        if len(places) != 1:
            raise OptionalStepError(f"{label}: OPTIONAL_UNSUPPORTED: {who} is listed as a node in more than one place")
        at = places[0]
        refusal = _judge_optional_step(node, at, decl)
        if refusal is not None:
            raise OptionalStepError(f"{label}: {refusal}")
        who = f"node {_quote_node_id(at['key'])}"
        if _component_ref_of(at["entry"]) is None:
            raise OptionalStepError(f"{label}: OPTIONAL_UNSUPPORTED: {who} is written in place in its flow's nodes; list it by reference")
        flow = at["flow"]
        cf = flow.get("control_flow_connections")
        df = flow.get("data_flow_connections")
        if not isinstance(cf, list) or not isinstance(df, list):
            raise OptionalStepError(f"{label}: OPTIONAL_UNSUPPORTED: the flow of {who} has no list of control and data edges")
        for edge in cf:
            if not (isinstance(edge, dict) and _component_ref_of(edge.get("from_node")) and _component_ref_of(edge.get("to_node"))):
                raise OptionalStepError(f"{label}: OPTIONAL_UNSUPPORTED: a control edge of the flow of {who} is not an inline edge between node references")
        for edge in df:
            if not (
                isinstance(edge, dict)
                and _component_ref_of(edge.get("source_node"))
                and _component_ref_of(edge.get("destination_node"))
                and isinstance(edge.get("source_output"), str)
                and isinstance(edge.get("destination_input"), str)
            ):
                raise OptionalStepError(f"{label}: OPTIONAL_UNSUPPORTED: a data edge of the flow of {who} is not an inline edge between node references")
        allowed = {id(at["entry"])}
        for edge in cf:
            allowed.update((id(edge["from_node"]), id(edge["to_node"])))
        for edge in df:
            allowed.update((id(edge["source_node"]), id(edge["destination_node"])))
        if _referenced_elsewhere(doc, node, allowed):
            raise OptionalStepError(f"{label}: OPTIONAL_UNSUPPORTED: {who} is referenced outside its flow's nodes and edges")
        subtree, _ = _subtree_of(node, at["scopes"])
        for comp, _ in subtree:
            if comp.get("component_type") == "ApiNode" and (id(comp) in used_objects or comp.get("id") in used_names):
                raise OptionalStepError(
                    f"{label}: OPTIONAL_UNSUPPORTED: node {_quote_node_id(comp.get('id'))} inside {who} "
                    f"is also used outside it"
                )
        plans.append({"node": node, "at": at, "decl": decl})

    taken = _all_component_names(doc)
    report: List[Dict[str, Any]] = []
    for plan in plans:
        report.append(_wrap_one(plan, taken))
    return report


def _referenced_elsewhere(doc: Any, node: Dict[str, Any], allowed: set) -> bool:
    """Whether a reference anywhere under the nesting keys that resolves to
    `node` (in the scopes where it is written) is not one of `allowed` (by `id()`)."""
    found = [False]

    def walk(value: Any, scopes: List[Dict[str, Any]]) -> None:
        if found[0]:
            return
        if isinstance(value, list):
            for item in value:
                walk(item, scopes)
            return
        if isinstance(value, str):
            if _resolve_held(value, scopes) is node:
                found[0] = True
            return
        if not isinstance(value, dict):
            return
        if isinstance(value.get("$component_ref"), str):
            if id(value) not in allowed and _resolve_held(value, scopes) is node:
                found[0] = True
            return
        own = value.get("$referenced_components")
        inner = [own] + scopes if isinstance(own, dict) else scopes
        for nest in _NESTING_KEYS:
            child = value.get(nest)
            if nest == "$referenced_components":
                if isinstance(child, dict):
                    for entry in child.values():
                        walk(entry, inner)
            else:
                walk(child, inner)

    walk(doc, [])
    return found[0]


def _all_component_names(doc: Any) -> set:
    """Every component id and `$referenced_components` key, so a new id is new."""
    names: set = set()

    def walk(value: Any) -> None:
        if isinstance(value, list):
            for item in value:
                walk(item)
            return
        if not isinstance(value, dict):
            return
        if isinstance(value.get("id"), str):
            names.add(value["id"])
        refs = value.get("$referenced_components")
        if isinstance(refs, dict):
            names.update(k for k in refs if isinstance(k, str))
        for nest in _NESTING_KEYS:
            child = value.get(nest)
            if nest == "$referenced_components":
                if isinstance(child, dict):
                    for entry in child.values():
                        walk(entry)
            else:
                walk(child)

    walk(doc)
    return names


def _wrap_one(plan: Dict[str, Any], taken: set) -> Dict[str, Any]:
    """Change the document for one checked declaration (see `_wrap_optional_steps`)."""
    node, at, decl = plan["node"], plan["at"], plan["decl"]
    key, flow, scopes = at["key"], at["flow"], at["scopes"]
    wrap = OPTIONAL_STEP_ID_PREFIX + key
    n = 2
    while any(name in taken for name in (wrap, wrap + "__flow", wrap + "__start", wrap + "__end")):
        wrap = f"{OPTIONAL_STEP_ID_PREFIX}{key}__{n}"
        n += 1
    taken.update((wrap, wrap + "__flow", wrap + "__start", wrap + "__end"))
    start, end = wrap + "__start", wrap + "__end"
    cf, df = flow["control_flow_connections"], flow["data_flow_connections"]
    read = []
    for edge in df:
        if _component_ref_of(edge["source_node"]) == key and edge["source_output"] not in read:
            read.append(edge["source_output"])
    inputs = [copy.deepcopy(p) for p in _step_properties(node, scopes, "inputs")]
    outputs = []
    for prop in _step_properties(node, scopes, "outputs"):
        if prop["title"] in read:
            out = copy.deepcopy(prop)
            out["default"] = copy.deepcopy(decl["defaults"][prop["title"]])
            outputs.append(out)
    next_edge = next(e for e in cf if _component_ref_of(e["from_node"]) == key)
    inner = {
        "component_type": "Flow",
        "id": wrap + "__flow",
        "name": wrap + "__flow",
        "description": "Host-owned run of a step its agent declared optional (cinatra#6415).",
        "inputs": copy.deepcopy(inputs),
        "outputs": copy.deepcopy(outputs),
        "start_node": {"$component_ref": start},
        "nodes": [{"$component_ref": start}, {"$component_ref": key}, {"$component_ref": end}],
        "control_flow_connections": [
            {"component_type": "ControlFlowEdge", "name": f"{start}__to__{key}",
             "from_node": {"$component_ref": start}, "from_branch": None, "to_node": {"$component_ref": key}},
            {"component_type": "ControlFlowEdge", "name": f"{key}__to__{end}",
             "from_node": {"$component_ref": key}, "from_branch": next_edge.get("from_branch"),
             "to_node": {"$component_ref": end}},
        ],
        "data_flow_connections": [
            {"component_type": "DataFlowEdge", "name": f"{start}__{p['title']}",
             "source_node": {"$component_ref": start}, "source_output": p["title"],
             "destination_node": {"$component_ref": key}, "destination_input": p["title"]}
            for p in inputs
        ] + [
            {"component_type": "DataFlowEdge", "name": f"{end}__{p['title']}",
             "source_node": {"$component_ref": key}, "source_output": p["title"],
             "destination_node": {"$component_ref": end}, "destination_input": p["title"]}
            for p in outputs
        ],
        "$referenced_components": {
            start: {"component_type": "StartNode", "id": start, "name": start,
                    "inputs": copy.deepcopy(inputs), "outputs": copy.deepcopy(inputs)},
            end: {"component_type": "EndNode", "id": end, "name": end, "branch_name": "next",
                  "inputs": copy.deepcopy(outputs), "outputs": copy.deepcopy(outputs)},
        },
    }
    except_on = {OPTIONAL_COULD_NOT_RUN_CLASS: OPTIONAL_TOLERATED_BRANCH}
    if "reported_failure" in decl["tolerates"]:
        except_on[OPTIONAL_REPORTED_FAILURE_CLASS] = OPTIONAL_TOLERATED_BRANCH
    catch = {
        "component_type": "PluginCatchExceptionNode",
        "id": wrap,
        "name": wrap,
        "description": "Host-owned catch of a step its agent declared optional (cinatra#6415).",
        "inputs": copy.deepcopy(inputs),
        "outputs": copy.deepcopy(outputs) + [
            {"title": "exception_name", "default": ""},
            {"title": "exception_payload_name", "default": ""},
        ],
        "branches": ["next", OPTIONAL_TOLERATED_BRANCH],
        "input_mapping": {},
        "output_mapping": {},
        "flow": inner,
        "except_on": except_on,
        "catch_all_exceptions": False,
        "component_plugin_name": "NodesPlugin",
        "component_plugin_version": _CATCH_NODE_PLUGIN_VERSION,
    }
    refs = flow.get("$referenced_components")
    if not isinstance(refs, dict):
        refs = flow["$referenced_components"] = {}
    refs[wrap] = catch
    nodes = flow["nodes"]
    nodes[next(i for i, e in enumerate(nodes) if e is at["entry"])] = {"$component_ref": wrap}
    for edge in cf:
        if _component_ref_of(edge["to_node"]) == key:
            edge["to_node"] = {"$component_ref": wrap}
    next_edge["from_node"] = {"$component_ref": wrap}
    next_edge["from_branch"] = None
    cf.append(
        {
            "component_type": "ControlFlowEdge",
            "name": f"{wrap}__tolerated",
            "from_node": {"$component_ref": wrap},
            "from_branch": OPTIONAL_TOLERATED_BRANCH,
            "to_node": copy.deepcopy(next_edge["to_node"]),
        }
    )
    for edge in df:
        if _component_ref_of(edge["source_node"]) == key:
            edge["source_node"] = {"$component_ref": wrap}
        if _component_ref_of(edge["destination_node"]) == key:
            edge["destination_node"] = {"$component_ref": wrap}
    return {"node": key, "wrapper": wrap, "tolerates": list(decl["tolerates"]), "outputs": [p["title"] for p in outputs]}


#: The optional scopes of a declaration source, by its sha256 (a few mounts at most).
_OPTIONAL_SCOPES_CACHE: Dict[str, Mapping[str, bool]] = {}


def _optional_scopes_in(source: str) -> Mapping[str, bool]:
    """For a declaration source (the loader's own output): each ApiNode id inside
    a wrapped optional step, and whether a wrapper around it catches the
    reported failure too. Read from the catch nodes the loader wrote (an
    authored catch construct never mounts), exactly as the host reads them
    (findOptionalStepOfFailure)."""
    digest = hashlib.sha256(source.encode("utf-8")).hexdigest()
    cached = _OPTIONAL_SCOPES_CACHE.get(digest)
    if cached is not None:
        return cached
    scopes_by_id: Dict[str, bool] = {}
    try:
        doc = json.loads(source)
    except ValueError:
        doc = None

    def walk(value: Any, scopes: List[Dict[str, Any]]) -> None:
        if isinstance(value, list):
            for item in value:
                walk(item, scopes)
            return
        if not isinstance(value, dict):
            return
        own = value.get("$referenced_components")
        inner = [own] + scopes if isinstance(own, dict) else scopes
        wid = value.get("id")
        if (
            value.get("component_type") == "PluginCatchExceptionNode"
            and isinstance(wid, str)
            and wid.startswith(OPTIONAL_STEP_ID_PREFIX)
            and isinstance(value.get("except_on"), dict)
        ):
            reported = OPTIONAL_REPORTED_FAILURE_CLASS in value["except_on"]
            held, _ = _subtree_of(value["flow"], inner) if isinstance(value.get("flow"), dict) else ([], False)
            for comp, _ in held:
                if comp.get("component_type") == "ApiNode" and isinstance(comp.get("id"), str):
                    scopes_by_id[comp["id"]] = scopes_by_id.get(comp["id"], False) or reported
        for key in _NESTING_KEYS:
            child = value.get(key)
            if key == "$referenced_components":
                if isinstance(child, dict):
                    for entry in child.values():
                        walk(entry, inner)
            else:
                walk(child, inner)

    walk(doc, [])
    frozen = MappingProxyType(scopes_by_id)
    if len(_OPTIONAL_SCOPES_CACHE) >= 32:
        _OPTIONAL_SCOPES_CACHE.clear()
    _OPTIONAL_SCOPES_CACHE[digest] = frozen
    return frozen


def _quote_node_id(value: Any) -> str:
    """A node id for an error or log text: repr-escaped (one line), cut at 120."""
    if not isinstance(value, str):
        return "<an id that is not a string>"
    return repr(value[:120] + "..." if len(value) > 120 else value)


def _publishes_flag(component: Any) -> Tuple[bool, Any]:
    """(present, value) of `metadata.cinatra.publishes` on a component."""
    if not isinstance(component, dict):
        return False, None
    meta = component.get("metadata")
    if not isinstance(meta, dict):
        return False, None
    cinatra = meta.get("cinatra")
    if not isinstance(cinatra, dict) or "publishes" not in cinatra:
        return False, None
    return True, cinatra["publishes"]


def _component_ref_of(value: Any) -> Optional[str]:
    if isinstance(value, dict) and isinstance(value.get("$component_ref"), str):
        return value["$component_ref"]
    return None


def _insert_publish_gates(doc: Any, label: str) -> List[Dict[str, Any]]:
    """cinatra#4150 — insert a gate in front of each declared publishing step.

    For every top-level node of the root flow whose `metadata.cinatra.publishes`
    is the boolean True (Python identity, so a truthy string or 1 does not
    count):
      1. add an InputMessageNode `cinatra_publish_gate__<node>` with
         `metadata.cinatra.surfaceGateInputs: True` and one string output, and
         list it in the root `nodes` right before the node;
      2. redirect EVERY control edge whose destination is the node to the gate
         (its source and branch stay), and add one control edge from the gate
         to the node;
      3. for each data edge into the node, add a twin edge from the same source
         output into a same-named input of the gate, so the pause carries the
         values handed to the node; the node keeps its own data edges.

    Refuses (PublishGateError, before changing anything) when:
      - a component carries `publishes` that is not a bool (PUBLISHES_MALFORMED);
      - `publishes: True` sits on the flow root, on a component that is not a
        top-level node of the root flow, or on a node that cannot be the
        publishing action (PUBLISHES_MISPLACED);
      - a pack id or reference takes the reserved prefix (RESERVED_NODE_ID);
      - a declared node has no incoming control edge (PUBLISH_GATE_NO_ENTRY);
      - an edge list of the root flow is not a list or holds an edge that is
        not an inline edge between references, the declared node is referenced
        from anywhere but the root flow's nodes and edges, no data edge feeds it
        (the stop would surface nothing, and a flow with no data edge list may
        be wired by name), or an input fed into it is not a plain identifier
        the gate can surface (PUBLISH_GATE_UNSUPPORTED).
    Error texts name node ids only, never a value.

    Mutates `doc` in place; returns one report entry per gate (empty, and `doc`
    untouched, when nothing is declared). Not idempotent, by design: a second
    run on the same document refuses with RESERVED_NODE_ID, because a node with
    the reserved prefix cannot be told from a pack's own; each mount runs the
    pass once on a fresh parse.
    """
    if not isinstance(doc, dict):
        return []
    root_refs = doc.get("$referenced_components")
    if not isinstance(root_refs, dict):
        root_refs = {}
    nodes_list = doc.get("nodes") if isinstance(doc.get("nodes"), list) else []
    top_level = {r for r in (_component_ref_of(n) for n in nodes_list) if r is not None}

    declared: List[str] = []
    seen_declared: set = set()
    allowed_ref_paths: set = set()

    def _check(obj: Any, path: Tuple[Any, ...], owner_key: Optional[str]) -> None:
        if isinstance(obj, dict):
            ref = _component_ref_of(obj)
            if ref is not None and ref.startswith(PUBLISH_GATE_ID_PREFIX):
                raise PublishGateError(
                    f"{label}: RESERVED_NODE_ID: reference {_quote_node_id(ref)} uses the reserved "
                    f"prefix {PUBLISH_GATE_ID_PREFIX!r}"
                )
            if "component_type" in obj or path == () or owner_key is not None:
                cid = obj.get("id")
                for candidate in (owner_key, cid):
                    if isinstance(candidate, str) and candidate.startswith(PUBLISH_GATE_ID_PREFIX):
                        raise PublishGateError(
                            f"{label}: RESERVED_NODE_ID: node {_quote_node_id(candidate)} uses the "
                            f"reserved prefix {PUBLISH_GATE_ID_PREFIX!r}"
                        )
                present, value = _publishes_flag(obj)
                who = (
                    "the flow root" if path == ()
                    else f"node {_quote_node_id(owner_key if owner_key is not None else cid)}"
                )
                if present and not isinstance(value, bool):
                    raise PublishGateError(
                        f"{label}: PUBLISHES_MALFORMED: {who} declares metadata.cinatra.publishes "
                        f"with a value that is not the JSON boolean true or false"
                    )
                if present and value is True:
                    is_top = (
                        len(path) == 2
                        and path[0] == "$referenced_components"
                        and owner_key in top_level
                    )
                    if not is_top:
                        raise PublishGateError(
                            f"{label}: PUBLISHES_MISPLACED: {who} declares metadata.cinatra.publishes "
                            f"but is not a top-level node of the flow; a stop could not be inserted "
                            f"in front of it"
                        )
                    kind = obj.get("component_type")
                    if not (isinstance(kind, str) and kind in _PUBLISH_ACTION_KINDS):
                        raise PublishGateError(
                            f"{label}: PUBLISHES_MISPLACED: {who} declares metadata.cinatra.publishes, "
                            f"but only a node of kind ApiNode, AgentNode, FlowNode or "
                            f"ParallelFlowNode can be the publishing action"
                        )
                    if owner_key not in seen_declared:
                        seen_declared.add(owner_key)
                        declared.append(owner_key)  # type: ignore[arg-type]
            for k, v in obj.items():
                child_owner = k if path and path[-1] == "$referenced_components" else None
                if k == "$referenced_components" and isinstance(v, dict):
                    for rk in v:
                        if isinstance(rk, str) and rk.startswith(PUBLISH_GATE_ID_PREFIX):
                            raise PublishGateError(
                                f"{label}: RESERVED_NODE_ID: node {_quote_node_id(rk)} uses the "
                                f"reserved prefix {PUBLISH_GATE_ID_PREFIX!r}"
                            )
                _check(v, path + (k,), child_owner)
        elif isinstance(obj, list):
            for i, item in enumerate(obj):
                _check(item, path + (i,), None)

    _check(doc, (), None)
    if not declared:
        return []
    # Node order, as the compiler lists publishingSteps.
    order = [_component_ref_of(n) for n in nodes_list]
    declared.sort(key=order.index)

    # Every root edge must be an inline edge between references, or the pass
    # could not see (and so could not redirect) an entry into a declared node.
    for key in ("control_flow_connections", "data_flow_connections"):
        if doc.get(key) is not None and not isinstance(doc.get(key), list):
            raise PublishGateError(
                f"{label}: PUBLISH_GATE_UNSUPPORTED: the flow's {key} is not a list; a "
                f"publishing step's edges cannot be read"
            )
    cf_list = doc["control_flow_connections"] if doc.get("control_flow_connections") is not None else []
    df_list = doc["data_flow_connections"] if doc.get("data_flow_connections") is not None else []
    for i, edge in enumerate(cf_list):
        if not (
            isinstance(edge, dict)
            and _component_ref_of(edge.get("from_node")) is not None
            and _component_ref_of(edge.get("to_node")) is not None
        ):
            raise PublishGateError(
                f"{label}: PUBLISH_GATE_UNSUPPORTED: control edge #{i} of the flow is not an inline "
                f"edge between node references; a publishing step's entries cannot be read"
            )
        allowed_ref_paths.add(("control_flow_connections", i, "from_node"))
        allowed_ref_paths.add(("control_flow_connections", i, "to_node"))
    for i, edge in enumerate(df_list):
        if not (
            isinstance(edge, dict)
            and _component_ref_of(edge.get("source_node")) is not None
            and _component_ref_of(edge.get("destination_node")) is not None
            and isinstance(edge.get("source_output"), str)
            and isinstance(edge.get("destination_input"), str)
        ):
            raise PublishGateError(
                f"{label}: PUBLISH_GATE_UNSUPPORTED: data edge #{i} of the flow is not an inline "
                f"edge between node references; a publishing step's inputs cannot be read"
            )
        allowed_ref_paths.add(("data_flow_connections", i, "source_node"))
        allowed_ref_paths.add(("data_flow_connections", i, "destination_node"))
    for i in range(len(nodes_list)):
        allowed_ref_paths.add(("nodes", i))

    # A declared node used anywhere else (a subflow listing it, a nested
    # definition under the same key) would run, or could run, without the gate.
    declared_set = set(declared)

    def _refs_outside(obj: Any, path: Tuple[Any, ...]) -> None:
        if isinstance(obj, dict):
            ref = _component_ref_of(obj)
            if ref in declared_set and path not in allowed_ref_paths:
                raise PublishGateError(
                    f"{label}: PUBLISH_GATE_UNSUPPORTED: node {_quote_node_id(ref)} declares "
                    f"metadata.cinatra.publishes and is referenced outside the root flow's nodes "
                    f"and edges; that use would bypass the stop"
                )
            for k, v in obj.items():
                if (
                    k == "$referenced_components"
                    and path != ()
                    and isinstance(v, dict)
                    and declared_set.intersection(v)
                ):
                    raise PublishGateError(
                        f"{label}: PUBLISH_GATE_UNSUPPORTED: a nested definition reuses the id of "
                        f"node {_quote_node_id(sorted(declared_set.intersection(v))[0])}, which "
                        f"declares metadata.cinatra.publishes"
                    )
                _refs_outside(v, path + (k,))
        elif isinstance(obj, list):
            for i, item in enumerate(obj):
                _refs_outside(item, path + (i,))

    _refs_outside(doc, ())

    plans: List[Dict[str, Any]] = []
    for node_key in declared:
        entries = [e for e in cf_list if _component_ref_of(e["to_node"]) == node_key]
        if not entries:
            raise PublishGateError(
                f"{label}: PUBLISH_GATE_NO_ENTRY: node {_quote_node_id(node_key)} declares "
                f"metadata.cinatra.publishes but has no incoming control edge; the stop could not "
                f"stand in front of it"
            )
        feeds = [e for e in df_list if _component_ref_of(e["destination_node"]) == node_key]
        if not feeds:
            raise PublishGateError(
                f"{label}: PUBLISH_GATE_UNSUPPORTED: node {_quote_node_id(node_key)} declares "
                f"metadata.cinatra.publishes but no data edge feeds it, so the stop would "
                f"surface nothing"
            )
        titles: List[str] = []
        for e in feeds:
            title = e["destination_input"]
            if not _GATE_INPUT_TITLE_RE.fullmatch(title):
                raise PublishGateError(
                    f"{label}: PUBLISH_GATE_UNSUPPORTED: an input fed into node "
                    f"{_quote_node_id(node_key)} is not a plain identifier, so the stop could not "
                    f"surface it"
                )
            if title not in titles:
                titles.append(title)
        plans.append({"node": node_key, "entries": entries, "feeds": feeds, "titles": titles})

    # Every check passed: now change the document.
    report: List[Dict[str, Any]] = []
    for plan in plans:
        node_key = plan["node"]
        gate_id = PUBLISH_GATE_ID_PREFIX + node_key
        node = root_refs[node_key]
        declared_inputs = {
            i.get("title"): i
            for i in (node.get("inputs") if isinstance(node.get("inputs"), list) else [])
            if isinstance(i, dict) and isinstance(i.get("title"), str)
        }
        gate: Dict[str, Any] = {
            "component_type": "InputMessageNode",
            "id": gate_id,
            "name": gate_id,
            "description": "Host-owned stop in front of a declared publishing step (cinatra#4150).",
            "metadata": {"cinatra": {"surfaceGateInputs": True}},
            "outputs": [{"title": _PUBLISH_GATE_OUTPUT, "type": "string"}],
            "inputs": [
                copy.deepcopy(declared_inputs[t]) if t in declared_inputs else {"title": t, "type": "string"}
                for t in plan["titles"]
            ],
        }
        root_refs[gate_id] = gate
        position = next(i for i, n in enumerate(nodes_list) if _component_ref_of(n) == node_key)
        nodes_list.insert(position, {"$component_ref": gate_id})
        for edge in plan["entries"]:
            edge["to_node"] = {"$component_ref": gate_id}
        cf_list.append(
            {
                "component_type": "ControlFlowEdge",
                "name": f"{gate_id}__to__{node_key}",
                "from_node": {"$component_ref": gate_id},
                "to_node": {"$component_ref": node_key},
            }
        )
        twins_seen: set = set()
        for e in plan["feeds"]:
            src, out, title = _component_ref_of(e["source_node"]), e["source_output"], e["destination_input"]
            if (src, out, title) in twins_seen:
                continue
            twins_seen.add((src, out, title))
            df_list.append(
                {
                    "component_type": "DataFlowEdge",
                    "name": f"{gate_id}__{title}__from__{src}__{out}",
                    "source_node": {"$component_ref": src},
                    "source_output": out,
                    "destination_node": {"$component_ref": gate_id},
                    "destination_input": title,
                }
            )
        report.append(
            {
                "node": node_key,
                "gate": gate_id,
                "controlEdges": len(plan["entries"]),
                "inputs": list(plan["titles"]),
            }
        )
    return report


def _mount_one_sync(
    loader: Any,
    vendor: str,
    slug: str,
    oas_path: Path,
    fingerprint: str,
    base_url: str,
    kept_storage: Any = None,
) -> MountedAgent:
    """Build A2AServer + sub_app + Mount synchronously. No lifespan entered.

    `kept_storage` is the store of an earlier mount of the SAME flow
    (cinatra#5989, `MountedAgentRegistry._kept_storage_for`): the new server
    then knows the runs that wait in it. None: a new, empty store.

    Raises on any error — the caller decides whether to log + skip or
    propagate (used by both startup and reload paths).

    Re-read the OAS bytes here and refuse to mount if the hash doesn't match
    the fingerprint the caller already validated against the published marker.
    This pins the contract: marker validated against THESE exact bytes → only
    THESE exact bytes are mounted. Without this check, a host-side writer can
    flip the file between marker validation (discover) and mount (here) on a
    `:ro` container mount.
    """
    raw_bytes = oas_path.read_bytes()
    actual_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    if actual_sha256 != fingerprint:
        raise ValueError(
            f"OAS bytes changed between discovery and mount for "
            f"{vendor}/{slug}: expected sha256={fingerprint[:12]}… got "
            f"{actual_sha256[:12]}… (refusing to mount)"
        )
    raw_text = raw_bytes.decode("utf-8")
    # cinatra#3089: the mounted file's own text (sha256 = fingerprint), sent to
    # the host with the binding: it compiles the run's pause steps from it.
    mounted_text = raw_text
    # cinatra#5630: the package manifest beside it (`<slug>/package.json`), read
    # once at mount and sent with the mounted text: the host checks the source's
    # artifact bindings against its `produces`. Absent or unreadable: not sent.
    mounted_manifest: Optional[str] = None
    try:
        mounted_manifest = (oas_path.parent.parent / "package.json").read_text(
            encoding="utf-8"
        ) or None
    except (OSError, UnicodeDecodeError):
        mounted_manifest = None

    # cinatra#1194 — loader-owned context-subflow injection. Runs on the
    # parsed PRE-substitution document (the template carries {{CINATRA_BASE_URL}}
    # placeholders of its own). When NO slot needs injection the original
    # raw text reaches _substitute_placeholders byte-identically (legacy
    # agents keep their exact historical mount path). A malformed declaration
    # or impossible injection raises ContextInjectionError → this agent's
    # mount fails loudly (recorded in /.health failed_agents) instead of the
    # historical undiagnosable runtime 403.
    label = f"{vendor}/{slug}"
    composed_oas: Optional[Dict[str, Any]] = None
    composed_sha256: Optional[str] = None
    injection_report: List[Dict[str, Any]] = []
    records: Dict[str, Dict[str, Any]] = {}
    parsed_doc = json.loads(raw_text)
    # cinatra#6415 — refuse any catch construct the flow wrote itself, before
    # any pass reads the document (the loader's wrapping below writes them).
    _refuse_reserved_optional_constructs(parsed_doc, label)
    _waiting_calls.refuse_reserved_ids(parsed_doc, label)
    # cinatra#6469 — refuse an AI step no waiting step can follow in the package as its author wrote it: a pass below
    # may rewrite the place that says so. On a copy, because the steps are added after those passes.
    _waiting_calls.insert_waiting_steps(copy.deepcopy(parsed_doc), label, _signed_ai_steps(parsed_doc))
    if isinstance(parsed_doc, dict):
        composed_doc, injection_report = inject_context_subflows(parsed_doc, label, records=records)
        if injection_report:
            raw_text = json.dumps(composed_doc)
            composed_oas = composed_doc
            composed_sha256 = hashlib.sha256(
                raw_text.encode("utf-8")
            ).hexdigest()
            print(
                f"[agent_loader] context-subflow injection {label}: "
                f"slots={[r['slot'] for r in injection_report]} "
                f"templateVersion={CONTEXT_SUBFLOW_TEMPLATE_VERSION} "
                f"composed_sha256={composed_sha256[:12]}…"
            )

    # cinatra#4150 — put a host-owned gate in front of every node declared
    # `metadata.cinatra.publishes: true`, BEFORE the gate reconcile below, so
    # the inserted gate is reconciled (and surfaces its values) like any pack
    # gate. A declaration the pass refuses raises PublishGateError and this
    # version does not mount. composed_oas stays None without a context
    # injection, as for the reconcile and the output_schema pass below. See
    # _insert_publish_gates for the full contract.
    publish_working_doc: Optional[Dict[str, Any]] = (
        composed_oas if composed_oas is not None else parsed_doc
    )
    if isinstance(publish_working_doc, dict):
        publish_report = _insert_publish_gates(publish_working_doc, label)
        if publish_report:
            raw_text = json.dumps(publish_working_doc)
            if composed_oas is not None:
                composed_sha256 = hashlib.sha256(
                    raw_text.encode("utf-8")
                ).hexdigest()
            print(
                f"[agent_loader] publish gates {label}: "
                + ", ".join(
                    f"{_quote_node_id(r['gate'])}(control edges {r['controlEdges']}, "
                    f"inputs {len(r['inputs'])})"
                    for r in publish_report
                )
            )

    # cinatra#6415 — wrap each step its agent declared optional in a catch node
    # that names only the failures the declaration tolerates, AFTER the publish
    # gates (a gate in front of the step's next step stays on its only way on).
    # A declaration the pass refuses raises OptionalStepError and this version
    # does not mount. See _wrap_optional_steps for the full contract.
    optional_working_doc: Optional[Dict[str, Any]] = (
        composed_oas if composed_oas is not None else parsed_doc
    )
    if isinstance(optional_working_doc, dict):
        optional_report = _wrap_optional_steps(optional_working_doc, label)
        if optional_report:
            raw_text = json.dumps(optional_working_doc)
            if composed_oas is not None:
                composed_sha256 = hashlib.sha256(
                    raw_text.encode("utf-8")
                ).hexdigest()
            print(
                f"[agent_loader] optional steps {label}: "
                + ", ".join(
                    f"{_quote_node_id(r['wrapper'])}(tolerates {'/'.join(r['tolerates'])}, "
                    f"defaults {len(r['outputs'])})"
                    for r in optional_report
                )
            )

    # cinatra#6469 — put a waiting step after each AI step, AFTER the optional
    # steps are wrapped: an optional step's waiting step then stands inside its
    # wrapper, where the wrapped step's own answer is. The flow is read a second
    # time because the passes above moved steps and edges.
    waiting_working_doc: Optional[Dict[str, Any]] = (
        composed_oas if composed_oas is not None else parsed_doc
    )
    waiting_report = _waiting_calls.insert_waiting_steps(
        waiting_working_doc, label, _signed_ai_steps(waiting_working_doc)
    )
    if waiting_report:
        raw_text = json.dumps(waiting_working_doc)
        if composed_oas is not None:
            composed_sha256 = hashlib.sha256(raw_text.encode("utf-8")).hexdigest()
        print(
            f"[agent_loader] waiting steps {label}: after "
            + ", ".join(_quote_node_id(step_id) for step_id in waiting_report)
        )

    # cinatra#1830 — reconcile HITL InputMessageNode gates that declare explicit
    # DFE-fed inputs into the pin-accepted PluginInputMessageNode form BEFORE
    # AgentSpecLoader validates the graph. Runs on the current working document
    # (post context-subflow injection when that fired). See
    # _reconcile_input_message_gates for the full contract.
    gate_working_doc: Optional[Dict[str, Any]] = (
        composed_oas if composed_oas is not None else parsed_doc
    )
    if isinstance(gate_working_doc, dict):
        gate_report = _reconcile_input_message_gates(gate_working_doc, label)
        if gate_report:
            raw_text = json.dumps(gate_working_doc)
            if composed_oas is not None:
                composed_oas = gate_working_doc
                composed_sha256 = hashlib.sha256(
                    raw_text.encode("utf-8")
                ).hexdigest()
            print(
                f"[agent_loader] HITL gate reconcile {label}: "
                f"gates=[{', '.join(_quote_node_id(r['node']) for r in gate_report)}] "
                f"(InputMessageNode → PluginInputMessageNode, "
                f"inputs folded into message_template)"
            )

    # cinatra#2949 — derive `output_schema` for every bridge ApiNode that
    # declares outputs, so the model is asked for the SHAPE the node declared
    # instead of free text. Runs LAST on the current working document, so it
    # also covers ApiNodes the context-subflow injection composed in. See
    # _derive_bridge_output_schemas for the full contract.
    schema_working_doc: Optional[Dict[str, Any]] = (
        composed_oas if composed_oas is not None else parsed_doc
    )
    if isinstance(schema_working_doc, dict):
        schema_report = _derive_bridge_output_schemas(schema_working_doc, label)
        if schema_report:
            raw_text = json.dumps(schema_working_doc)
            if composed_oas is not None:
                composed_oas = schema_working_doc
                composed_sha256 = hashlib.sha256(
                    raw_text.encode("utf-8")
                ).hexdigest()
            print(
                f"[agent_loader] bridge output_schema derived {label}: "
                + ", ".join(
                    f"{_quote_node_id(r['node'])}({'/'.join(r['outputs'])})" for r in schema_report
                )
            )

    agent, substituted = _load_flow_text(loader, raw_text)
    source_binding = MappingProxyType({
        "sourceSha256": fingerprint,
        "executedSourceSha256": hashlib.sha256(substituted.encode("utf-8")).hexdigest(),
        "declarationSourceSha256": hashlib.sha256(raw_text.encode("utf-8")).hexdigest(),
        "declarationSource": raw_text,
        # cinatra#3089: the mounted file's text goes once: when it is the
        # declaration source byte for byte, only that is said.
        **(
            {"mountedSourceIsDeclarationSource": True}
            if mounted_text == raw_text
            else {"mountedSource": mounted_text}
        ),
        **({"mountedManifest": mounted_manifest} if mounted_manifest else {}),
    })
    # Frozen host-only selection snapshot; a failed attachment
    # refuses the mount rather than minting step-only authority.
    setattr(agent, "_cinatra_executed_source", source_binding)
    if getattr(agent, "_cinatra_executed_source", None) is not source_binding:
        raise ValueError("executed_source_sidecar_unavailable")

    if records:
        _refuse_unsigned_records(records, agent._cinatra_written_api_node_urls, label)
        setattr(agent, "_cinatra_context_records", MappingProxyType(records))

    if injection_report:
        # Per-run template-version logging needs the injection info at
        # run_task time, where only the deserialized assistant is in scope.
        # Attach it as a plain attribute; verify it stuck (some model classes
        # reject attribute assignment) and be LOUD when unavailable so the
        # observability gap is never silent.
        info = {
            "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
            "slots": [r["slot"] for r in injection_report],
        }
        try:
            setattr(agent, "_cinatra_context_injection", info)
        except Exception:
            pass
        if getattr(agent, "_cinatra_context_injection", None) is not info:
            print(
                f"[agent_loader] WARNING: {label}: could not attach the "
                "context-injection sidecar to the deserialized agent — "
                "per-run templateVersion logging unavailable for this agent "
                "(mount-time log above remains authoritative)"
            )

    # cinatra#4264: the flow version a step snapshot is signed for (the
    # composed document's sha256 when the loader composed one, else the source
    # fingerprint), read by the patched run_task.
    try:
        setattr(agent, "_cinatra_flow_sha256", composed_sha256 or fingerprint)
    except Exception:
        print(f"[agent_loader] WARNING: {label}: flow sha not attached; step snapshots unavailable")

    # cinatra#4264 B1b: a Regenerate segment is derived from the document this
    # mount executes (pre-substitution, after every pass above) and loaded by
    # the same loader. Without them a segment run is refused, never guessed.
    try:
        setattr(
            agent,
            "_cinatra_working_doc",
            composed_oas if composed_oas is not None else parsed_doc,
        )
        setattr(agent, "_cinatra_spec_loader", loader)
    except Exception:
        print(f"[agent_loader] WARNING: {label}: segment source not attached; Regenerate segments unavailable")

    server = A2AServer()
    if kept_storage is not None:
        # Before serve_agent and get_app, which hand it to the worker and the app.
        server._storage = kept_storage
    mount_url = f"{base_url}/agents/{vendor}/{slug}/"
    server.serve_agent(agent, url=mount_url)

    sub_app = _discover_a2a_asgi_app(server, f"{vendor}/{slug}")
    mount = Mount(f"/agents/{vendor}/{slug}", app=sub_app)
    return MountedAgent(
        vendor=vendor,
        slug=slug,
        oas_path=oas_path,
        fingerprint=fingerprint,
        server=server,
        sub_app=sub_app,
        mount=mount,
        composed_oas=composed_oas,
        composed_sha256=composed_sha256,
        context_injection=injection_report or None,
        selected_source_binding=source_binding,
    )


class _AgentLifespan:
    """One agent's child A2AApp lifespan, held open by a task of its own.

    The lifespan is entered and exited inside `_hold`, so every anyio cancel
    scope it opens (the task manager's, the worker's task group) is opened and
    closed in that one task, and no other agent's scope is ever nested in it.
    """

    def __init__(self, agent: "MountedAgent") -> None:
        self._agent = agent
        self._opened: asyncio.Future = asyncio.get_running_loop().create_future()
        self._release = asyncio.Event()
        self._task: Optional[asyncio.Task] = None

    async def open(self) -> None:
        """Enter the lifespan; raises what entering it raised.

        The task starts from an empty context, so no value of the request that
        mounted the agent (a reload) reaches the worker that runs its tasks."""
        self._task = asyncio.create_task(self._hold(), context=contextvars.Context())
        await self._opened

    async def close(self) -> None:
        """Exit the lifespan; raises what exiting it raised."""
        self._release.set()
        if self._task is not None:
            await self._task

    async def _hold(self) -> None:
        try:
            async with self._agent.sub_app.router.lifespan_context(
                self._agent.sub_app
            ):
                self._opened.set_result(None)
                await self._release.wait()
        except BaseException as exc:
            if self._opened.done():
                raise
            if isinstance(exc, asyncio.CancelledError):
                self._opened.cancel()
                raise
            self._opened.set_exception(exc)


class _LifecycleLane:
    """Owner of all child A2AApp lifespans.

    Why each agent has its own task:
        wayflowcore's A2AApp lifespan opens anyio cancel scopes (the task
        manager and the worker's task group). anyio binds a cancel scope to
        the task that enters it, and a task's scopes must be exited in the
        reverse order of their entry: exiting one from another task raises
        `RuntimeError: Attempted to exit cancel scope in a different task`,
        and exiting one while a scope entered after it in the same task is
        still open raises `Attempted to exit a cancel scope that isn't the
        current tasks's current cancel scope` and cancels the scopes entered
        after it. Agents are closed in any order (an agent is upgraded or
        removed while agents mounted after it stay), so the lifespans of all
        agents held in ONE task closed every agent mounted after the closed
        one: their task managers stopped and each of them answered
        `TaskManager was not properly initialized.` (500). Each lifespan is
        therefore entered and exited in a task of its own (`_AgentLifespan`).

    Public surface:
        - await lane.start()           — accept enters
        - await lane.enter(agent)      — open the lifespan; agent.stack set on success
        - await lane.exit(agent)       — close the lifespan; agent.stack set to None
        - await lane.shutdown()        — close any remaining lifespans (parent shutdown)

    Errors from enter/exit propagate to the caller.
    """

    def __init__(self) -> None:
        self._started = False
        # Lifespans are tracked by IDENTITY of the MountedAgent object, not by
        # label. Two MountedAgents for the same label (the "changed" reload
        # path) get independent records, so closing the prior agent's
        # lifespan never reaches into the new agent's.
        self._stacks: Dict[int, _AgentLifespan] = {}

    async def start(self) -> None:
        self._started = True

    async def shutdown(self) -> None:
        if not self._started:
            return
        self._started = False
        # Close every remaining lifespan in reverse insertion order.
        for stack_key in list(self._stacks.keys())[::-1]:
            stack = self._stacks.pop(stack_key, None)
            if stack is None:
                continue
            try:
                await stack.close()
            except Exception as exc:  # noqa: BLE001
                print(
                    f"[agent_loader] lane shutdown: close failed "
                    f"for {stack_key}: {type(exc).__name__}: {exc}"
                )

    async def enter(self, agent: "MountedAgent") -> None:
        if not self._started:
            raise RuntimeError("_LifecycleLane not started")
        stack = _AgentLifespan(agent)
        await stack.open()
        self._stacks[id(agent)] = stack
        agent.stack = stack

    async def exit(self, agent: "MountedAgent") -> None:
        stack = self._stacks.pop(id(agent), None)
        agent.stack = None
        if stack is not None:
            await stack.close()


async def _enter_lifespan(lane: _LifecycleLane, agent: "MountedAgent") -> None:
    """Open the child A2A lifespan via the lifecycle lane.

    On failure: re-raise. The lane owns the partial-stack cleanup.
    """
    await lane.enter(agent)


async def _deferred_close_via_lane(
    lane: _LifecycleLane,
    agents: List["MountedAgent"],
    delay_seconds: float,
) -> None:
    """Sleep then ask the lane to exit each agent's lifespan.

    Used after a reload route swap so in-flight requests against the
    now-replaced sub-app can complete cleanly. Each lifespan is
    closed in the task that opened it (`_AgentLifespan`), avoiding the
    cross-task and out-of-order cancel-scope errors.
    """
    try:
        await asyncio.sleep(delay_seconds)
    except asyncio.CancelledError:
        pass
    for agent in agents:
        try:
            await lane.exit(agent)
        except Exception as exc:  # noqa: BLE001
            print(
                f"[agent_loader] deferred lane.exit failed for {agent.label}: "
                f"{type(exc).__name__}: {exc}"
            )


class MountedAgentRegistry:
    """Owns all mounted agents + the per-agent AsyncExitStacks."""

    DEFERRED_CLOSE_SECONDS: float = 5.0

    #: cinatra#5989: how long the store of a removed agent is kept in memory for
    #: the same flow to come back (an agent that is installed again is absent
    #: from disk for a moment, and a reload can run in that moment).
    REMOVED_STORAGE_KEPT_SECONDS: float = 900.0

    def __init__(
        self,
        parent_app: Starlette,
        agents_dir: Path,
        base_url: str,
        loader: Any,
        marker_state_root: Any = _AUTO_STATE_ROOT,
    ) -> None:
        self._parent_app = parent_app
        self._agents_dir = agents_dir
        self._marker_state_root = marker_state_root
        self._base_url = base_url
        self._loader = loader
        # Agents that came in via build_parent_app (sync mount) but whose
        # lifespan hasn't been entered yet. registry.start() drains this.
        self._pending: Dict[str, MountedAgent] = {}
        # Live agents (lifespan entered). Mutated under self._lock.
        self._active: Dict[str, MountedAgent] = {}
        # Startup-time mount failures (carried into /.health).
        self._startup_failed: List[str] = []
        # cinatra#5989: label -> (fingerprint, store) of removed agents.
        self._kept_storage: Dict[str, Tuple[str, Any]] = {}
        self._lock = asyncio.Lock()
        self._last_reload_at: Optional[str] = None
        self._base_routes: List[Any] = []
        # Single owner for all child lifespans.
        self._lane = _LifecycleLane()

    # ------------------------------------------------------------------
    # Build-time / sync API
    # ------------------------------------------------------------------

    def add_pending(self, agent: MountedAgent) -> None:
        """Register an initial-mount agent (lifespan deferred to start())."""
        self._pending[agent.label] = agent

    def record_startup_failure(self, label: str) -> None:
        self._startup_failed.append(label)

    def set_base_routes(self, base_routes: List[Any]) -> None:
        self._base_routes = list(base_routes)

    def current_routes(self) -> List[Any]:
        """Initial routes list at build time (lifespan not yet entered)."""
        return self._base_routes + [a.mount for a in self._pending.values()]

    # ------------------------------------------------------------------
    # Async lifecycle
    # ------------------------------------------------------------------

    async def start(self) -> None:
        """Enter lifespans for all initial mounts. Called from parent_lifespan startup."""
        await self._lane.start()
        async with self._lock:
            for label, agent in list(self._pending.items()):
                try:
                    await _enter_lifespan(self._lane, agent)
                    self._active[label] = agent
                except Exception as exc:  # noqa: BLE001
                    print(
                        f"[agent_loader] FAILED to enter lifespan for {label}: "
                        f"{type(exc).__name__}: {exc}"
                    )
                    self._startup_failed.append(label)
            self._pending.clear()

    async def stop(self) -> None:
        """Shut down the lifecycle lane (closes all active lifespans). Called from parent_lifespan shutdown."""
        async with self._lock:
            self._active.clear()
            self._kept_storage.clear()
        await self._lane.shutdown()

    # ------------------------------------------------------------------
    # The store of a removed agent (cinatra#5989)
    # ------------------------------------------------------------------

    def _keep_storage(self, agent: MountedAgent) -> None:
        """Keep a removed agent's store, with the runs that wait in it, for a
        limited time."""
        kept = (agent.fingerprint, agent.server._storage)
        self._kept_storage[agent.label] = kept

        def _drop() -> None:
            # A later removal of the same label has a time limit of its own.
            if self._kept_storage.get(agent.label) is kept:
                del self._kept_storage[agent.label]

        asyncio.get_running_loop().call_later(self.REMOVED_STORAGE_KEPT_SECONDS, _drop)

    def _kept_storage_for(self, label: str, fingerprint: str) -> Any:
        """The kept store when the flow that comes back is byte for byte the
        removed one, else None: a waiting conversation holds its own copy of the
        flow, so under a changed flow it would run the old one."""
        kept = self._kept_storage.get(label)
        return kept[1] if kept is not None and kept[0] == fingerprint else None

    # ------------------------------------------------------------------
    # Reload
    # ------------------------------------------------------------------

    async def reload(self) -> Dict[str, Any]:
        """Diff disk vs active registry, mount added/changed, unmount removed.

        Returns a JSON-serializable report:
            {
              added:   [labels],
              changed: [labels],
              removed: [labels],
              failed:  [{label, kind, error}],
              agents:  N,
              last_reload_at: ISO,
            }
        """
        async with self._lock:
            # Re-derive publish markers for any agent dir that lacks one
            # BEFORE re-discovering (cinatra#2873). A reload against a
            # freshly-cloned, markerless source tree would otherwise
            # rediscover every agent and gate every one of them — returning
            # 200 while changing nothing, which is exactly what the fresh
            # install matrix measured. Idempotent and write-free once the
            # markers are in place.
            _backfill_missing_markers(
                self._agents_dir, marker_state_root=self._marker_state_root
            )
            # Pass the currently-mounted label set so the discovery can
            # surface `draft_overrides_published` only for labels we'd
            # otherwise unmount. New labels with no marker stay silent.
            currently_mounted = frozenset(self._active.keys())
            valid, parse_failed = _discover_agents_for_reload_inner(
                self._agents_dir,
                currently_mounted,
                marker_state_root=self._marker_state_root,
            )
            valid_by_label = {
                f"{v}/{s}": (v, s, p, fp) for (v, s, p, fp) in valid
            }
            parse_failed_by_label = {
                f"{v}/{s}": (v, s, p, err, hint)
                for (v, s, p, err, hint) in parse_failed
            }
            present_labels = set(valid_by_label) | set(parse_failed_by_label)

            added: List[str] = []
            changed: List[str] = []
            removed: List[str] = []
            failed: List[Dict[str, str]] = []

            # Replaced/removed agents whose lifespans should close after the
            # route swap. Held until after the swap is published.
            agents_to_close: List[MountedAgent] = []

            # ADDED: in valid, not in active.
            for label, (vendor, slug, oas_path, fingerprint) in valid_by_label.items():
                if label in self._active:
                    continue
                try:
                    new_agent = _mount_one_sync(
                        self._loader,
                        vendor,
                        slug,
                        oas_path,
                        fingerprint,
                        self._base_url,
                        kept_storage=self._kept_storage_for(label, fingerprint),
                    )
                    await _enter_lifespan(self._lane, new_agent)
                    self._active[label] = new_agent
                    self._kept_storage.pop(label, None)
                    added.append(label)
                except Exception as exc:  # noqa: BLE001
                    failed.append(
                        {
                            "label": label,
                            "kind": "added",
                            "error": f"{type(exc).__name__}: {exc}",
                        }
                    )

            # CHANGED: in both, fingerprint differs.
            for label, (vendor, slug, oas_path, fingerprint) in valid_by_label.items():
                prior = self._active.get(label)
                if prior is None or prior.fingerprint == fingerprint:
                    continue
                try:
                    new_agent = _mount_one_sync(
                        self._loader, vendor, slug, oas_path, fingerprint, self._base_url
                    )
                    await _enter_lifespan(self._lane, new_agent)
                    # Success: replace; queue the old agent for deferred close.
                    self._active[label] = new_agent
                    agents_to_close.append(prior)
                    changed.append(label)
                except Exception as exc:  # noqa: BLE001
                    # Keep prior version live; report kind so callers know live
                    # version is stale.
                    failed.append(
                        {
                            "label": label,
                            "kind": "changed_failed_still_serving_previous",
                            "error": f"{type(exc).__name__}: {exc}",
                        }
                    )

            # PARSE_FAILED: file exists but unreadable, OR marker is missing/
            # stale for a currently-mounted label. Preserve prior mount if
            # any; report. NEVER unmount a still-live agent for this.
            #
            # If discovery emitted a `kind_hint`
            # (e.g. "draft_overrides_published"), propagate it verbatim so the
            # report distinguishes "marker stale" from "JSON parse fail". When
            # `kind_hint` is None, fall back to the parse_failed /
            # parse_failed_new derivation by registry membership.
            for label, (_, _, _, err, kind_hint) in parse_failed_by_label.items():
                if kind_hint is not None:
                    kind = kind_hint
                else:
                    kind = "parse_failed" if label in self._active else "parse_failed_new"
                failed.append({"label": label, "kind": kind, "error": err})

            # REMOVED: in active, NOT in present_labels (disk absent — never
            # parse-failed). Unmount.
            for label in list(self._active.keys()):
                if label in present_labels:
                    continue
                prior = self._active.pop(label)
                self._keep_storage(prior)
                agents_to_close.append(prior)
                removed.append(label)

            # Build new routes list and SWAP atomically.
            new_routes = self._base_routes + [
                a.mount for a in self._active.values()
            ]
            self._parent_app.router.routes = new_routes  # type: ignore[attr-defined]

            self._last_reload_at = _datetime.datetime.now(
                _datetime.timezone.utc
            ).isoformat()

            # Schedule deferred cleanup AFTER the swap so old mounts are no
            # longer reachable from new requests. Each lifespan is closed in
            # the task that opened it (`_AgentLifespan`).
            if agents_to_close:
                asyncio.create_task(
                    _deferred_close_via_lane(
                        self._lane, agents_to_close, self.DEFERRED_CLOSE_SECONDS
                    )
                )

            return {
                "added": added,
                "changed": changed,
                "removed": removed,
                "failed": failed,
                "agents": len(self._active),
                "last_reload_at": self._last_reload_at,
            }

    # ------------------------------------------------------------------
    # /.health support
    # ------------------------------------------------------------------

    def health(self) -> Dict[str, Any]:
        agents = len(self._active) if self._active else len(self._pending)
        failed = list(self._startup_failed)
        return {
            "status": "degraded" if failed else "ok",
            "agents": agents,
            "failed": len(failed),
            "failed_agents": failed,
            "last_reload_at": self._last_reload_at,
            # cinatra#4264 B1b: what this runtime can run beyond a whole flow;
            # the application dispatches a Regenerate segment only when it
            # reads `regenerate_segment/1` here.
            "capabilities": list(_regenerate_segment.RUNTIME_CAPABILITIES),
        }

    def find(self, label: str) -> Optional[MountedAgent]:
        """The mounted agent for `<vendor>/<slug>`, active-first (pre-start
        the initial population is still in `_pending`)."""
        return self._active.get(label) or self._pending.get(label)


def _build_health_handler(
    registry: MountedAgentRegistry,
) -> Callable[[Any], JSONResponse]:
    def _health(_request: Any) -> JSONResponse:
        return JSONResponse(registry.health())

    return _health


def _check_bridge_token(request: Request) -> Optional[JSONResponse]:
    """Return None if authorized, or a JSONResponse to short-circuit.

    Auth contract:
    - Token unset → 503 (auth disabled, never expose unauthenticated reload).
    - Header missing or mismatched → 403 (constant-time compare).
    """
    expected = _read_bridge_token()
    if expected is None:
        return JSONResponse(
            {
                "error": "reload_disabled",
                "detail": (
                    "CINATRA_BRIDGE_TOKEN is not set; the reload endpoint "
                    "is disabled. Set the env var in the wayflow container "
                    "to enable hot-reload."
                ),
            },
            status_code=503,
        )
    provided = request.headers.get("X-Cinatra-Bridge-Token", "")
    # Feed both buffers to compare_digest unconditionally so length mismatches
    # do NOT short-circuit before the constant-time pass. hmac.compare_digest
    # tolerates unequal lengths in CPython >=3.3 and returns False; the
    # length-leak path is eliminated.
    if not hmac.compare_digest(provided, expected):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    return None


def _build_reload_handler(
    registry: MountedAgentRegistry,
) -> Callable[[Request], Any]:
    async def _reload(request: Request) -> JSONResponse:
        guard = _check_bridge_token(request)
        if guard is not None:
            return guard
        try:
            report = await registry.reload()
            return JSONResponse(report)
        except Exception as exc:  # noqa: BLE001
            print(
                f"[agent_loader] reload endpoint internal failure: "
                f"{type(exc).__name__}: {exc}"
            )
            return JSONResponse(
                {"error": f"{type(exc).__name__}: {exc}"}, status_code=500
            )

    return _reload


def _build_composed_oas_handler(
    registry: MountedAgentRegistry,
) -> Callable[[Request], Any]:
    """cinatra#1194 — composed-OAS debug view.

    What executes after loader-owned context-subflow injection is no longer
    byte-identical to the published spec, so the composed document must be
    inspectable for debugging. Bridge-token-gated (same contract as the
    reload endpoint); the label is validated against the ACTIVE registry
    (never a filesystem lookup — no traversal surface). Returns the PRE-
    placeholder-substitution composed document, so substituted env values
    can never appear in the response.
    """

    async def _composed_oas(request: Request) -> JSONResponse:
        guard = _check_bridge_token(request)
        if guard is not None:
            return guard
        vendor = request.path_params.get("vendor", "")
        slug = request.path_params.get("slug", "")
        agent = registry.find(f"{vendor}/{slug}")
        if agent is None:
            return JSONResponse(
                {"error": "unknown_agent", "detail": f"{vendor}/{slug}"},
                status_code=404,
            )
        return JSONResponse(
            {
                "label": agent.label,
                "sourceSha256": agent.fingerprint,
                "injected": agent.context_injection is not None,
                "templateVersion": (
                    CONTEXT_SUBFLOW_TEMPLATE_VERSION
                    if agent.context_injection is not None
                    else None
                ),
                "injectedSlots": agent.context_injection or [],
                "composedSha256": agent.composed_sha256,
                "composedOas": agent.composed_oas,
                # The host reads this before a run's first dispatch and binds it
                # to the run (cinatra#3745); each step's s2 signature proves which
                # assistant ran. The substituted text is never returned, only its digest.
                "selectedSourceBinding": dict(agent.selected_source_binding) if agent.selected_source_binding is not None else None,
            }
        )

    return _composed_oas


def _build_parent_lifespan(
    registry: MountedAgentRegistry,
) -> Callable[[Starlette], Any]:
    """Single owner: delegate to registry.start()/stop()."""

    @contextlib.asynccontextmanager
    async def _lifespan(_parent_app: Starlette) -> AsyncIterator[None]:
        await registry.start()
        try:
            yield
        finally:
            await registry.stop()

    return _lifespan


def build_parent_app(agents_dir: Path) -> Starlette:
    """Build the parent Starlette app with per-agent Mounts + /.health + reload.

    Per-agent load failures are caught and surfaced via /.health
    (`failed_agents`) — never crash the whole runtime (Pitfall 6).
    """
    # Apply ALL global class-level patches once at module load.
    _patch_api_call_step_bridge_token()        # bridge token on ApiCallStep
    _patch_a2a_agent_bridge_token()            # bridge token on A2AAgent HTTP
    _patch_a2a_storage_scrub_run_token()       # run token out of task history
    _patch_a2a_agent_no_shared_conversation()  # skip init messages
    _patch_serve_agent_flow_validation()       # ApiNode-only flow bypass
    _patch_wayflow_flow_skip_pre_execute()     # WayflowFlow pre-execute skip
    _patch_blocking_timeout()                  # batch-LLM blocking alignment
    _patch_a2a_pydantic_timeouts()             # batch-LLM A2A timeout alignment
    _patch_pyagentspec_deserialization_error_mask()  # pyagentspec error unmask
    _patch_pyagentspec_is_python_primitive_type_guard()  # non-class annotation guard
    _patch_parallel_flow_node_extended_order()       # Extended ParallelFlowNode order
    _patch_step_snapshot_capture()             # cinatra#4264 step snapshots
    _patch_input_step_asks_for_waiting_calls()  # cinatra#6469 the step after each AI step
    _validate_live_class_names()

    if A2AServer is None or AgentSpecLoader is None:
        raise RuntimeError(
            "wayflowcore is not available; install wayflowcore[a2a]==26.1.2"
        )

    base_url = os.environ.get(
        "WAYFLOW_BASE_URL", "http://localhost:3010"
    ).rstrip("/")
    loader = AgentSpecLoader()

    # Construct the parent app first with placeholder routes; the registry
    # mutates app.router.routes in-place (and during reload).
    parent_app = Starlette()
    # Resolve the writable root for loader-derived publish markers ONCE, and
    # hand the SAME root to the backfill, the initial discovery and every
    # later reload — the three must never disagree about where the markers
    # the loader owns live (cinatra#2873).
    marker_state_root = resolve_marker_state_root(agents_dir, create=True)
    state_label = (
        str(marker_state_root)
        if marker_state_root is not None
        else "NONE — no writable location; agents without a marker of their "
        "own will stay gated"
    )
    print(f"[agent_loader] publish-marker state dir: {state_label}")
    registry = MountedAgentRegistry(
        parent_app=parent_app,
        agents_dir=agents_dir,
        base_url=base_url,
        loader=loader,
        marker_state_root=marker_state_root,
    )

    # Backfill markers for any agent dir on disk that lacks
    # `.cinatra-published.json`. Idempotent: existing markers are preserved
    # untouched. Runs ONCE per process boot; rolling out a new wayflow image
    # against an existing volume of agents marks them all as "published" by
    # treating their current oas.json hash as the source of truth.
    backfilled = _backfill_missing_markers(
        agents_dir, marker_state_root=marker_state_root
    )
    if backfilled > 0:
        print(
            f"[agent_loader] marker backfill complete: "
            f"{backfilled} marker(s) written"
        )

    # Initial population — sync mount per discovered agent. `discover_agents`
    # returns the validated fingerprint alongside each tuple so the same bytes
    # used to validate the marker are the bytes mounted. `_mount_one_sync`
    # re-verifies as defense-in-depth.
    for vendor, slug, oas_path, fingerprint in discover_agents(
        agents_dir, marker_state_root=marker_state_root
    ):
        label = f"{vendor}/{slug}"
        try:
            agent = _mount_one_sync(
                loader, vendor, slug, oas_path, fingerprint, base_url
            )
            registry.add_pending(agent)
            print(
                f"[agent_loader] mounted {label} at /agents/{vendor}/{slug}/ "
                f"(card url = {base_url}/agents/{vendor}/{slug}/)"
            )
        except Exception as exc:  # noqa: BLE001
            registry.record_startup_failure(label)
            print(
                f"[agent_loader] FAILED to mount {label}: "
                f"{type(exc).__name__}: {exc}"
            )

    # Base routes (always present, regardless of mounted agents).
    base_routes: List[Any] = [
        Route(
            "/.health",
            _build_health_handler(registry),
            methods=["GET"],
        ),
        Route(
            "/.internal/reload-agents",
            _build_reload_handler(registry),
            methods=["POST"],
        ),
        Route(
            "/.internal/composed-oas/{vendor}/{slug}",
            _build_composed_oas_handler(registry),
            methods=["GET"],
        ),
    ]
    registry.set_base_routes(base_routes)

    # Final routes = base + initial pending mounts.
    parent_app.router.routes = registry.current_routes()  # type: ignore[attr-defined]
    parent_app.router.lifespan_context = _build_parent_lifespan(registry)  # type: ignore[attr-defined]
    # Expose registry on app.state for tests / debugging.
    parent_app.state.registry = registry  # type: ignore[attr-defined]
    parent_app.state.agents_dir = agents_dir  # type: ignore[attr-defined]
    return parent_app


# ---------------------------------------------------------------------------
# Entry point.
# ---------------------------------------------------------------------------


def _preflight_bridge_token() -> None:
    """Fail LOUD at boot when CINATRA_BRIDGE_TOKEN is missing/whitespace-only.

    The runtime authenticates EVERY callback to the host `/api/llm-bridge` with
    this shared secret (X-Cinatra-Bridge-Token; see
    _patch_api_call_step_bridge_token). When it is empty the bridge returns 403,
    the agent produces no text, and the interactive widget content-edit surfaces
    "(no response)" with no obvious cause. Historically the loader only WARNED
    and kept serving, so the misconfiguration was invisible until a user hit it.

    Exiting non-zero here turns that silent, downstream 403 into an immediate,
    actionable boot failure (and a restart-loop the operator will notice). The
    container env is supplied by docker/wayflow/.wayflow.env (generated from
    .env.local by scripts/gen-wayflow-env.mjs); the per-clone path injects it via
    the spawned-process env (docker/wayflow/compose.clone.template.yml).

    Opt out with CINATRA_ALLOW_NO_BRIDGE_TOKEN=1 for the rare harness that runs
    the loader with no host bridge (e.g. an isolated mount/health test).
    """
    if os.environ.get("CINATRA_ALLOW_NO_BRIDGE_TOKEN") == "1":
        return
    token = (os.environ.get("CINATRA_BRIDGE_TOKEN") or "").strip()
    if token:
        return
    import sys

    print(
        "[agent_loader] FATAL: CINATRA_BRIDGE_TOKEN is unset or empty. The "
        "runtime cannot authenticate its callback to /api/llm-bridge; the bridge "
        'would return 403 and every agent reply would be empty ("(no response)" '
        "in the widget). Refusing to start. Set CINATRA_BRIDGE_TOKEN (the dev "
        "setup mints one in .env.local; `npm run services` propagates it via "
        "docker/wayflow/.wayflow.env). To bypass for an isolated test harness, "
        "set CINATRA_ALLOW_NO_BRIDGE_TOKEN=1.",
        file=sys.stderr,
        flush=True,
    )
    sys.exit(1)


def _preflight_context_attest_key() -> None:
    """Fail LOUD at boot when CINATRA_CONTEXT_ATTEST_KEY is missing/whitespace-only.

    #1192: symmetric with `_preflight_bridge_token`. The per-node context-callback
    attestation (see `_patch_api_call_step_bridge_token`) is signed with this
    dedicated key; the app fail-CLOSES at 403 on any composed-child context
    resolution when it is absent. Historically the loader only WARNED and kept
    serving, so a missing key was invisible until a COMPOSED-CHILD run hit it
    mid-flight — leaf agents worked, composed children 403'd (the silent
    partial-outage provisioning trap that bit #1151 Layer 2).

    Exiting non-zero here turns that silent, downstream 403 into an immediate,
    actionable boot failure. The key is provisioned fleet-wide by scripts/setup.sh
    and propagated to the container env by scripts/gen-wayflow-env.mjs, so a hard
    boot failure is safe.

    Opt out with CINATRA_ALLOW_NO_CONTEXT_ATTEST_KEY=1 for the rare harness that
    runs the loader without composed-child context resolution (e.g. an isolated
    mount/health test). The opt-out is LOUD (it prints that attestation is
    disabled) so the degraded posture is never silent.
    """
    if os.environ.get("CINATRA_ALLOW_NO_CONTEXT_ATTEST_KEY") == "1":
        print(
            "[agent_loader] CINATRA_ALLOW_NO_CONTEXT_ATTEST_KEY=1 — booting WITHOUT "
            "a context attestation key. Composed-child context resolution "
            "(/api/context-resolve, /api/context-finalize) will be REJECTED (403). "
            "Intended for isolated harnesses only.",
            flush=True,
        )
        return
    key = (os.environ.get("CINATRA_CONTEXT_ATTEST_KEY") or "").strip()
    if key:
        return
    import sys

    print(
        "[agent_loader] FATAL: CINATRA_CONTEXT_ATTEST_KEY is unset or empty. The "
        "runtime signs the per-node context-callback attestation with this "
        "dedicated key; without it every composed-child context resolution "
        "(/api/context-resolve, /api/context-finalize) is REJECTED (403) — leaf "
        "agents work but composed children fail mid-run. Refusing to start. Set "
        "CINATRA_CONTEXT_ATTEST_KEY (the dev setup mints one in .env.local; "
        "`npm run services` propagates it via docker/wayflow/.wayflow.env) — it "
        "MUST match the value on the app. To bypass for an isolated test harness "
        "with no composed children, set CINATRA_ALLOW_NO_CONTEXT_ATTEST_KEY=1.",
        file=sys.stderr,
        flush=True,
    )
    sys.exit(1)


def main() -> None:
    _preflight_bridge_token()
    _preflight_context_attest_key()
    agents_dir = Path(os.environ.get("CINATRA_AGENTS_DIR", "/agents"))
    parent_app = build_parent_app(agents_dir)
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "3010"))
    print(f"[agent_loader] starting parent Starlette app on {host}:{port}")
    uvicorn.run(parent_app, host=host, port=port)


if __name__ == "__main__":
    main()
