import { PASSTHROUGH_TOOL_CLASSIFICATIONS } from "@/lib/authz/inventory-augment";
import type { ArtifactProducers } from "@/lib/lifecycle/lifecycle-policy";
import { componentRefId, isArtifactFilingTool, isHostPassthroughUrl, resolveHeldComponent } from "./artifact-binding";

export function targetsLlmBridge(url: unknown): boolean {
  return typeof url === "string" && url.endsWith("/api/llm-bridge");
}

type Component = Record<string, unknown>;
function object(value: unknown): Component {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Component : {};
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
const reads = new Set([
  "StartNode", "EndNode", "FlowNode", "BranchingNode", "PluginTemplateNode",
  "PluginExtractNode", "PluginRegexNode", "OutputMessageNode",
]);

function role(node: Component): "model" | "read" | "file" | "tool" | "blocked" {
  const kind = node.component_type;
  if (kind === "AgentNode" || kind === "LlmNode") return "model";
  if (kind !== "ApiNode") return typeof kind === "string" && reads.has(kind) ? "read" : "blocked";
  if (node.url === "{{CINATRA_BASE_URL}}/api/llm-bridge") return "model";
  if (!isHostPassthroughUrl(node.url)) return "blocked";
  try {
    const tool = object(typeof node.data === "string" ? JSON.parse(node.data) : node.data).tool;
    if (isArtifactFilingTool(tool)) return "file";
    if (typeof tool === "string" && tool.trim()) {
      return Object.hasOwn(PASSTHROUGH_TOOL_CLASSIFICATIONS, tool) &&
        PASSTHROUGH_TOOL_CLASSIFICATIONS[tool].action === "read" ? "read" : "tool";
    }
  } catch {
    // An unreadable payload cannot establish a read.
  }
  return "blocked";
}

function interacts(node: Component, leaf: Component): boolean {
  const kind = node.component_type;
  const meta = object(object(node.metadata).cinatra);
  const defaults = object(object(leaf.metadata).cinatra);
  return meta.publishes === true ||
    // On a whole agent or flow the flag asks a person inside it. On a single model call it says that the
    // result is to be approved by a later step, and the call itself waits for nobody (as the loader reads it).
    ((kind === "AgentNode" || kind === "FlowNode") && (meta.requiresApproval ?? defaults.requiresApproval) === true) ||
    (kind === "AgentNode" && (meta.hitlOwnedBy ?? defaults.hitlOwnedBy) === "childAgent") ||
    (kind === "FlowNode" && list(meta.gateSteps).length > 0);
}

interface Vertex {
  id: string;
  root: string;
  role: ReturnType<typeof role>;
  next: Vertex[];
  previous: Vertex[];
  children: Vertex[];
  start?: Vertex;
  parent?: Vertex;
  end: boolean;
  branch: boolean;
  sources: Set<Vertex>;
}
type Ports = Map<unknown, Vertex>;
interface Boundary { inputs: Ports; outputs: Ports }

function reachable<T>(start: T, edges: (v: T) => Iterable<T>): Set<T> {
  const seen = new Set([start]);
  for (const node of seen) for (const next of edges(node)) seen.add(next);
  return seen;
}

function container(node: Vertex, parent?: Vertex): Vertex | undefined {
  let current: Vertex | undefined = node;
  while (current && current.parent !== parent) current = current.parent;
  return current;
}

// Remove sources until only nodes in or downstream of a cycle remain.
function cyclic(nodes: Set<Vertex>): boolean {
  const degrees = new Map([...nodes].map(v => [v, v.previous.filter(p => nodes.has(p)).length]));
  const ready = [...nodes].filter(v => !degrees.get(v));
  for (const v of ready) {
    for (const next of v.next) {
      if (!nodes.has(next)) continue;
      const degree = degrees.get(next)! - 1;
      degrees.set(next, degree);
      if (!degree) ready.push(next);
    }
  }
  return ready.length !== nodes.size;
}

/** An entry exists only when the way from ONE model call to ONE filing is a
 * straight line, at every nesting level, and every step a rerun runs is of a
 * read kind. A branch counts as straight when exactly ONE arm goes on to the
 * filing and every other arm ends without filing, model call, outward call or
 * question. Before the model, read arms may rejoin or end the step. */
function straight(model: Vertex, file: Vertex, parent?: Vertex, before = false, refusal = false): boolean {
  const producer = container(model, parent);
  const target = container(file, parent);
  const start = parent ? parent.start : producer;
  if (!start) return false;
  // A nested step runs in full. At the root the rerun stops at the filing step.
  const nodes = parent ? new Set(parent.children) : reachable(start, v => v === target ? [] : v.next);
  if (cyclic(nodes)) return false;
  if (parent && producer) {
    const prefix = reachable(start, v => v === producer ? [] : v.next);
    if (!prefix.has(producer) || (target && target !== producer && prefix.has(target))) return false;
  }
  const after = producer ? reachable(producer, v => v.next) : before ? new Set<Vertex>() : nodes;
  const onward = new Set<Vertex>();
  if (!refusal && !before) {
    if (target) onward.add(target);
    else for (const v of nodes) if (v.end) onward.add(v);
    for (const v of onward) for (const p of v.previous) if (nodes.has(p)) onward.add(p);
    if (!onward.has(producer ?? start)) return false;
  }
  // Only an arm leaving the line before filing can run a refusing tool.
  const exits = new Set<Vertex>();
  for (const v of onward) {
    if (v.branch && after.has(v) && v !== target) {
      for (const n of v.next) if (!onward.has(n)) exits.add(n);
    }
  }
  const filed = parent && target ? reachable(target, v => v.next) : new Set<Vertex>();
  for (const v of exits) for (const n of v.next) if (!filed.has(n)) exits.add(n);
  for (const v of nodes) {
    const early = !after.has(v);
    const exit = refusal || (exits.has(v) && !filed.has(v));
    if (v.role === "blocked" || (v.role === "tool" && !exit)) return false;
    if (v.role === "model" && v !== model || v.role === "file" && v !== file) return false;
    if (v !== target && v.next.length > 1 && !v.branch) return false;
    if (!early && onward.has(v) && v !== target && v.next.filter(n => onward.has(n)).length > 1) return false;
    if (v.children.length && !straight(model, file, v, early, exit)) return false;
  }
  return true;
}

export function deriveArtifactProducers(document: Component): ArtifactProducers {
  const filings = new Map<string, Vertex | null>();
  const active = new Set<Component>();

  function visit(flow: Component, parent: Component[], owner?: Vertex, boundary?: Boundary): void {
    if (active.has(flow) || active.size > 16 || !Array.isArray(flow.nodes)) {
      if (owner) owner.role = "blocked";
      return;
    }
    active.add(flow);
    const scopes = [object(flow.$referenced_components), ...parent];
    const resolve = (value: unknown): Component => resolveHeldComponent(value, scopes) ?? {};
    const nodes = new Map<Component, Vertex>();
    const byId = new Map<string, Vertex>();
    function lookup(value: unknown) {
      const id = componentRefId(value);
      return (id === null ? undefined : byId.get(id)) ?? nodes.get(resolve(value));
    }
    const ports = new Map<Vertex, Partial<Boundary>>();
    for (const value of flow.nodes) {
      const node = resolve(value);
      const key = node.id ?? componentRefId(value);
      if (typeof key !== "string" || !key) {
        if (owner) owner.role = "blocked";
        continue;
      }
      const root = owner?.root ?? key;
      const kind = node.component_type;
      const vertex: Vertex = {
        id: key, root, parent: owner, role: role(node), sources: new Set(),
        next: [], previous: [], children: [], end: kind === "EndNode", branch: kind === "BranchingNode",
      };
      nodes.set(node, vertex);
      owner?.children.push(vertex);
      byId.set(componentRefId(value) ?? key, vertex);
      if (vertex.role === "file") filings.set(key, filings.has(key) ? null : vertex);
      if (interacts(node, kind === "AgentNode" ? resolve(node.agent) : {})) vertex.role = "blocked";
      if (boundary && kind === "StartNode") ports.set(vertex, { outputs: boundary.inputs });
      if (boundary && kind === "EndNode") ports.set(vertex, { inputs: boundary.outputs });
      if (kind !== "FlowNode") continue;
      const call: Boundary = { inputs: new Map(), outputs: new Map() };
      ports.set(vertex, call);
      visit(resolve(node.subflow), scopes, vertex, call);
    }
    if (owner) {
      owner.start = lookup(flow.start_node ?? flow.nodes[0]);
      if (!owner.start) owner.role = "blocked";
    }
    function endpoint(value: unknown, side: keyof Boundary, edge: Component) {
      const node = lookup(value);
      if (!node) return;
      const map = ports.get(node)?.[side];
      if (!map) return node;
      const name = side === "outputs" ? edge.source_output : edge.destination_input;
      if (!map.has(name)) map.set(name, { ...node, sources: new Set() });
      return map.get(name);
    }
    for (const raw of list(flow.data_flow_connections)) {
      const edge = resolve(raw);
      const from = endpoint(edge.source_node, "outputs", edge);
      const to = endpoint(edge.destination_node, "inputs", edge);
      if (from && to) to.sources.add(from);
    }
    for (const raw of list(flow.control_flow_connections)) {
      const edge = resolve(raw);
      const from = lookup(edge.from_node);
      const to = lookup(edge.to_node);
      if (!from || !to) {
        if (owner) owner.role = "blocked";
        if (from) from.role = "blocked";
        continue;
      }
      from.next.push(to);
      to.previous.push(from);
    }
    active.delete(flow);
  }
  visit(document, []);

  const entries = new Map<string, ArtifactProducers[string]>();
  for (const [id, file] of filings) {
    if (!file) continue;
    // The last model call on the data path. An earlier one is not rerun: its
    // answer comes from the producing run's snapshot.
    const inputs = reachable(file, v => v.role === "model" ? [] : v.sources);
    const candidates = [...inputs].filter(v => v.role === "model");
    const latest = new Set(candidates);
    for (const candidate of candidates) {
      for (const ancestor of reachable(candidate, v => v.sources)) {
        if (ancestor !== candidate) latest.delete(ancestor);
      }
    }
    if (latest.size !== 1) continue;
    const [producer] = latest;
    if (straight(producer, file)) {
      entries.set(id, { modelNode: producer.id, step: producer.root, artifactNode: file.root });
    }
  }
  return Object.fromEntries(entries);
}
