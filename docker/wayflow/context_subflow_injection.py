"""cinatra#1194 — loader-owned context-subflow injection.

Agent authors declare only ``metadata.cinatra.contextSlots``; the loader
injects the canonical 8-node context-resolution subflow at mount time from
the single in-repo template (``context_subflow_template.json``) that versions
together with the server routes it calls (/api/context-resolve,
/api/context-finalize).

Replaces the hand-copied per-agent subflow (``context-<slotId>-subflow`` +
the ``author-placed-context-resolution-for-<slotId>`` marker FlowNode) whose
copied grammar had no generator, validator, or lint — an authoring error
surfaced only as an undiagnosable runtime 403, and a server-route change
required re-releasing every agent in lockstep.

Legacy compatibility: a definition that already carries a marker (author-
placed OR loader-injected) for a declared slot gets no second subflow — the
four first-party leaf agents and every compiled orchestrator keep their own
subflows until their owner-gated re-release to the slim format. One
exception (cinatra#3685): the loader injects the token plumbing into a
subflow that carries a marker but no token — the allocationToken output of
its resolve step and the allocationToken field wired from that output into
every finalize body the subflow sends, read from the template. A definition
that already carries the token is untouched.

An EMBEDDED agent that declares slots leaves its context steps to the loader
(cinatra#5944): one among its own nodes or components is refused at mount.
A run stores one answer per slot id, so a step added for such an agent shares
its slot id with no other context step of the flow.
One index per document (``_FlowIndex``) reads the flows only where the format
puts them and says what a placed context step is; everything else is data. Where
a slot is declared, a context marker on any other component is refused at mount,
and so is a name that only another flow holds (a stated limit: pyagentspec can
read some such names).

Fail posture (converged with Codex, 2026-07-10):
  - absent / null / empty ``contextSlots`` → no-op;
  - PRESENT-but-malformed declaration → ``ContextInjectionError`` → the
    agent's mount fails loudly (recorded in /.health failed_agents). Core's
    reader and the package check refuse the same lists; a count beyond
    JavaScript's safe whole numbers is refused there alone;
  - any error injecting a VALID declaration (id collision anywhere in the
    document, missing/ambiguous owner package, unsupported definition shape,
    no start successors, consumer ambiguity, zero consumers) → mount error.

All ids follow the EXISTING grammar (``context-<slotId>-subflow``,
``context_<slotId>``, ``ctx-<slotId>-<kind>``): the runtime signs the executing
ApiCallStep's own id and, for a step injected into an embedded agent, the slot
record of that agent (cinatra#5944). For an author-placed step the server checks
the marker in the flow stored for the run.
"""

from __future__ import annotations

import copy
import json
import re
from collections import ChainMap
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

#: Bumped whenever the template content changes. Logged at mount and per run,
#: exposed on the composed-OAS debug view, so an operator can always tell
#: WHICH template produced the graph a run executed.
CONTEXT_SUBFLOW_TEMPLATE_VERSION = "1"

AUTHOR_PLACED_PURPOSE_PREFIX = "author-placed-context-resolution-for-"
LOADER_INJECTED_PURPOSE_PREFIX = "loader-injected-context-resolution-for-"

_SLOT_TOKEN = "__SLOT__"
# The id goes into titles, step names and a request header, and into the template in place
# of the token: with one "_" at most between letters and digits it never forms the token.
_SLOT_ID_RE = re.compile(r"[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*")
_PACKAGE_NAME_RE = re.compile(r"@[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*")

#: A file form: ``application/pdf``, or a whole family, ``image/*``. Lower case, no parameters.
_FILE_FORM_RE = re.compile(r"[a-z0-9][a-z0-9!#$&^_.+-]*/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]*)")
_TEMPLATE_PATH = Path(__file__).resolve().parent / "context_subflow_template.json"

# Tuples: a mode that is a list or an object is no member, where a set would raise.
_SELECTION_MODES = ("interactive", "autonomous")
_RESOLUTION_MODES = ("override", "accumulate")
_ALLOWED_SLOT_KEYS = {
    "slotId",
    "acceptedArtifactExtensions",
    "selectionMode",
    "resolutionMode",
    "minItems",
    "maxItems",
    "readableOnly",
}

#: PARENT-SATISFIED CONTEXT SLOTS (cinatra#3032, plan (C) item 0.29).
#:
#:   "a composite agent declares in its manifest which of its own context slots
#:   satisfy which slots of the agents it embeds, one line per child slot; the
#:   runtime resolves the parent's pick once and hands it down, and the child's
#:   pause never fires."
#:
#: The declaration lives on the composite agent's OWN metadata, beside its
#: contextSlots, as ``metadata.cinatra.parentSatisfiedContextSlots``. It names
#: ids only — never a value, never a reference — so the selection is still made
#: through the context-selection road and finalized server-side, and the
#: conformance rule that forbids the inert top-level slot-bindings bypass stays
#: exactly as it is.
_ALLOWED_PARENT_SATISFIED_KEYS = {
    "parentSlotId",
    "childPackage",
    "childSlotId",
}


class ContextInjectionError(ValueError):
    """A declared context slot could not be injected — the mount must fail."""


# ---------------------------------------------------------------------------
# Template rendering.
# ---------------------------------------------------------------------------

_template_cache: Optional[Dict[str, Any]] = None


def _load_template() -> Dict[str, Any]:
    global _template_cache
    if _template_cache is None:
        with open(_TEMPLATE_PATH, "r", encoding="utf-8") as fh:
            _template_cache = json.load(fh)
    return _template_cache


def _render(value: Any, slot_id: str) -> Any:
    """Recursively substitute the slot token through the parsed template.

    Structured object walk (never textual JSON replacement) so a slot id
    containing JSON metacharacters cannot corrupt the document.
    """
    if isinstance(value, str):
        return value.replace(_SLOT_TOKEN, slot_id)
    if isinstance(value, list):
        return [_render(item, slot_id) for item in value]
    if isinstance(value, dict):
        return {_render(k, slot_id): _render(v, slot_id) for k, v in value.items()}
    return value


def _assert_fully_rendered(value: Any) -> None:
    if _SLOT_TOKEN in json.dumps(value):
        raise ContextInjectionError(
            "context-subflow template rendering left an unsubstituted "
            f"{_SLOT_TOKEN} placeholder"
        )


def _validate_slot_id(slot_id: Any) -> str:
    if not isinstance(slot_id, str) or not slot_id:
        raise ContextInjectionError("contextSlots entry has a missing/empty slotId")
    if not _SLOT_ID_RE.fullmatch(slot_id):
        raise ContextInjectionError(
            f"slotId {slot_id!r} must be letters and digits, start with a letter and "
            "have single - or _ only between letters or digits"
        )
    return slot_id


def build_context_subflow(slot_id: str) -> Dict[str, Any]:
    """Render the canonical context-resolution subflow definition for a slot.

    Byte-parity with the hand-authored format is asserted by
    tests/test_context_subflow_injection.py against the checked-in fixture.
    """
    _validate_slot_id(slot_id)
    rendered = _render(copy.deepcopy(_load_template()["subflow"]), slot_id)
    _assert_fully_rendered(rendered)
    return rendered


def build_context_flow_node(slot_id: str) -> Dict[str, Any]:
    """Render the loader-injected owner FlowNode for a slot.

    Differs from the legacy author-placed marker ONLY in
    ``metadata.cinatra.purpose`` (``loader-injected-…``) plus a
    ``templateVersion`` stamp — provenance is explicit in the composed-OAS
    debug view, and the injector's own idempotency check recognizes it.
    """
    _validate_slot_id(slot_id)
    rendered = _render(copy.deepcopy(_load_template()["flow_node"]), slot_id)
    _assert_fully_rendered(rendered)
    rendered["metadata"]["cinatra"]["templateVersion"] = (
        CONTEXT_SUBFLOW_TEMPLATE_VERSION
    )
    return rendered


def _injected_component_ids(slot_id: str) -> List[str]:
    """Every id the injection of ``slot_id`` introduces (collision set)."""
    kinds = [
        "start",
        "resolve_context",
        "select_mode",
        "emit_context_payload",
        "context_select_gate",
        "finalize_interactive",
        "finalize_autonomous",
        "end",
    ]
    return [
        f"context-{slot_id}-subflow",
        f"context_{slot_id}",
        *[f"ctx-{slot_id}-{kind}" for kind in kinds],
    ]


