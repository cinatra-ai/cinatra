// The reading of the review and publish steps of an agent's flow (cinatra#7909).
// Two checks read it: core's over the pinned agents, scripts/audit/lifecycle-content-gate.mjs,
// and the one in an agent's own repository, `flowStepFindings` in ./conformance-rules.mjs.
// Each function takes a parsed flow and reads nothing else.

import { isPlainObject } from "./agent-flow.mjs";

/** The rows of kind "list" that the steps of a parsed flow declare. */
export function listRows(doc) {
  let count = 0;
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isPlainObject(n)) return;
    const rows = n.metadata?.cinatra?.publishRows;
    if (Array.isArray(rows)) count += rows.filter((r) => r?.kind === "list").length;
    for (const v of Object.values(n)) walk(v);
  };
  walk(doc);
  return count;
}

/**
 * The one key under which each kind of node holds its flow, or its list of flows; the runtime drops a
 * flow under any other key. `again`: the node can run it more than once, for each part of a list or
 * after a failure. `trials`: the key with the number of runs, when the node has one. Source: the fields of type `Flow` in the runtime's own component definitions
 * (pyagentspec and wayflowcore 26.1.2, the versions that docker/wayflow/Dockerfile pins), of the kinds
 * that its loader takes in a flow.
 */
const FLOW_PLACES = new Map([
  ["FlowNode", { key: "subflow" }],
  ["MapNode", { key: "subflow", again: true }],
  ["ParallelMapNode", { key: "subflow", again: true }],
  ["ParallelFlowNode", { key: "subflows", list: true }],
  ["ExtendedMapNode", { key: "flow", again: true }],
  ["ExtendedParallelMapNode", { key: "flow", again: true }],
  ["ExtendedParallelFlowNode", { key: "flows", list: true }],
  ["PluginCatchExceptionNode", { key: "flow" }],
  ["PluginRetryNode", { key: "flow", again: true, trials: "max_num_trials" }],
]);
const FLOW_KINDS = new Set(["Flow", "ExtendedFlow"]);
/** The places in which a node, an agent or a group of agents holds agents that a run calls. */
const AGENT_PLACES = new Map([
  ["AgentNode", ["agent"]],
  ["ExtendedAgentNode", ["agent"]],
  ["ExtendedAgent", ["agents"]],
  ["ManagerWorkers", ["group_manager", "workers"]],
  ["Swarm", ["first_agent", "relationships"]],
]);
/** The components with a list `context_providers` whose values a run reads. */
const PROVIDER_HOLDERS = new Set(["ExtendedFlow", "ExtendedAgent"]);
/** What a step does with an item: "review", "publish", both or nothing. */
function kindsOf(node) {
  const own = node.metadata?.cinatra;
  const targets = own?.artifactReview?.targetsInput;
  return [...(typeof targets === "string" && targets.length > 0 ? ["review"] : []), ...(own?.publishes === true ? ["publish"] : [])];
}

