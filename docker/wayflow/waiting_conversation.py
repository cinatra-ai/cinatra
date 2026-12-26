"""cinatra#5989: the paused conversation of a run that waits at a question, kept
by the host while the run waits.

This service keeps its conversations in memory only, and has no database access.
When a run stops at a question, the loader's patched task runner hands the run's
serialized conversation to the host (``keep``); when the answer comes it takes it
back (``take``, which deletes it) and, when this process does not know the
conversation, loads it again (``load``), so the run goes on from the step that
asked. The host route is src/app/api/agents/waiting-conversation/route.ts.

What is never kept (``refusal_to_keep``); such a run ends with the plain restart
reason when this service restarted before the answer:
  - a conversation that holds a credential-named value, or a flow with a plain
    auth header, a cookie or a credential in a url;
  - a flow whose ``sensitive_headers`` could not be put on again: they are never
    part of the serialized text, and ``sensitive_headers_by_step`` reads them
    from the mounted flow after a load;
  - a conversation that waits inside another agent's conversation, which this
    text does not hold;
  - a text over ``MAX_BYTES``.

Nothing here prints any part of a conversation: a line names the task and a
reason from this file, or an exception's type.
"""

from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, Optional, Set, Tuple
from urllib.parse import urlsplit

from cinatra_executors.input_message import _CREDENTIAL_KEYS

HOST_PATH = "/api/agents/waiting-conversation"
#: MUST equal MAX_BYTES in src/app/api/agents/waiting-conversation/route.ts.
MAX_BYTES = 4 * 1024 * 1024
TIMEOUT_SECONDS = 15.0

_CREDENTIAL_NAMES = _CREDENTIAL_KEYS | {
    "authorization", "proxy_authorization", "auth_token", "cookie", "set_cookie",
    "client_secret", "private_key", "passwd", "x_api_key",
}
#: In a flow's own definition `mcp_server_url` is the address a bridge call
#: names, not a value of the run.
_DEFINITION_CREDENTIAL_NAMES = _CREDENTIAL_NAMES - {"mcp_server_url"}
_AUTH_HEADER = re.compile(r"auth|token|secret|password|credential|cookie|api[-_]?key", re.I)
_TEMPLATE_ONLY = re.compile(r"\s*\{\{[^{}]*\}\}\s*")
#: WayFlow joins a step and a value's name with this in its state.
_NAME_JOIN = "#$#$#$"


def _name(key: Any) -> str:
    """The name a key gives its value: the part after the step, in snake case."""
    last = str(key).rsplit(_NAME_JOIN, 1)[-1].strip()
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", last).replace("-", "_").lower()


def _component_types(node: Any, found: Set[str]) -> Set[str]:
    if isinstance(node, dict):
        kind = node.get("_component_type")
        if isinstance(kind, str):
            found.add(kind)
        for value in node.values():
            _component_types(value, found)
    elif isinstance(node, list):
        for value in node:
            _component_types(value, found)
    return found


def _definition_refusal(node: Any) -> Optional[str]:
    """Why a part of the flow's own definition may not be kept, or None."""
    if isinstance(node, list):
        return next((why for why in map(_definition_refusal, node) if why), None)
    if not isinstance(node, dict):
        return None
    for key, value in node.items():
        if key == "headers" and isinstance(value, dict):
            if any(_AUTH_HEADER.search(str(name)) and held for name, held in value.items()):
                return "auth_header"
        if key == "cookies" and value:
            return "cookies"
        if isinstance(value, str) and value:
            if _name(key) in _DEFINITION_CREDENTIAL_NAMES and not _TEMPLATE_ONLY.fullmatch(value):
                return "credential_named_value"
            if _name(key).endswith("url") and "@" in urlsplit(value).netloc:
                return "url_credential"
        why = _definition_refusal(value)
        if why:
            return why
    return None


def _state_refusal(node: Any, definition_types: Set[str], depth: int = 0) -> Optional[str]:
    """Why a part of the run's state may not be kept, or None. A text that is
    itself JSON is read too. Everything is state unless its component type is
    one the flow's own definition is made of."""
    if depth > 200:
        return "too_deep"
    if isinstance(node, str):
        if not node.lstrip()[:1] in ("{", "["):
            return None
        try:
            inner = json.loads(node)
        except ValueError:
            return None
        return _state_refusal(inner, definition_types, depth + 1)
    if isinstance(node, (list, tuple, set)):
        return next(
            (why for why in (_state_refusal(v, definition_types, depth + 1) for v in node) if why), None
        )
    if not isinstance(node, dict):
        return None
    kind = node.get("_component_type")
    if kind in definition_types:
        return _definition_refusal(node)
    if kind == "A2AAgentConversation":
        return "waits_inside_another_agent"
    for key, value in node.items():
        if _name(key) in _CREDENTIAL_NAMES and value not in (None, "", [], {}):
            return "credential_named_value"
        why = _state_refusal(value, definition_types, depth + 1)
        if why:
            return why
    return None