# ---------------------------------------------------------------------------
# Declaration reading (STRICT — executable loader input, mirrors the TS
# reader's rules; both refuse a wrong list).
# ---------------------------------------------------------------------------


def _metadata_cinatra(node: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    meta = node.get("metadata")
    if not isinstance(meta, dict):
        return None
    cin = meta.get("cinatra")
    return cin if isinstance(cin, dict) else None


def _is_flow_definition(node: Dict[str, Any]) -> bool:
    """Mirror of the server walkers' isFlowDefinition."""
    return isinstance(node.get("id"), str) and (
        isinstance(node.get("$referenced_components"), dict)
        or isinstance(node.get("start_node"), (str, dict))
        or isinstance(node.get("nodes"), list)
    )


def _is_integral_number(value: Any) -> bool:
    """JSON-numeric-literal parity with the canonical zod schema (Codex
    round-1): ``z.number().int()`` accepts ``1.0`` / ``1e0`` (Number.isInteger
    is true), but ``json.loads`` surfaces those as ``float``. Accept ints and
    integral floats; reject bools (a Python ``bool`` IS an ``int``) and
    non-integral / non-finite floats."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and value.is_integer()


def _is_slot_entry(entry: Any) -> bool:
    """One entry of acceptedArtifactExtensions: a package name, or an object with
    a package (``artifact``), file forms (``mimeTypes``), or both."""
    if isinstance(entry, str):
        return _PACKAGE_NAME_RE.fullmatch(entry) is not None
    if not isinstance(entry, dict) or not entry or set(entry) - {"artifact", "mimeTypes"}:
        return False
    if "artifact" in entry and not (
        isinstance(entry["artifact"], str) and _PACKAGE_NAME_RE.fullmatch(entry["artifact"])
    ):
        return False
    forms = entry.get("mimeTypes")
    return "mimeTypes" not in entry or (
        isinstance(forms, list)
        and bool(forms)
        and all(isinstance(form, str) and _FILE_FORM_RE.fullmatch(form) for form in forms)
    )


def _validate_declared_slots(raw: Any, where: str) -> List[Dict[str, Any]]:
    """Strictly validate a PRESENT contextSlots value.

    The same rules as packages/extensions/check/src/context-slots.mjs (tested
    on one table). Raises ContextInjectionError on ANY malformation: a present
    declaration is executable input.
    """
    if not isinstance(raw, list):
        raise ContextInjectionError(
            f"{where}: metadata.cinatra.contextSlots must be an array"
        )
    slots: List[Dict[str, Any]] = []
    seen: set = set()
    for i, entry in enumerate(raw):
        loc = f"{where}: contextSlots[{i}]"
        if not isinstance(entry, dict):
            raise ContextInjectionError(f"{loc} is not an object")
        unknown = set(entry.keys()) - _ALLOWED_SLOT_KEYS
        if unknown:
            raise ContextInjectionError(
                f"{loc} has unknown key(s): {sorted(unknown)}"
            )
        slot_id = _validate_slot_id(entry.get("slotId"))
        if slot_id in seen:
            raise ContextInjectionError(f"{loc}: duplicate slotId {slot_id!r}")
        seen.add(slot_id)
        exts = entry.get("acceptedArtifactExtensions")
        if not isinstance(exts, list) or not exts or not all(map(_is_slot_entry, exts)):
            raise ContextInjectionError(
                f"{loc} ({slot_id!r}): acceptedArtifactExtensions must be a non-empty "
                "array; each entry is a package name such as @vendor/name, or an object with "
                "artifact (such a name), mimeTypes (forms such as application/pdf or image/*), or both"
            )
        if entry.get("selectionMode") not in _SELECTION_MODES:
            raise ContextInjectionError(f"{loc}: invalid selectionMode")
        if entry.get("resolutionMode") not in _RESOLUTION_MODES:
            raise ContextInjectionError(f"{loc}: invalid resolutionMode")
        # Optional-field semantics mirror zod `.optional()` exactly (Codex
        # round-2): an ABSENT key is fine, but a PRESENT key must validate —
        # an explicit JSON `null` is invalid, so key presence is checked
        # separately from the value (`entry.get` would conflate the two).
        min_items = entry.get("minItems")
        if "minItems" in entry and (
            not _is_integral_number(min_items) or min_items < 0
        ):
            raise ContextInjectionError(f"{loc}: invalid minItems")
        max_items = entry.get("maxItems")
        if "maxItems" in entry and (
            not _is_integral_number(max_items) or max_items < 1
        ):
            raise ContextInjectionError(f"{loc}: invalid maxItems")
        if (
            _is_integral_number(min_items)
            and _is_integral_number(max_items)
            and min_items > max_items
        ):
            raise ContextInjectionError(f"{loc}: minItems must be <= maxItems")
        if (
            entry["resolutionMode"] == "override"
            and _is_integral_number(min_items)
            and min_items > 1
        ):
            raise ContextInjectionError(
                f"{loc}: minItems must be 0 or 1 when resolutionMode is override"
            )
        if "readableOnly" in entry and not isinstance(
            entry["readableOnly"], bool
        ):
            raise ContextInjectionError(f"{loc}: invalid readableOnly")
        slots.append(entry)
    return slots


def _validate_parent_satisfied_slots(raw: Any, where: str) -> List[Dict[str, Any]]:
    """Strictly validate a PRESENT parentSatisfiedContextSlots value.

    Mirrors packages/extensions/src/agent-context-slots-reader.ts
    (readParentSatisfiedContextSlotsFromOas) field for field, and adds the
    loader-level duplicate rejection the declaration's own shape implies: ONE
    LINE PER CHILD SLOT, or a child would be handed two answers to one
    question. Raises ContextInjectionError on ANY malformation — a present
    declaration is executable input here, exactly as contextSlots is.
    """
    if not isinstance(raw, list):
        raise ContextInjectionError(
            f"{where}: metadata.cinatra.parentSatisfiedContextSlots must be an array"
        )
    lines: List[Dict[str, Any]] = []
    seen: set = set()
    for i, entry in enumerate(raw):
        loc = f"{where}: parentSatisfiedContextSlots[{i}]"
        if not isinstance(entry, dict):
            raise ContextInjectionError(f"{loc} is not an object")
        unknown = set(entry.keys()) - _ALLOWED_PARENT_SATISFIED_KEYS
        if unknown:
            raise ContextInjectionError(
                f"{loc} has unknown key(s): {sorted(unknown)}"
            )
        for key in sorted(_ALLOWED_PARENT_SATISFIED_KEYS):
            value = entry.get(key)
            if not isinstance(value, str) or not value:
                raise ContextInjectionError(
                    f"{loc}: {key} must be a non-empty string"
                )
        key = (entry["childPackage"], entry["childSlotId"])
        if key in seen:
            raise ContextInjectionError(
                f"{loc}: {entry['childPackage']} slot "
                f"{entry['childSlotId']!r} is satisfied twice — one line per "
                "child slot"
            )
        seen.add(key)
        lines.append(entry)
    return lines


def _read_parent_satisfied_lines(
    definition: Dict[str, Any], where: str
) -> List[Dict[str, Any]]:
    """The definition's own declared lines, validated. [] when absent/null."""
    cin = _metadata_cinatra(definition)
    if cin is None or "parentSatisfiedContextSlots" not in cin:
        return []
    raw = cin.get("parentSatisfiedContextSlots")
    if raw is None:
        return []
    return _validate_parent_satisfied_slots(raw, where)


# ---------------------------------------------------------------------------
# Document scanning.
# ---------------------------------------------------------------------------


def _purpose_slot(node: Dict[str, Any]) -> Optional[str]:
    """The slot id a node's context marker names, whatever kind of node it is."""
    cin = _metadata_cinatra(node)
    purpose = cin.get("purpose") if cin else None
    if not isinstance(purpose, str):
        return None
    for prefix in (AUTHOR_PLACED_PURPOSE_PREFIX, LOADER_INJECTED_PURPOSE_PREFIX):
        if purpose.startswith(prefix) and purpose[len(prefix):]:
            return purpose[len(prefix):]
    return None


def _marker_slot(node: Dict[str, Any]) -> Optional[str]:
    return _purpose_slot(node) if node.get("component_type") == "FlowNode" else None


def _table(component: Dict[str, Any]) -> Dict[str, Any]:
    table = component.get("$referenced_components")
    return table if isinstance(table, dict) else {}


def _listed(flow: Dict[str, Any]) -> List[Any]:
    nodes = flow.get("nodes")
    return nodes if isinstance(nodes, list) else []


def _is_reference(entry: Any) -> bool:
    """A name: a bare one, or ``{"$component_ref": name}`` whatever stands beside it."""
    return isinstance(entry, str) or (isinstance(entry, dict) and "$component_ref" in entry)


#: The kinds of a flow (FLOW_KINDS in agent-flow-steps.mjs).
_FLOW_KINDS = ("Flow", "ExtendedFlow")


def _is_flow(component: Dict[str, Any]) -> bool:
    kind = component.get("component_type")
    return kind in _FLOW_KINDS or (kind is None and _is_flow_definition(component))


#: Where the format lets a component hold another one, besides its
#: ``$referenced_components`` table: the loader's and the product's nesting keys,
#: and the two plugin fields that hold agents. Every other key (a step's
#: ``data`` and ``metadata`` among them) is data.
_HOLDING_KEYS = (
    "start_node", "nodes", "control_flow_connections", "data_flow_connections",
    "from_node", "to_node", "source_node", "destination_node", "subflow",
    "subflows", "flow", "flows", "agent", "agents", "tools", "toolboxes", "tool",
    "workers", "group_manager", "first_agent", "relationships", "context_providers",
)


def _within(around: ChainMap, component: Dict[str, Any]) -> ChainMap:
    """The tables a name in ``component`` is looked up in: its own in front of
    those around it. No entry is copied, and a component that brings no table of
    its own keeps the scope around it.
    """
    table = _table(component)
    return around.new_child(table) if table else around


class _FlowIndex:
    """The components of one document, read only where the format puts them: the
    ``$referenced_components`` table of a component and its ``_HOLDING_KEYS``.
    Everything else is data and is not read. Every search of this module goes
    through this index.

    A name is looked up in the tables around the place where it is written, the
    nearest first, then in the whole document when it stands there once, and a
    name may lead to another name. A component is read once, with the tables
    around the place where it is written, so which reference to it comes first
    changes nothing. A name that stands several times and in no table around is
    kept in ``unresolved``; a name no table holds is left to pyagentspec, which
    refuses it.

    A placed context step, for every decision of this module, is a marked
    FlowNode that a flow holds in its table or lists in its nodes. It counts for
    that flow only, never for a flow above it.
    """

    def __init__(self, doc: Dict[str, Any]) -> None:
        self.flows: List[Dict[str, Any]] = []
        self.components: List[Dict[str, Any]] = []
        #: id(flow) -> {id(step): slot id}
        self.placed: Dict[int, Dict[int, str]] = {}
        #: (step, slot id, id of the flow that places it first), document order
        self.steps: List[Tuple[Dict[str, Any], str, str]] = []
        #: id(step) -> the component its ``subflow`` is or names
        self.subflows: Dict[int, Optional[Dict[str, Any]]] = {}
        #: id(flow) -> the components that hold it by name
        self.referrers: Dict[int, List[Dict[str, Any]]] = {}
        #: (id of the flow, name) for each name that cannot be told apart
        self.unresolved: List[Tuple[str, str]] = []
        #: name -> every table entry under it
        self._everywhere: Dict[str, List[Any]] = {}
        #: id(component) -> the tables around the place where it is written
        self._home: Dict[int, ChainMap] = {}
        #: id(component) -> the scope of the names written in it
        self._inner: Dict[int, ChainMap] = {}
        self._survey(doc)
        self._seen: set = set()
        self._flow(doc, "<root>")

    def _survey(self, doc: Dict[str, Any]) -> None:
        """Every table entry by name, and where each component is written."""
        pending: List[Tuple[Any, ChainMap]] = [(doc, ChainMap())]
        while pending:
            value, around = pending.pop()
            if isinstance(value, list):
                pending.extend((item, around) for item in value)
            if not isinstance(value, dict):
                continue
            self._home[id(value)] = around
            inner = self._inner[id(value)] = _within(around, value)
            for name, entry in _table(value).items():
                self._everywhere.setdefault(name, []).append(entry)
                pending.append((entry, inner))
            if not _is_reference(value):
                pending.extend((value[key], inner) for key in _HOLDING_KEYS if key in value)

    def slots(self, flow: Dict[str, Any]) -> set:
        """Slot ids of the context steps placed in this flow."""
        return set(self.placed.get(id(flow), {}).values())

    def ids(self) -> set:
        """Every component ``id`` and every table name."""
        ids: set = set()
        for component in self.components:
            if isinstance(component.get("id"), str):
                ids.add(component["id"])
            ids.update(_table(component))
        return ids

    def _named(self, entry: Any, scope: ChainMap, owner: str) -> Optional[Dict[str, Any]]:
        """The component ``entry``, written where ``scope`` holds, is or names."""
        seen: set = set()
        while _is_reference(entry):
            scope = self._home.get(id(entry), scope)
            name = _component_ref(entry)
            if name is None or name in seen:
                return None
            seen.add(name)
            if name in scope:
                entry = scope[name]
                continue
            kept = self._everywhere.get(name, [])
            if len(kept) != 1:
                if kept:
                    self.unresolved.append((owner, name))
                return None
            entry = kept[0]
        return entry if isinstance(entry, dict) else None

    def _scope_in(self, component: Dict[str, Any]) -> ChainMap:
        """The tables a name written in this component is looked up in."""
        return self._inner[id(component)]

    def _enter(self, component: Dict[str, Any]) -> ChainMap:
        self._seen.add(id(component))
        self.components.append(component)
        return self._scope_in(component)

    def _flow(self, flow: Dict[str, Any], owner: str) -> None:
        if isinstance(flow.get("id"), str):
            owner = flow["id"]
        self.flows.append(flow)
        scope = self._enter(flow)
        for entry in [*_table(flow).values(), *_listed(flow)]:
            component = self._named(entry, scope, owner)
            if component is None:
                continue
            slot = _marker_slot(component)
            if slot is not None:
                self.placed.setdefault(id(flow), {})[id(component)] = slot
                if id(component) not in self.subflows:
                    self.subflows[id(component)] = self._named(
                        component.get("subflow"), self._scope_in(component), owner
                    )
                    self.steps.append((component, slot, owner))
            self._hold(component, scope, owner, flow)
        self._children(flow, scope, owner)

    def _hold(
        self, value: Any, scope: ChainMap, owner: str, holder: Dict[str, Any]
    ) -> None:
        if isinstance(value, list):
            for item in value:
                self._hold(item, scope, owner, holder)
            return
        component = self._named(value, scope, owner)
        if component is None:
            # The document's own flow stands in no table; a node can name it.
            root = self.flows[0]
            name = _component_ref(value) if _is_reference(value) else None
            if name is not None and name == root.get("id"):
                self.referrers.setdefault(id(root), []).append(holder)
            return
        if _is_reference(value) and _is_flow(component):
            self.referrers.setdefault(id(component), []).append(holder)
        if id(component) in self._seen:
            return
        if _is_flow(component):
            self._flow(component, owner)
            return
        scope = self._enter(component)
        for entry in _table(component).values():
            self._hold(entry, scope, owner, component)
        self._children(component, scope, owner)

    def _children(self, component: Dict[str, Any], scope: ChainMap, owner: str) -> None:
        for key in _HOLDING_KEYS:
            if component.get(key) is not None:
                self._hold(component[key], scope, owner, component)


def _in_table_form(doc: Dict[str, Any], label: str) -> Dict[str, Any]:
    """``doc`` with every node that a flow writes in full in ``nodes`` kept in the
    flow's table and named from there, and every edge it keeps in the table
    written in its list. The runtime reads either form, and the wiring below
    reads this one. ``doc`` itself when every flow is written so already.
    """

    def full(value: Any) -> bool:
        return isinstance(value, dict) and not _is_reference(value) and isinstance(value.get("id"), str)

    def other(flow: Dict[str, Any]) -> bool:
        table = _table(flow)
        edges = [
            edge
            for key in ("control_flow_connections", "data_flow_connections")
            for edge in (flow.get(key) if isinstance(flow.get(key), list) else [])
        ]
        return any(full(node) for node in _listed(flow)) or any(
            _is_reference(edge) and _component_ref(edge) in table for edge in edges
        )

    if not any(other(flow) for flow in _FlowIndex(doc).flows):
        return doc
    doc = copy.deepcopy(doc)
    for flow in _FlowIndex(doc).flows:
        if not other(flow):
            continue
        table = flow.setdefault("$referenced_components", {})
        nodes = _listed(flow)
        for position, node in enumerate(nodes):
            if not full(node):
                continue
            if table.setdefault(node["id"], node) != node:
                raise ContextInjectionError(
                    f"{label}: flow {flow.get('id')!r} writes node {node['id']!r} in its nodes and "
                    "keeps another component under that name"
                )
            nodes[position] = {"$component_ref": node["id"]}
        start = flow.get("start_node")
        if full(start) and table.get(start["id"]) == start:
            flow["start_node"] = {"$component_ref": start["id"]}
        for key in ("control_flow_connections", "data_flow_connections"):
            edges = flow.get(key)
            if not isinstance(edges, list):
                continue
            for position, edge in enumerate(edges):
                if _is_reference(edge) and _component_ref(edge) in table:
                    edge = edges[position] = table.pop(_component_ref(edge))
                if not isinstance(edge, dict):
                    continue
                for end in ("from_node", "to_node", "source_node", "destination_node"):
                    node = edge.get(end)
                    if full(node) and table.get(node["id"]) == node:
                        edge[end] = {"$component_ref": node["id"]}
    return doc


def _refuse_unresolved_names(index: _FlowIndex, label: str) -> None:
    for flow_id, name in index.unresolved:
        raise ContextInjectionError(
            f"{label}: flow {flow_id!r} names component {name!r}, which several flows hold "
            "and neither it nor a flow above. Keep a component in the table of the flow that names "
            "it, or of a flow above."
        )


def _refuse_stray_markers(index: _FlowIndex, label: str) -> None:
    """A context marker stands on a placed context step and on no other
    component: there one reader could take it for a step and another not.
    """
    steps = {id(step) for step, _slot, _owner in index.steps}
    for component in index.components:
        slot_id = _purpose_slot(component)
        if slot_id is not None and id(component) not in steps:
            raise ContextInjectionError(
                f"{label}: node {component.get('id')!r} carries the context marker of slot "
                f"{slot_id!r} and is no context step. The marker stands only on a "
                "FlowNode that a flow holds or lists in its nodes."
            )


def _find_declaration_carriers(
    index: _FlowIndex,
) -> List[Tuple[Dict[str, Any], Any]]:
    """(flow, raw contextSlots) pairs, root document included.

    A carrier is a flow whose OWN metadata.cinatra carries a PRESENT (non-null)
    contextSlots value. Validation happens at the caller so absent/null stays a
    no-op while present-but-malformed fails the mount.
    """
    carriers: List[Tuple[Dict[str, Any], Any]] = []
    for flow in index.flows:
        cin = _metadata_cinatra(flow)
        if cin is not None and cin.get("contextSlots") is not None:
            carriers.append((flow, cin["contextSlots"]))
    return carriers


def _resolve_owner_package(
    index: _FlowIndex, definition: Dict[str, Any], def_label: str
) -> str:
    """The package owning ``definition``'s slots.

    Sources, cross-checked (Codex round-0, decision 4): the definition's own
    metadata.cinatra.packageName, and the packageName of every component that
    holds the definition by name (``_FlowIndex.referrers``).
    Disagreement, absence, or ambiguity → mount error.
    """
    candidates: set = set()
    cin = _metadata_cinatra(definition)
    own = cin.get("packageName") if cin else None
    if isinstance(own, str) and own:
        candidates.add(own)

    for referrer in index.referrers.get(id(definition), []):
        cin = _metadata_cinatra(referrer)
        pkg = cin.get("packageName") if cin else None
        if isinstance(pkg, str) and pkg:
            candidates.add(pkg)

    if not candidates:
        raise ContextInjectionError(
            f"{def_label}: cannot determine the owner package for declared "
            "contextSlots (no metadata.cinatra.packageName on the definition "
            "and no package-named FlowNode references it)"
        )
    if len(candidates) > 1:
        raise ContextInjectionError(
            f"{def_label}: ambiguous owner package for declared contextSlots: "
            f"{sorted(candidates)}"
        )
    return next(iter(candidates))


# ---------------------------------------------------------------------------
# Graph surgery.
# ---------------------------------------------------------------------------


def _component_ref(value: Any) -> Optional[str]:
    if isinstance(value, dict):
        ref = value.get("$component_ref")
        return ref if isinstance(ref, str) else None
    return value if isinstance(value, str) else None


def _ensure_input(
    definition: Dict[str, Any],
    start_def: Dict[str, Any],
    title: str,
    default: Optional[str],
    def_label: str,
) -> None:
    """Ensure ``title`` exists on the definition + StartNode input schemas.

    Reuse a compatible existing input untouched; ADD a missing one (string,
    hidden, with ``default``); FAIL on an incompatible existing definition
    (non-string type, or — for the injector-owned slot-parameter inputs where
    ``default`` is not None — a diverging default).
    """
    for inputs_owner in (definition, start_def):
        inputs = inputs_owner.setdefault("inputs", [])
        if not isinstance(inputs, list):
            raise ContextInjectionError(
                f"{def_label}: 'inputs' is not an array"
            )
        existing = None
        for entry in inputs:
            if isinstance(entry, dict) and entry.get("title") == title:
                existing = entry
                break
        if existing is not None:
            if existing.get("type") != "string":
                raise ContextInjectionError(
                    f"{def_label}: existing input '{title}' has "
                    f"type {existing.get('type')!r}; the injected context "
                    "subflow requires a string"
                )
            if default is not None and existing.get("default") != default:
                raise ContextInjectionError(
                    f"{def_label}: existing input '{title}' has "
                    f"default {existing.get('default')!r}, expected {default!r}"
                )
            continue
        new_entry: Dict[str, Any] = {"title": title, "type": "string"}
        if default is not None:
            new_entry["default"] = default
        else:
            new_entry["default"] = ""
        inputs.append(new_entry)
    # Mark hidden on the StartNode metadata (create the path as needed).
    meta = start_def.setdefault("metadata", {})
    cin = meta.setdefault("cinatra", {}) if isinstance(meta, dict) else None
    if isinstance(cin, dict):
        hidden = cin.setdefault("hidden", [])
        if isinstance(hidden, list) and title not in hidden:
            hidden.append(title)


def _consumer_edges_for_slot(
    definition: Dict[str, Any],
    slot_id: str,
    single_slot: bool,
    injected_ids: set,
    def_label: str,
    source_node_id: Optional[str] = None,
    source_output: Optional[str] = None,
    edge_prefix: str = "context",
) -> List[Dict[str, Any]]:
    """DataFlowEdges wiring the injected FlowNode's contextSlotBindings output
    into consumer inputs.

    A consumer is an EXECUTABLE component referenced from the definition's
    ``nodes`` list (never an inert nested definition) declaring an input
    titled ``contextSlotBindings`` (bare — allowed only when the definition
    declares exactly one slot) or ``<slotId>ContextSlotBindings`` (always).
    Zero consumers for a declared slot is a mount error; so is a component
    exposing both the bare and the qualified name, or an existing edge
    already feeding the target input.
    """
    refs = definition.get("$referenced_components")
    nodes = definition.get("nodes")
    if not isinstance(refs, dict) or not isinstance(nodes, list):
        raise ContextInjectionError(
            f"{def_label}: unsupported definition shape (expected "
            "$referenced_components object + nodes array)"
        )
    node_ids = {
        r for r in (_component_ref(entry) for entry in nodes) if r is not None
    }
    qualified = f"{slot_id}ContextSlotBindings"

    existing_targets = set()
    dfc = definition.get("data_flow_connections")
    if isinstance(dfc, list):
        for edge in dfc:
            if isinstance(edge, dict):
                dst = _component_ref(edge.get("destination_node"))
                dst_input = edge.get("destination_input")
                if isinstance(dst, str) and isinstance(dst_input, str):
                    existing_targets.add((dst, dst_input))

    edges: List[Dict[str, Any]] = []
    for comp_id, comp in refs.items():
        if comp_id in injected_ids or comp_id not in node_ids:
            continue
        if not isinstance(comp, dict):
            continue
        if _is_flow_definition(comp) and comp.get("component_type") in _FLOW_KINDS:
            continue  # inert nested definition, not an executable node
        inputs = comp.get("inputs")
        if not isinstance(inputs, list):
            continue
        titles = {
            e.get("title")
            for e in inputs
            if isinstance(e, dict) and isinstance(e.get("title"), str)
        }
        has_bare = "contextSlotBindings" in titles
        has_qualified = qualified in titles
        if has_bare and has_qualified:
            raise ContextInjectionError(
                f"{def_label}: component '{comp_id}' declares BOTH "
                f"'contextSlotBindings' and '{qualified}' — ambiguous"
            )
        target_input: Optional[str] = None
        if has_qualified:
            target_input = qualified
        elif has_bare:
            if not single_slot:
                raise ContextInjectionError(
                    f"{def_label}: component '{comp_id}' declares the bare "
                    "'contextSlotBindings' input but the definition declares "
                    "multiple context slots — use "
                    "'<slotId>ContextSlotBindings'"
                )
            target_input = "contextSlotBindings"
        if target_input is None:
            continue
        if (comp_id, target_input) in existing_targets:
            raise ContextInjectionError(
                f"{def_label}: input '{target_input}' on component "
                f"'{comp_id}' already has a data-flow edge — refusing to "
                "double-wire"
            )
        edges.append(
            {
                "component_type": "DataFlowEdge",
                "name": f"{edge_prefix}_{slot_id}_bindings_to_{comp_id}",
                "source_node": {
                    "$component_ref": source_node_id
                    if source_node_id is not None
                    else f"context_{slot_id}"
                },
                "source_output": source_output
                if source_output is not None
                else "contextSlotBindings",
                "destination_node": {"$component_ref": comp_id},
                "destination_input": target_input,
            }
        )
    if not edges:
        accepted = (
            "'contextSlotBindings'"
            if single_slot
            else f"'{qualified}' (multi-slot definition)"
        )
        raise ContextInjectionError(
            f"{def_label}: declared context slot '{slot_id}' has no consumer "
            f"— no executable node declares a {accepted} input"
        )
    return edges


def _satisfied_child_slots(
    index: _FlowIndex, label: str
) -> Dict[int, set]:
    """Which slots of which definitions a parent already answers.

    Keyed by ``id(definition)`` of the CHILD definition, holding the child slot
    ids some parent's line satisfies. A child slot in here gets NO injected
    subflow — that is the whole point of item 0.29: "the runtime resolves the
    parent's pick once and hands it down, and the child's pause never fires".

    A line that names a package no embedded definition owns, or a slot that
    package does not declare, is a MOUNT ERROR rather than a silent no-op: the
    declaration exists to remove a pause, and a line that removes nothing is a
    promise the composite makes and does not keep. (The same conflicts refuse
    the install; this is the loader's own fail-closed backstop for a document
    that reached a mount anyway.)
    """
    satisfied: Dict[int, set] = {}
    carriers = _find_declaration_carriers(index)
    # Every carrier's own package + slots, so a line can be resolved to one.
    owned: List[Tuple[Dict[str, Any], str, set]] = []
    for definition, raw in carriers:
        def_id = definition.get("id")
        def_label = (
            f"{label}: definition '{def_id}'"
            if isinstance(def_id, str)
            else f"{label}: root flow"
        )
        slots = _validate_declared_slots(raw, def_label)
        if not slots:
            continue
        cin = _metadata_cinatra(definition) or {}
        pkg = cin.get("packageName")
        owned.append(
            (
                definition,
                pkg if isinstance(pkg, str) and pkg else "",
                {s["slotId"] for s in slots},
            )
        )

    own_slot_ids = {id(definition): slot_ids for definition, _pkg, slot_ids in owned}

    for definition, _raw in carriers:
        def_id = definition.get("id")
        def_label = (
            f"{label}: definition '{def_id}'"
            if isinstance(def_id, str)
            else f"{label}: root flow"
        )
        for line in _read_parent_satisfied_lines(definition, def_label):
            child_pkg = line["childPackage"]
            child_slot = line["childSlotId"]
            # THE PARENT MUST OWN THE SLOT IT SATISFIES WITH. Without this the
            # line removes the child's pause and then hands down from a node
            # that was never injected — a child left silently without the value
            # it declares. A line naming a slot the parent does not declare is
            # therefore a mount error, exactly as an unresolvable child is.
            parent_slot = line["parentSlotId"]
            if parent_slot not in own_slot_ids.get(id(definition), set()):
                raise ContextInjectionError(
                    f"{def_label}: parent-satisfied line names parent slot "
                    f"{parent_slot!r}, which this agent does not declare in "
                    "its own contextSlots"
                )
            targets = [
                candidate
                for candidate, pkg, slot_ids in owned
                if candidate is not definition and pkg == child_pkg and child_slot in slot_ids
            ]
            if not targets:
                raise ContextInjectionError(
                    f"{def_label}: parent-satisfied line for {child_pkg} slot "
                    f"{child_slot!r} names no embedded agent in this document "
                    "that declares it"
                )
            if len(targets) > 1:
                # The same sentence as the install gate's.
                raise ContextInjectionError(
                    f"{def_label}: parent-satisfied line: {len(targets)} different embedded agents "
                    f'declare {child_pkg} slot "{child_slot}", so the line does not say which one '
                    "receives the pick. Embed one of them."
                )
            satisfied.setdefault(id(targets[0]), set()).add(child_slot)
    return satisfied


def _hand_down_to_child(
    index: _FlowIndex,
    definition: Dict[str, Any],
    child_definition: Dict[str, Any],
    line: Dict[str, Any],
    def_label: str,
) -> List[Dict[str, Any]]:
    """Wire the parent's resolved pick into ONE embedded agent's slot, at every
    node of this definition that runs that agent.

    The parent's injected context node already produced the FINALIZED selection
    for its own slot — the pinned references the context-selection road settled
    server-side. This threads that exact value, verbatim, into the child's
    subflow node, and the child's own StartNode feeds it to the child's
    consumers. Nothing is re-resolved, so nothing can be re-picked, and the
    child never reaches a pause because no pausing subflow was put in front of
    it.
    """
    child_slot = line["childSlotId"]
    refs = definition.get("$referenced_components")
    nodes = definition.get("nodes")
    if not isinstance(refs, dict) or not isinstance(nodes, list):
        raise ContextInjectionError(
            f"{def_label}: unsupported definition shape (expected "
            "$referenced_components object + nodes array)"
        )
    # Each node of this flow that runs the agent, by name or with the agent written
    # in it, and wherever the node is kept.
    found: Dict[str, None] = {}
    scope = index._scope_in(definition)
    for entry in nodes:
        node = index._named(entry, scope, "")
        # A context step, injected or placed, runs no embedded agent.
        if node is None or _marker_slot(node) is not None or node.get("subflow") is None:
            continue
        if index._named(node["subflow"], index._scope_in(node), "") is child_definition:
            found[_component_ref(entry)] = None
    holders = list(found)
    if not holders:
        raise ContextInjectionError(
            f"{def_label}: parent-satisfied line for {line['childPackage']} "
            f"slot {child_slot!r} resolves no node running that agent — there is "
            "none to hand a pick down to"
        )
    destination_input = f"{child_slot}ContextSlotBindings"
    existing = definition.get("data_flow_connections")
    edges: List[Dict[str, Any]] = []
    # One agent run by several nodes declares one input, so each of them is fed.
    for holder in holders:
        edge_name = f"parent_satisfied_{child_slot}_to_{holder}"
        # THE SAME REFUSAL THE CONSUMER EDGES TAKE: an input that already has a
        # source would end up fed by both the author's own wiring and the
        # finalized selection, and which one the runtime keeps is not something a
        # mount may leave open. A duplicate generated edge name is the same fault
        # twice.
        for edge in existing if isinstance(existing, list) else []:
            if not isinstance(edge, dict):
                continue
            if (
                _component_ref(edge.get("destination_node")) == holder
                and edge.get("destination_input") == destination_input
            ):
                raise ContextInjectionError(
                    f"{def_label}: input '{destination_input}' on component "
                    f"'{holder}' already has a data-flow edge — refusing to "
                    "hand the parent's pick down over existing wiring"
                )
            if edge.get("name") == edge_name:
                raise ContextInjectionError(
                    f"{def_label}: data-flow edge '{edge_name}' already exists "
                    "— refusing to hand the same pick down twice"
                )
        edges.append(
            {
                "component_type": "DataFlowEdge",
                "name": edge_name,
                "source_node": {"$component_ref": f"context_{line['parentSlotId']}"},
                "source_output": "contextSlotBindings",
                "destination_node": {"$component_ref": holder},
                "destination_input": destination_input,
            }
        )
    return edges


def _receive_in_child(
    child_definition: Dict[str, Any],
    child_slot: str,
    single_slot: bool,
    def_label: str,
) -> None:
    """Give the embedded agent an input for the pick, and feed its consumers.

    The child declares the slot; it simply no longer resolves it. So its own
    definition + StartNode gain the input the parent fills, and the edges its
    injected subflow would have drawn are drawn from the StartNode instead —
    the consumers are unchanged and never learn where the pick came from.
    """
    refs = child_definition.get("$referenced_components")
    start_ref = _component_ref(child_definition.get("start_node"))
    if not isinstance(refs, dict) or not isinstance(start_ref, str):
        raise ContextInjectionError(
            f"{def_label}: unsupported definition shape for a parent-satisfied "
            "slot (need $referenced_components/start_node)"
        )
    start_def = refs.get(start_ref)
    if not isinstance(start_def, dict):
        raise ContextInjectionError(
            f"{def_label}: start node '{start_ref}' is not defined in "
            "$referenced_components"
        )
    title = f"{child_slot}ContextSlotBindings"
    _ensure_input(child_definition, start_def, title, None, def_label)
    dfc = child_definition.setdefault("data_flow_connections", [])
    if not isinstance(dfc, list):
        raise ContextInjectionError(
            f"{def_label}: data_flow_connections is not an array"
        )
    dfc.extend(
        _consumer_edges_for_slot(
            child_definition,
            child_slot,
            single_slot,
            # The StartNode now DECLARES this input because it is the source of
            # the hand-down; excluded so it can never be discovered as its own
            # consumer. A self-edge would satisfy the "has a consumer" check
            # while no work node received the pick.
            {start_ref},
            def_label,
            source_node_id=start_ref,
            source_output=title,
            edge_prefix="parent_satisfied",
        )
    )


def _inject_into_definition(
    index: _FlowIndex,
    definition: Dict[str, Any],
    slots: List[Dict[str, Any]],
    all_ids: set,
    satisfied_slots: Optional[set],
    hand_down: Optional[List[Tuple[Dict[str, Any], Dict[str, Any]]]],
    marker_slots: set,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Inject every not-yet-carried declared slot into one Flow definition.

    ``satisfied_slots`` are this definition's OWN slots a parent already answers
    (item 0.29): they are skipped here — no subflow, and therefore no pause —
    and are fed from this definition's StartNode instead, which the parent
    fills. ``hand_down`` are this definition's own lines, as (line, child
    definition) pairs, wired from the injected parent node into the node that
    runs the child.

    Returns ``(report entries, injected steps)``. An injected step is one slot
    this call added a subflow for: its ``slot``, the ``packageName`` it asks as
    and the ``calls`` (ids of its API steps). Mutates ``definition`` (a deep copy
    owned by the caller) and updates ``all_ids`` with the injected ids.
    """
    def_id = definition.get("id")
    def_label = f"definition '{def_id}'" if isinstance(def_id, str) else "root flow"

    satisfied = satisfied_slots or set()
    single_slot = len(slots) == 1
    # THE CHILD'S PAUSE NEVER FIRES: a slot a parent satisfies is received, not
    # resolved, so nothing pausing is put in front of it.
    for slot in slots:
        if slot["slotId"] in satisfied and slot["slotId"] not in marker_slots:
            _receive_in_child(definition, slot["slotId"], single_slot, def_label)
    pending = [
        s
        for s in slots
        if s["slotId"] not in marker_slots and s["slotId"] not in satisfied
    ]
    # THE HAND-DOWN'S SOURCE MUST EXIST. `_hand_down_to_child` draws its edge
    # from `context_<parentSlotId>`, the node injected for that slot below. A
    # slot that is already carried by the author's own wiring, or that a
    # grandparent satisfies, is NOT injected — so the edge would name a node
    # this document does not contain, and the child would lose its pause and
    # receive nothing. Fail closed instead: the declaration promised the child a
    # value and this document cannot deliver it.
    pending_ids = {
        s["slotId"]
        for s in slots
        if s["slotId"] not in marker_slots and s["slotId"] not in satisfied
    }
    for line, _child_definition in hand_down or []:
        if line["parentSlotId"] not in pending_ids:
            raise ContextInjectionError(
                f"{def_label}: parent-satisfied line hands down from slot "
                f"{line['parentSlotId']!r}, which this agent does not resolve "
                "itself (it is already carried, or is itself satisfied by a "
                "parent) — there is no resolved pick to hand down"
            )

    if not pending:
        return [], []

    owner_package = _resolve_owner_package(index, definition, def_label)

    refs = definition.get("$referenced_components")
    nodes = definition.get("nodes")
    cfc = definition.get("control_flow_connections")
    start_ref = _component_ref(definition.get("start_node"))
    if (
        not isinstance(refs, dict)
        or not isinstance(nodes, list)
        or not isinstance(cfc, list)
        or not isinstance(start_ref, str)
    ):
        raise ContextInjectionError(
            f"{def_label}: unsupported definition shape for context-subflow "
            "injection (need $referenced_components/nodes/"
            "control_flow_connections/start_node)"
        )
    start_def = refs.get(start_ref)
    if not isinstance(start_def, dict):
        raise ContextInjectionError(
            f"{def_label}: start node '{start_ref}' is not defined in "
            "$referenced_components"
        )
    dfc = definition.setdefault("data_flow_connections", [])
    if not isinstance(dfc, list):
        raise ContextInjectionError(
            f"{def_label}: data_flow_connections is not an array"
        )

    original_start_edges = [
        e
        for e in cfc
        if isinstance(e, dict) and _component_ref(e.get("from_node")) == start_ref
    ]
    if not original_start_edges:
        raise ContextInjectionError(
            f"{def_label}: start node '{start_ref}' has no outgoing control "
            "edges — nowhere to splice the context subflow"
        )

    # Collision check across the WHOLE document for every id we will add.
    injected_ids: set = set()
    for slot in pending:
        for new_id in _injected_component_ids(slot["slotId"]):
            if new_id in all_ids or new_id in injected_ids:
                raise ContextInjectionError(
                    f"{def_label}: injected component id '{new_id}' collides "
                    "with an existing id in the document"
                )
            injected_ids.add(new_id)

    report: List[Dict[str, Any]] = []
    injected: List[Dict[str, Any]] = []
    consumer_edges: List[Dict[str, Any]] = []
    prev_node_id = start_ref
    for slot in pending:
        slot_id = slot["slotId"]
        subflow_def = build_context_subflow(slot_id)
        flow_node = build_context_flow_node(slot_id)
        node_id = flow_node["id"]  # context_<slotId>

        refs[subflow_def["id"]] = subflow_def
        refs[node_id] = flow_node
        nodes.append({"$component_ref": node_id})
        inner = subflow_def["$referenced_components"].values()
        injected.append(
            {
                "slot": slot,
                "packageName": owner_package,
                "calls": [n["id"] for n in inner if n.get("component_type") == "ApiNode"],
            }
        )

        # Chain: start → ctx1 → … → ctxN (original successors retargeted below).
        cfc.append(
            {
                "component_type": "ControlFlowEdge",
                "name": f"{node_id}_entry",
                "from_node": {"$component_ref": prev_node_id},
                "to_node": {"$component_ref": node_id},
            }
        )
        prev_node_id = node_id

        # Hidden inputs feeding the subflow (hand-format parity).
        _ensure_input(definition, start_def, "cinatra_run_id", None, def_label)
        _ensure_input(definition, start_def, "projectId", None, def_label)
        _ensure_input(
            definition,
            start_def,
            f"{slot_id}ParentPackageName",
            owner_package,
            def_label,
        )
        _ensure_input(definition, start_def, f"{slot_id}SlotId", slot_id, def_label)

        for source_output, destination_input in (
            ("cinatra_run_id", "parentRunId"),
            (f"{slot_id}ParentPackageName", "parentPackageName"),
            (f"{slot_id}SlotId", "slotId"),
            ("projectId", "projectId"),
        ):
            dfc.append(
                {
                    "component_type": "DataFlowEdge",
                    "name": f"{node_id}_dfe_{destination_input}",
                    "source_node": {"$component_ref": start_ref},
                    "source_output": source_output,
                    "destination_node": {"$component_ref": node_id},
                    "destination_input": destination_input,
                }
            )

        consumer_edges.extend(
            _consumer_edges_for_slot(
                definition, slot_id, single_slot, injected_ids, def_label
            )
        )
        report.append(
            {
                "slot": slot_id,
                "definition": def_id if isinstance(def_id, str) else "<root>",
                "packageName": owner_package,
                "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
            }
        )

    # Retarget the original start successors to run AFTER the last injected
    # context node (all other edge attributes preserved).
    for edge in original_start_edges:
        edge["from_node"] = {"$component_ref": prev_node_id}

    dfc.extend(consumer_edges)
    # THE PARENT HANDS ITS PICK DOWN (item 0.29). Drawn after the injection, so
    # the source node it names exists.
    for line, child_definition in hand_down or []:
        dfc.extend(_hand_down_to_child(index, definition, child_definition, line, def_label))
        report.append(
            {
                "slot": line["parentSlotId"],
                "definition": def_id if isinstance(def_id, str) else "<root>",
                "packageName": owner_package,
                "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
                "satisfies": {
                    "childPackage": line["childPackage"],
                    "childSlotId": line["childSlotId"],
                },
            }
        )
    all_ids.update(injected_ids)
    return report, injected


# ---------------------------------------------------------------------------
# cinatra#3685 — the allocation token filled into author-placed subflows.
# ---------------------------------------------------------------------------

_ALLOCATION_TOKEN = "allocationToken"
_RESOLVE_ROUTE = "/api/context-resolve"
_FINALIZE_ROUTE = "/api/context-finalize"


def _template_token_plumbing() -> Dict[str, Any]:
    """The template's own allocationToken pieces (read, never re-typed)."""
    subflow = _load_template()["subflow"]
    nodes = [
        n for n in subflow["$referenced_components"].values() if isinstance(n, dict)
    ]
    resolve = next(n for n in nodes if str(n.get("url", "")).endswith(_RESOLVE_ROUTE))
    finalize = next(
        n for n in nodes if str(n.get("url", "")).endswith(_FINALIZE_ROUTE)
    )
    return {
        "output": next(
            o for o in resolve["outputs"] if o.get("title") == _ALLOCATION_TOKEN
        ),
        "input": next(
            i for i in finalize["inputs"] if i.get("title") == _ALLOCATION_TOKEN
        ),
        "value": finalize["data"][_ALLOCATION_TOKEN],
        "edge": next(
            e
            for e in subflow["data_flow_connections"]
            if e.get("source_output") == _ALLOCATION_TOKEN
        ),
    }


def _refuse_placed_steps(definition: Dict[str, Any], placed: Dict[int, Dict[int, str]]) -> None:
    """An embedded agent that declares slots places no context step itself: the
    loader signs no slot record for such a step.
    """
    for slot_id in placed.get(id(definition), {}).values():
        raise ContextInjectionError(
            f"definition {definition.get('id')!r} declares context slots and places a "
            f"context step for slot {slot_id!r}. An embedded agent that declares slots "
            "places no context step: the loader adds one for each slot. Remove that step "
            "from the agent's nodes and components. To hand a pick down, the flow above "
            "declares a slot of its own and names it, with this agent's slot, in "
            "parentSatisfiedContextSlots."
        )


def _refuse_shared_slots(
    doc: Dict[str, Any],
    validated: List[Tuple[Dict[str, Any], List[Dict[str, Any]]]],
    satisfied: Dict[int, set],
    placed: Dict[int, Dict[int, str]],
    label: str,
) -> None:
    """A run stores one answer per slot id, whichever agent asked. So a step the
    loader adds to an embedded agent shares its slot id with no other context
    step. Two added steps of one slot id already collide by their component ids.
    """
    asked = {slot_id for listed in placed.values() for slot_id in listed.values()}
    for definition, slots in validated:
        if definition is doc:
            continue
        for slot in slots:
            slot_id = slot["slotId"]
            if slot_id in asked and slot_id not in satisfied.get(id(definition), set()):
                raise ContextInjectionError(
                    f"{label}: definition {definition.get('id')!r} declares context slot "
                    f"{slot_id!r}, and another context step of this flow asks for that slot "
                    "id. The run would store both answers as one."
                )


def _slot_records(injected: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """API step id -> slot record, for the steps ``_inject_into_definition`` added
    to one embedded agent. All its records share the one ordered slot list.
    """
    records: Dict[str, Dict[str, Any]] = {}
    slots = [step["slot"] for step in injected]
    for step in injected:
        record = {
            "packageName": step["packageName"],
            "slotId": step["slot"]["slotId"],
            "slots": slots,
        }
        records.update({call: record for call in step["calls"]})
    return records


def _plan_token_fill(
    index: _FlowIndex,
) -> List[Tuple[str, str, Dict[str, Any], List[Tuple[str, str]]]]:
    """What each marked subflow lacks: (slot, definition, subflow, gaps).

    A gap is (kind, node id) with kind output | input | data | edge. A subflow
    that cannot be read without guessing (its subflow is no flow or cannot
    be told apart, not exactly one resolve ApiNode, no finalize ApiNode, a
    non-list/non-dict field the fill would write into) is left untouched.
    """
    plans: List[Tuple[str, str, Dict[str, Any], List[Tuple[str, str]]]] = []
    seen: set = set()
    for marker, slot, owner in index.steps:
        subflow = index.subflows.get(id(marker))
        if subflow is None or subflow.get("component_type") not in _FLOW_KINDS:
            continue
        if id(subflow) in seen:
            continue
        seen.add(id(subflow))
        # Definition-local: the subflow's own components and inline nodes.
        local = [*_table(subflow).values(), *_listed(subflow)]
        api = [
            n
            for n in local
            if isinstance(n, dict)
            and n.get("component_type") == "ApiNode"
            and isinstance(n.get("url"), str)
            and isinstance(n.get("id"), str)
        ]
        resolves = [n for n in api if n["url"].endswith(_RESOLVE_ROUTE)]
        finalizes = [n for n in api if n["url"].endswith(_FINALIZE_ROUTE)]
        dfc = subflow.get("data_flow_connections")
        if len(resolves) != 1 or not finalizes or not isinstance(dfc, list):
            continue
        resolve = resolves[0]
        if not isinstance(resolve.get("outputs"), list) or not all(
            isinstance(f.get("inputs"), list) and isinstance(f.get("data"), dict)
            for f in finalizes
        ):
            continue
        gaps: List[Tuple[str, str]] = []
        if not any(
            isinstance(o, dict) and o.get("title") == _ALLOCATION_TOKEN
            for o in resolve["outputs"]
        ):
            gaps.append(("output", resolve["id"]))
        for finalize in finalizes:
            if not any(
                isinstance(i, dict) and i.get("title") == _ALLOCATION_TOKEN
                for i in finalize["inputs"]
            ):
                gaps.append(("input", finalize["id"]))
            if _ALLOCATION_TOKEN not in finalize["data"]:
                gaps.append(("data", finalize["id"]))
            if not any(
                isinstance(e, dict)
                and _component_ref(e.get("destination_node")) == finalize["id"]
                and e.get("destination_input") == _ALLOCATION_TOKEN
                for e in dfc
            ):
                gaps.append(("edge", finalize["id"]))
        if gaps:
            plans.append((slot, owner, subflow, gaps))
    return plans


def _fill_allocation_token_plumbing(
    doc: Dict[str, Any], index: _FlowIndex
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Fill the token plumbing a marked context subflow lacks.

    /api/context-finalize requires the allocationToken /api/context-resolve
    returned for the gate. An author-placed subflow written before the token
    existed neither declares it on its resolve step nor sends it, so the
    loader injects the token plumbing into a subflow that carries a marker but
    no token: the output declaration on the resolve step, and the
    allocationToken field wired from that output into every finalize body the
    subflow sends — each piece read from the template and added only where
    missing. Nothing else of the subflow moves. When nothing is missing the
    ORIGINAL ``doc`` is returned with an empty report; otherwise a deep copy.
    """
    if not _plan_token_fill(index):
        return doc, []
    filled = copy.deepcopy(doc)
    parts = _template_token_plumbing()
    report: List[Dict[str, Any]] = []
    for slot, owner, subflow, gaps in _plan_token_fill(_FlowIndex(filled)):
        by_id = {
            n["id"]: n
            for n in [*_table(subflow).values(), *_listed(subflow)]
            if isinstance(n, dict) and isinstance(n.get("id"), str)
        }
        resolve_id = next(
            n["id"]
            for n in by_id.values()
            if n.get("component_type") == "ApiNode"
            and str(n.get("url", "")).endswith(_RESOLVE_ROUTE)
        )
        for kind, node_id in gaps:
            node = by_id[node_id]
            if kind == "output":
                node["outputs"].append(copy.deepcopy(parts["output"]))
            elif kind == "input":
                node["inputs"].append(copy.deepcopy(parts["input"]))
            elif kind == "data":
                node["data"][_ALLOCATION_TOKEN] = parts["value"]
            else:
                edge = copy.deepcopy(parts["edge"])
                edge["source_node"] = {"$component_ref": resolve_id}
                edge["destination_node"] = {"$component_ref": node_id}
                # The real pyagentspec loader refuses a DataFlowEdge without a
                # name, so the added edge carries one. The template edge holds
                # the name the template's own rendering gives it, which is why
                # the copy is renamed here rather than kept: an added edge is
                # named after its own endpoints, so two added edges never share
                # a name and never carry the unrendered slot placeholder.
                edge["name"] = f"{resolve_id}_{_ALLOCATION_TOKEN}_to_{node_id}"
                subflow["data_flow_connections"].append(edge)
        report.append(
            {
                "slot": slot,
                "definition": owner,
                "templateVersion": CONTEXT_SUBFLOW_TEMPLATE_VERSION,
                "filled": [_ALLOCATION_TOKEN],
            }
        )
    return filled, report


# ---------------------------------------------------------------------------
# Entry point.
# ---------------------------------------------------------------------------


def inject_context_subflows(
    doc: Dict[str, Any], label: str, *, records: Optional[Dict[str, Dict[str, Any]]] = None
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Inject the canonical context subflow for every declared-but-not-carried
    slot in ``doc`` (the parsed, PRE-placeholder-substitution OAS).

    If supplied, ``records`` receives the slot record of each step injected into
    an embedded agent, by step id.
    Returns ``(document, report)``. When no slot needed injection and no
    marked subflow lacked the allocation token, the ORIGINAL ``doc`` object is
    returned untouched with an empty report — the caller keeps the raw-text
    mount path byte-identical. When injection or the token fill applies, the
    returned document is a deep copy; ``doc`` itself is never mutated. A fill
    reports one entry per filled subflow with ``"filled": ["allocationToken"]``.

    Raises ContextInjectionError on any malformed declaration or impossible
    injection (the caller records a per-agent mount failure).
    """
    if not isinstance(doc, dict):
        return doc, []

    # cinatra#3685 — fill the allocation token into marked subflows first;
    # the same object comes back when nothing was missing.
    given = doc
    source = doc = _in_table_form(doc, label)
    index = _FlowIndex(source)
    doc, fill_report = _fill_allocation_token_plumbing(source, index)
    if doc is not source:
        index = _FlowIndex(doc)
    # A name that cannot be told apart is refused whether or not a slot is
    # declared: what such a name holds would not be read at all.
    _refuse_unresolved_names(index, label)

    carriers = _find_declaration_carriers(index)
    validated: List[Tuple[Dict[str, Any], List[Dict[str, Any]]]] = []
    for definition, raw in carriers:
        def_id = definition.get("id")
        def_label = (
            f"{label}: definition '{def_id}'"
            if isinstance(def_id, str)
            else f"{label}: root flow"
        )
        slots = _validate_declared_slots(raw, def_label)
        if slots:
            validated.append((definition, slots))
    if not validated:
        return (doc if fill_report else given), fill_report

    # THE SATISFACTION MAP (item 0.29), resolved on the ORIGINAL document and
    # validated there, so a malformed or unkeepable declaration fails the mount
    # before anything is copied.
    satisfied_by_definition = _satisfied_child_slots(index, label)
    _refuse_stray_markers(index, label)
    placed = index.placed
    for definition, _ in validated:
        if definition is not doc:
            _refuse_placed_steps(definition, placed)
    _refuse_shared_slots(doc, validated, satisfied_by_definition, placed, label)
    declares_hand_down = any(
        _read_parent_satisfied_lines(definition, label) for definition, _ in carriers
    )

    # Anything to actually inject? (Definition-local marker check on the
    # ORIGINAL doc so a fully-legacy spec never pays the deepcopy.)
    needs_injection = any(
        any(
            s["slotId"] not in index.slots(definition)
            for s in slots
        )
        for definition, slots in validated
    )
    if not needs_injection and not declares_hand_down:
        return (doc if fill_report else given), fill_report

    composed = copy.deepcopy(doc) if doc is source else doc
    composed_index = index if composed is doc else _FlowIndex(composed)
    # Re-find carriers on the copy (same traversal order — deterministic).
    copy_carriers = _find_declaration_carriers(composed_index)
    # The satisfaction map is keyed by identity, so it is re-resolved on the
    # copy the surgery mutates.
    copy_satisfied = _satisfied_child_slots(composed_index, label)
    all_ids = composed_index.ids()
    # Which definition each line's child IS, on the copy — resolved once, by the
    # same rule the map above used.
    copy_owned = []
    for definition, raw in copy_carriers:
        def_id = definition.get("id")
        def_label = (
            f"{label}: definition '{def_id}'"
            if isinstance(def_id, str)
            else f"{label}: root flow"
        )
        slots = _validate_declared_slots(raw, def_label)
        if not slots:
            continue
        cin = _metadata_cinatra(definition) or {}
        pkg = cin.get("packageName")
        copy_owned.append(
            (
                definition,
                pkg if isinstance(pkg, str) and pkg else "",
                {s["slotId"] for s in slots},
            )
        )

    report: List[Dict[str, Any]] = []
    for definition, raw in copy_carriers:
        def_id = definition.get("id")
        def_label = (
            f"{label}: definition '{def_id}'"
            if isinstance(def_id, str)
            else f"{label}: root flow"
        )
        slots = _validate_declared_slots(raw, def_label)
        if not slots:
            continue
        hand_down: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
        for line in _read_parent_satisfied_lines(definition, def_label):
            for candidate, pkg, slot_ids in copy_owned:
                if candidate is definition or pkg != line["childPackage"]:
                    continue
                if line["childSlotId"] in slot_ids:
                    hand_down.append((line, candidate))
                    break
        satisfied = copy_satisfied.get(id(definition), set())
        entries, injected = _inject_into_definition(
            composed_index, definition, slots, all_ids, satisfied, hand_down,
            composed_index.slots(definition),
        )
        report.extend(entries)
        if definition is not composed and records is not None:
            records.update(_slot_records(injected))
    return composed, fill_report + report