/** A reference: `{ "$component_ref": id }`, whatever stands beside it, as the runtime reads it. */
const isReference = (v) => isPlainObject(v) && Object.hasOwn(v, "$component_ref");
/** The content of a component as a text, whatever the order of its keys. */
const contentOf = (component) => JSON.stringify(component, (_key, v) => (isPlainObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/** A name or an id as it stands in a printed step: in quotes when it has a character that also joins steps. */
const word = (text) => (/^[^/[\](),"]+$/.test(text) ? text : JSON.stringify(text));
/**
 * A step of one flow as it is printed and recorded. No two steps of a flow print alike, because
 * the recorded list matches on this text: the name, with the `id` in brackets when it is another
 * one; the `id` of a node in place; the position of a node in place without an `id`.
 */
function printed(name, component, index) {
  const id = typeof component.id === "string" ? component.id : undefined;
  if (name === undefined) return id === undefined ? `[${index}]` : word(id);
  return name === id ? word(name) : `${word(name)}(${id === undefined ? "" : word(id)})`;
}

/**
 * `returns`: the review and publish steps of a parsed flow that one run can reach
 * more than once. The step, or a node whose flow holds it, stands on a loop of
 * control edges, or its flow is run more than once: by a node that repeats it, by an
 * agent, which calls its flows as often as it wants, or by a context provider, whose flow
 * runs each time its value is read. Each step is named by the names of the nodes that lead
 * to it.
 *
 * `pairs`: two steps of one kind (`first`, `second`) that one run can pass both. The
 * second, or the node whose flow holds it, can be reached from the first; or one node
 * holds both, in two of its flows or as a step of its own; or the second is in the flow of
 * a context provider of the flow that holds the first.
 *
 * `twice`: the used names with more than one definition. The place of such a name is not read.
 *
 * A place holds a component or a reference to one, and is read as the runtime reads it;
 * lifecycle-content-gate.md lists the forms and what is not read. A place that leads to no
 * component is passed over and is no finding.
 */
export function readSteps(doc) {
  const returns = new Set();
  const pairs = new Map();
  const pair = (before, after) => {
    for (const a of before) for (const b of after) if (a.kind === b.kind) pairs.set(`${a.step}, then ${b.step}`, { first: a.step, second: b.step });
  };
  /** The components that bring the names of the used ones, by name; equal contents are one. */
  const defined = new Map();
  /** The names that a used component asks for. */
  const asked = new Set();
  /** Reads a used component: the names it brings, and what it leads to under any key. */
  const collect = (value) => {
    if (Array.isArray(value)) return value.forEach(collect);
    if (!isPlainObject(value)) return;
    for (const [id, c] of Object.entries(isPlainObject(value.$referenced_components) ? value.$referenced_components : {})) {
      const known = defined.get(id) ?? [];
      if (known.some((other) => contentOf(other) === contentOf(c))) continue;
      defined.set(id, [...known, c]);
      if (asked.has(id)) collect(c);
    }
    if (isReference(value)) {
      if (asked.has(value.$component_ref)) return;
      asked.add(value.$component_ref);
      (defined.get(value.$component_ref) ?? []).forEach(collect);
      return;
    }
    for (const [key, held] of Object.entries(value)) if (key !== "$referenced_components") collect(held);
  };
  collect(doc);
  /**
   * The component at a place, with `name`, the reference there (undefined for a component in
   * place). The runtime keeps one list of names for the file. A name can lead to another
   * reference; a circle of names, and a name with two definitions, lead nowhere.
   */
  const componentAt = (value) => {
    const passed = [];
    let at = value;
    while (isReference(at)) {
      const id = at.$component_ref;
      if (passed.includes(id)) return undefined;
      passed.push(id);
      const found = defined.get(id) ?? [];
      at = found.length === 1 ? found[0] : undefined;
    }
    return isPlainObject(at) ? { component: at, name: passed[0] } : undefined;
  };
  /** What makes two places of one flow one step: the `id` of the component. Without one, the component itself. */
  const stepOf = ({ component }) => (typeof component.id === "string" ? component.id : component);
  /** The flows of the context providers of an extended flow or agent, with the place of each as it is printed. */
  const flowsOfProviders = (component, path) => {
    const held = PROVIDER_HOLDERS.has(component.component_type) && Array.isArray(component.context_providers) ? component.context_providers : [];
    return held.flatMap((value, i) => {
      const provider = componentAt(value)?.component;
      return provider?.component_type === "PluginFlowContextProvider" ? [[provider.flow, `${path}[context_providers][${i}][flow]`, true]] : [];
    });
  };
  /**
   * The flows of the agents that a component holds, those of their context providers included,
   * with the place of each as it is printed. An agent that stands in several places is read at the first one.
   */
  const flowsOfAgents = (component, path, seen) =>
    (AGENT_PLACES.get(component.component_type) ?? []).flatMap((key) => {
      const value = component[key];
      const held = Array.isArray(value) ? value.flat().map((v, i) => [v, `${path}[${key}][${i}]`]) : [[value, `${path}[${key}]`]];
      return held.flatMap(([v, at]) => {
        const agent = componentAt(v);
        if (!agent || seen.has(stepOf(agent))) return [];
        seen.add(stepOf(agent));
        const own = agent.component.component_type === "ExtendedAgent" && Array.isArray(agent.component.flows) ? agent.component.flows : [];
        return [...own.map((flow, i) => [flow, `${at}[flows][${i}]`, true]), ...flowsOfProviders(agent.component, at), ...flowsOfAgents(agent.component, at, seen)];
      });
    });
  /**
   * Reads one flow; answers its review and publish steps, those of the flows it holds
   * included. `flows`: this flow and those that hold it.
   */
  const visit = (flow, prefix, again, flows) => {
    const listOf = (value) => (Array.isArray(value) ? value : []);
    /** The step at an end of an edge. A name that stands nowhere leads on as itself. */
    const endAt = (value) => {
      const found = componentAt(value);
      return found ? stepOf(found) : value?.$component_ref;
    };

    const next = new Map();
    for (const edge of listOf(flow.control_flow_connections).map(componentAt)) {
      if (!edge) continue;
      const [from, to] = [endAt(edge.component.from_node), endAt(edge.component.to_node)];
      if (from !== undefined && to !== undefined) next.set(from, [...(next.get(from) ?? []), to]);
    }
    /** The nodes a run can come to after this one. */
    const after = (id) => {
      const seen = new Set();
      const stack = [...(next.get(id) ?? [])];
      while (stack.length) {
        const at = stack.pop();
        if (seen.has(at)) continue;
        seen.add(at);
        stack.push(...(next.get(at) ?? []));
      }
      return seen;
    };
    /** Reads the flows at these places and adds their steps to `steps`, which one run passes too. */
    const enter = (places, steps, repeated) => {
      for (const [place, held, calledAgain] of places) {
        const inner = componentAt(place);
        // A flow that holds itself ends here; the runtime refuses it.
        if (!FLOW_KINDS.has(inner?.component.component_type) || flows.includes(inner.component)) continue;
        const inside = visit(inner.component, `${prefix}${held}/`, repeated || calledAgain, [inner.component, ...flows]);
        pair(steps, inside);
        steps.push(...inside);
      }
      return steps;
    };
    const read = [];

    for (const [index, value] of listOf(flow.nodes).entries()) {
      const found = componentAt(value);
      const id = found && stepOf(found);
      // A step that the list names twice is one step.
      if (!found || read.some((r) => r.id === id)) continue;
      const node = found.component;
      const name = printed(found.name, node, index);
      const later = after(id);
      const repeated = again || later.has(id);
      const steps = kindsOf(node).map((kind) => ({ kind, step: `${prefix}${name}` }));
      if (repeated && steps.length) returns.add(steps[0].step);
      const { key, list, again: canRepeat = false, trials } = FLOW_PLACES.get(node.component_type) ?? {};
      const runsAgain = canRepeat && !(trials && node[trials] <= 1);
      const own = list ? listOf(node[key]).map((f, i) => [f, `${name}[${i}]`]) : key ? [[node[key], name]] : [];
      enter([...own.map((place) => [...place, runsAgain]), ...flowsOfAgents(node, name, new Set())], steps, repeated);
      for (const other of read) {
        const [on, back] = [other.later.has(id), later.has(other.id)];
        // Two nodes on one loop are named by their names, so the order of `nodes` does not matter.
        if (on && !(back && name < other.name)) pair(other.steps, steps);
        else if (back) pair(steps, other.steps);
      }
      read.push({ id, name, later, steps });
    }
    // Which step reads the value of a context provider is not read: its flow counts with every step.
    return enter(flowsOfProviders(flow, ""), read.flatMap((r) => r.steps), again);
  };
  visit(doc, "", false, [doc]);
  return { twice: [...asked].filter((id) => defined.get(id)?.length > 1).sort(), returns: [...returns].sort(), pairs: [...pairs.keys()].sort().map((key) => pairs.get(key)) };
}

/**
 * The publish steps of a parsed flow with no publish row of kind "artifacts", the one
 * kind whose value is an item with its revision. Only the flow's own components are
 * read: core's compile accepts a publish step nowhere else.
 */
export function stepsWithoutItem(doc) {
  const names = isPlainObject(doc.$referenced_components) ? doc.$referenced_components : {};
  return Object.keys(names).filter((id) => {
    const own = names[id]?.metadata?.cinatra;
    return own?.publishes === true && !(Array.isArray(own.publishRows) && own.publishRows.some((row) => row?.kind === "artifacts"));
  });
}