def sensitive_headers_by_step(assistant: Any, fill: Any) -> Optional[Dict[str, Dict[str, Any]]]:
    """The `sensitive_headers` of each ApiNode id of the mounted flow (`fill` is
    the loader's one placeholder fill), or None when some could not be put on
    again after a load: on another component, or two values for one id."""
    binding = getattr(assistant, "_cinatra_executed_source", None) or {}
    found: Dict[str, Dict[str, Any]] = {}
    seen: Dict[str, Any] = {}

    def walk(node: Any) -> bool:
        if isinstance(node, list):
            return all(walk(value) for value in node)
        if not isinstance(node, dict):
            return True
        headers = node.get("sensitive_headers") or None
        if node.get("component_type") == "ApiNode" and isinstance(node.get("id"), str):
            if seen.setdefault(node["id"], headers) != headers:
                return False
            if headers is not None:
                if not isinstance(headers, dict):
                    return False
                found[node["id"]] = headers
        elif headers is not None:
            return False
        return all(walk(value) for value in node.values())

    try:
        return found if walk(json.loads(fill(binding["declarationSource"]))) else None
    except (KeyError, ValueError, RecursionError):
        return None


def refusal_to_keep(text: str, assistant: Any, fill: Any) -> Optional[str]:
    """Why a serialized conversation may not be kept, or None."""
    import yaml
    from wayflowcore.serialization import serialize  # type: ignore[import-not-found]

    if len(text.encode("utf-8")) > MAX_BYTES:
        return "too_large"
    if sensitive_headers_by_step(assistant, fill) is None:
        return "sensitive_headers"
    read = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    definition_types = getattr(assistant, "_cinatra_definition_types", None)
    if definition_types is None:
        definition_types = _component_types(yaml.load(serialize(assistant), Loader=read), set())
        setattr(assistant, "_cinatra_definition_types", definition_types)
    return _state_refusal(yaml.load(text, Loader=read), definition_types)


async def _call(method: str, assistant: Any, run_token: str, context_id: str, **extra: Any) -> Any:
    """One call to the host route; None when it cannot be made."""
    import httpx

    flow = (getattr(assistant, "_cinatra_executed_source", None) or {}).get("executedSourceSha256")
    bridge_token = os.environ.get("CINATRA_BRIDGE_TOKEN")
    if not (flow and bridge_token and run_token and context_id):
        return None
    base = os.environ.get("CINATRA_BASE_URL", "http://host.docker.internal:3000").rstrip("/")
    headers = {
        "X-Cinatra-Bridge-Token": bridge_token,
        "X-Cinatra-Run-Token": run_token,
        "X-Cinatra-A2A-Context-Id": context_id,
        "X-Cinatra-Flow-Sha256": flow,
        **extra.pop("headers", {}),
    }
    async with httpx.AsyncClient(timeout=TIMEOUT_SECONDS, follow_redirects=False) as client:
        return await client.request(method, base + HOST_PATH, headers=headers, **extra)


async def keep(assistant: Any, conversation: Any, *, run_token: str, context_id: str, task_id: str, fill: Any) -> None:
    """Hand the conversation of a run that just stopped at a question to the
    host. Never raises: a conversation that is not kept lives in memory only."""
    from wayflowcore.executors.executionstatus import UserMessageRequestStatus  # type: ignore[import-not-found]
    from wayflowcore.serialization import serialize  # type: ignore[import-not-found]

    if not run_token or not isinstance(getattr(conversation, "status", None), UserMessageRequestStatus):
        return
    try:
        text = serialize(conversation)
        why = refusal_to_keep(text, assistant, fill)
        if why is None:
            response = await _call(
                "PUT",
                assistant,
                run_token,
                context_id,
                headers={"X-Cinatra-A2A-Task-Id": task_id, "Content-Type": "text/plain; charset=utf-8"},
                content=text.encode("utf-8"),
            )
            why = None if response is not None and response.status_code == 204 else (
                f"host_answered_{response.status_code}" if response is not None else "no_credentials"
            )
    except Exception as exc:
        why = type(exc).__name__
    if why is not None:
        print(f"[waiting_conversation] not kept ({why}) task={task_id}")


async def take(assistant: Any, *, run_token: str, context_id: str, task_id: str) -> Tuple[str, Optional[str]]:
    """Take the run's conversation back from the host, which deletes it:
    ("found", text), ("changed", None) when the flow that asked is not the
    mounted one, or ("none", None). Never raises."""
    if not run_token:
        return "none", None
    try:
        response = await _call("POST", assistant, run_token, context_id)
        if response is None:
            return "none", None
        answer = response.json() if response.status_code == 200 else {}
        outcome, text = answer.get("outcome"), answer.get("conversation")
        if outcome == "found" and isinstance(text, str):
            return "found", text
        if outcome == "changed":
            return "changed", None
        why = None if outcome == "none" else f"host_answered_{response.status_code}"
    except Exception as exc:
        why = type(exc).__name__
    if why is not None:
        print(f"[waiting_conversation] not taken ({why}) task={task_id}")
    return "none", None


async def load(text: str, tools: Dict[str, Any]) -> Any:
    """The conversation of a taken text, as the library's own store loads one.
    Raises when it does not load, or does not wait for an answer."""
    from wayflowcore.executors.executionstatus import UserMessageRequestStatus  # type: ignore[import-not-found]
    from wayflowcore.serialization import autodeserialize  # type: ignore[import-not-found]
    from wayflowcore.serialization.context import DeserializationContext  # type: ignore[import-not-found]

    context = DeserializationContext()
    for tool in tools.values():
        context.registered_tools[tool.name] = tool
    conversation = autodeserialize(text, context)
    if not isinstance(getattr(conversation, "status", None), UserMessageRequestStatus):
        raise ValueError("the kept conversation does not wait for an answer")
    return conversation
