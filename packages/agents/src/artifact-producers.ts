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
function filing(node: Component): boolean {
  if (node.component_type !== "ApiNode" || !isHostPassthroughUrl(node.url)) return false;
  try {
    return isArtifactFilingTool(object(typeof node.data === "string" ? JSON.parse(node.data) : node.data).tool);
  } catch {
    return false;
  }
}

function unsafeStep(node: Component, leaf: Component): boolean {
  const kind = node.component_type;
  const meta = object(object(node.metadata).cinatra);
  const defaults = object(object(leaf.metadata).cinatra);
  return kind === "InputMessageNode" || kind === "PluginInputMessageNode" ||
    meta.publishes === true ||
    // On a whole agent or flow the flag asks a person inside it. On a single model call it says that the
    // result is to be approved by a later step, and the call itself waits for nobody (as the loader reads it).
    ((kind === "AgentNode" || kind === "FlowNode") && (meta.requiresApproval ?? defaults.requiresApproval) === true) ||
    (kind === "AgentNode" && (meta.hitlOwnedBy ?? defaults.hitlOwnedBy) === "childAgent") ||
    (kind === "FlowNode" && list(meta.gateSteps).length > 0);
}

interface Vertex {
  id: string;
  root: string;
  model: boolean;
  sources: Set<Vertex>;
}
type Ports = Map<unknown, Vertex>;
interface Boundary { inputs: Ports; outputs: Ports }

function reachable<T>(start: T, edges: (v: T) => Iterable<T>): Set<T> {
  const seen = new Set([start]);
  for (const node of seen) for (const next of edges(node)) seen.add(next);
  return seen;
}

/** Expand each call separately. Only matching ports connect a caller to a
 * child start or end. Ordinary transforms can depend on any of their inputs. */
export function deriveArtifactProducers(document: Component): ArtifactProducers {
  const filings = new Map<string, Vertex | null>();
  const unsafe = new Set<string>();
  const counts = new Map<string, number>();
  const forward = new Map<string, string[]>();
  const backward = new Map<string, string[]>();
  const active = new Set<Component>();

  function visit(flow: Component, parent: Component[], owner?: Vertex, boundary?: Boundary): void {
    if (active.has(flow) || active.size > 16 || !Array.isArray(flow.nodes)) {
      if (owner) unsafe.add(owner.root);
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
        if (owner) unsafe.add(owner.root);
        continue;
      }
      const root = owner?.root ?? key;
      const kind = node.component_type;
      const model = kind === "AgentNode" || (kind === "ApiNode" && targetsLlmBridge(node.url));
      const vertex: Vertex = { id: key, root, model, sources: new Set() };
      nodes.set(node, vertex);
      byId.set(componentRefId(value) ?? key, vertex);
      if (typeof kind !== "string") unsafe.add(root);
      if (model) counts.set(root, (counts.get(root) ?? 0) + 1);
      if (unsafeStep(node, kind === "AgentNode" ? resolve(node.agent) : {})) unsafe.add(root);
      if (filing(node)) filings.set(key, filings.has(key) ? null : vertex);
      if (boundary && kind === "StartNode") ports.set(vertex, { outputs: boundary.inputs });
      if (boundary && kind === "EndNode") ports.set(vertex, { inputs: boundary.outputs });
      let children: unknown[];
      if (kind === "FlowNode" || kind === "MapNode") children = [node.subflow];
      else if (kind === "ParallelFlowNode") children = list(node.subflows);
      else if (kind === "PluginCatchExceptionNode" || kind === "CatchExceptionNode") children = [node.flow];
      else continue;
      const call: Boundary = { inputs: new Map(), outputs: new Map() };
      ports.set(vertex, call);
      if (!children.length) unsafe.add(root);
      for (const child of children) visit(resolve(child), scopes, vertex, call);
    }
    function endpoint(value: unknown, side: keyof Boundary, name: unknown) {
      const node = lookup(value);
      if (!node) return;
      const map = ports.get(node)?.[side];
      if (!map) return node;
      if (!map.has(name)) map.set(name, { ...node, sources: new Set() });
      return map.get(name);
    }
    for (const raw of list(flow.data_flow_connections)) {
      const edge = resolve(raw);
      const from = endpoint(edge.source_node, "outputs", edge.source_output);
      const to = endpoint(edge.destination_node, "inputs", edge.destination_input);
      if (from && to) to.sources.add(from);
    }
    if (!owner) {
      for (const raw of list(flow.control_flow_connections)) {
        const edge = resolve(raw);
        const from = lookup(edge.from_node)?.id;
        const to = lookup(edge.to_node)?.id;
        if (!from || !to) continue;
        forward.set(from, [...(forward.get(from) ?? []), to]);
        backward.set(to, [...(backward.get(to) ?? []), from]);
      }
    }
    active.delete(flow);
  }
  visit(document, []);

  const entries = new Map<string, ArtifactProducers[string]>();
  for (const [id, file] of filings) {
    if (!file) continue;
    const inputs = reachable(file, v => v.model ? [] : v.sources);
    const candidates = [...inputs].filter(v => v.model);
    const latest = new Set(candidates);
    for (const candidate of candidates) {
      for (const ancestor of reachable(candidate, v => v.sources)) {
        if (ancestor !== candidate) latest.delete(ancestor);
      }
    }
    if (latest.size !== 1) continue;
    const [producer] = latest;
    const step = producer.root;
    const artifactNode = file.root;
    // The span ends at the filing step. Include every branch that can reach it.
    const span = reachable(step, v => v === artifactNode ? [] : forward.get(v) ?? []);
    if (!span.has(artifactNode)) continue;
    const before = reachable(artifactNode, v => backward.get(v) ?? []);
    const path = [...span].filter(v => before.has(v));
    // A loop back to the producer could repeat the model before filing.
    if (path.some(v => v !== artifactNode && forward.get(v)?.includes(step))) continue;
    if (path.some(v => unsafe.has(v) || (counts.get(v) ?? 0) !== (v === step ? 1 : 0))) continue;
    entries.set(id, { modelNode: producer.id, step, artifactNode });
  }
  return Object.fromEntries(entries);
}
