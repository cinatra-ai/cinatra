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
/** The lists of names in which the references of a component are looked up, the nearest first: its own before those around it. */
const namesFor = (component, around) => (isPlainObject(component?.$referenced_components) ? [component.$referenced_components, ...around] : around);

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
  /**
   * The components that the names of the file lead to, by name. Only the lists of the components that
   * are used count, those that the root leads to under any key: the runtime adds a list of names when
   * it loads the component that brings it.
   */
  const everywhere = new Map();
  const asked = new Set();
  const collect = (value) => {
    if (Array.isArray(value)) return value.forEach(collect);
    if (!isPlainObject(value)) return;
    for (const names of namesFor(value, [])) {
      for (const [id, c] of Object.entries(names)) {
        everywhere.set(id, [...(everywhere.get(id) ?? []), c]);
        if (asked.has(id)) collect(c);
      }
    }
    if (isReference(value)) {
      const id = value.$component_ref;
      if (asked.has(id)) return;
      asked.add(id);
      (everywhere.get(id) ?? []).forEach(collect);
      return;
    }
    for (const [key, held] of Object.entries(value)) if (key !== "$referenced_components") collect(held);
  };
  collect(doc);
  /**
   * The components that can stand at a place, each with `name`, the reference there (undefined
   * for a component in place), and `names`, the lists for its own references. A name is looked up
   * in the lists around it, then in those of every used component, because the runtime keeps one
   * list. It refuses a name that it loads twice, so more than one component is found only when it
   * drops the key that leads to one of them; which one is not known here, and each is read. A name
   * can lead to another reference; a circle of names leads nowhere.
   */
  const componentsAt = (value, around, passed = []) => {
    const names = isReference(value) && passed.length === 0 ? around : namesFor(value, around);
    if (!isReference(value)) return isPlainObject(value) ? [{ component: value, name: passed[0], names }] : [];
    const id = value.$component_ref;
    if (passed.includes(id)) return [];
    const list = names.find((n) => Object.hasOwn(n, id));
    return (list ? [list[id]] : (everywhere.get(id) ?? [])).flatMap((c) => componentsAt(c, names, [...passed, id]));
  };
  /** What makes two places of one flow one step: the `id` of the component. Without one, the component itself. */
  const stepOf = ({ component }) => (typeof component.id === "string" ? component.id : component);
  /** The flows of the context providers of an extended flow or agent, with the place of each as it is printed. */
  const flowsOfProviders = ({ component, names }, path) => {
    const held = PROVIDER_HOLDERS.has(component.component_type) && Array.isArray(component.context_providers) ? component.context_providers : [];
    return held.flatMap((value, i) =>
      componentsAt(value, names)
        .filter((provider) => provider.component.component_type === "PluginFlowContextProvider")
        .map((provider) => [provider.component.flow, `${path}[context_providers][${i}][flow]`, provider.names, true]));
  };
  /**
   * The flows of the agents that a component holds, those of their context providers included,
   * with the place of each as it is printed. An agent that stands in several places is read at the first one.
   */
  const flowsOfAgents = ({ component, names }, path, seen) =>
    (AGENT_PLACES.get(component.component_type) ?? []).flatMap((key) => {
      const value = component[key];
      const held = Array.isArray(value) ? value.flat().map((v, i) => [v, `${path}[${key}][${i}]`]) : [[value, `${path}[${key}]`]];
      return held.flatMap(([v, at]) => {
        const agents = componentsAt(v, names).filter((agent) => !seen.has(stepOf(agent)));
        for (const agent of agents) seen.add(stepOf(agent));
        return agents.flatMap((agent) => {
          const own = agent.component.component_type === "ExtendedAgent" && Array.isArray(agent.component.flows) ? agent.component.flows : [];
          return [...own.map((flow, i) => [flow, `${at}[flows][${i}]`, agent.names, true]), ...flowsOfProviders(agent, at), ...flowsOfAgents(agent, at, seen)];
        });
      });
    });
  /**
   * Reads one flow; answers its review and publish steps, those of the flows it holds
   * included. `flows`: this flow and those that hold it. `names`: the lists of names here.
   */
  const visit = (flow, prefix, again, flows, names) => {
    const listOf = (value) => (Array.isArray(value) ? value : []);
    /** The steps that can stand at an end of an edge. A name that stands nowhere leads on as itself. */
    const endsAt = (value, around) => {
      const found = componentsAt(value, around);
      if (found.length > 0) return found.map(stepOf);
      return value?.$component_ref === undefined ? [] : [value.$component_ref];
    };

    const next = new Map();
    for (const edge of listOf(flow.control_flow_connections).flatMap((value) => componentsAt(value, names))) {
      const to = endsAt(edge.component.to_node, edge.names);
      for (const from of endsAt(edge.component.from_node, edge.names)) next.set(from, [...(next.get(from) ?? []), ...to]);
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
      for (const [place, held, around, calledAgain] of places) {
        const inside = componentsAt(place, around)
          // A flow that holds itself ends here; the runtime refuses it.
          .filter((inner) => FLOW_KINDS.has(inner.component.component_type) && !flows.includes(inner.component))
          .flatMap((inner) => visit(inner.component, `${prefix}${held}/`, repeated || calledAgain, [inner.component, ...flows], inner.names));
        pair(steps, inside);
        steps.push(...inside);
      }
      return steps;
    };
    const read = [];
    /** The nodes with their place in the list. A step that the list names twice is one step. */
    const named = new Set();
    const nodes = listOf(flow.nodes).flatMap((value, index) => {
      const found = componentsAt(value, names).filter((node) => !named.has(stepOf(node)));
      for (const node of found) named.add(stepOf(node));
      return found.map((node) => [index, node]);
    });

    for (const [index, found] of nodes) {
      const id = stepOf(found);
      const node = found.component;
      const name = printed(found.name, node, index);
      const later = after(id);
      const repeated = again || later.has(id);
      const steps = kindsOf(node).map((kind) => ({ kind, step: `${prefix}${name}` }));
      if (repeated && steps.length) returns.add(steps[0].step);
      const { key, list, again: canRepeat = false, trials } = FLOW_PLACES.get(node.component_type) ?? {};
      const runsAgain = canRepeat && !(trials && node[trials] <= 1);
      const own = list ? listOf(node[key]).map((f, i) => [f, `${name}[${i}]`]) : key ? [[node[key], name]] : [];
      enter([...own.map((place) => [...place, found.names, runsAgain]), ...flowsOfAgents(found, name, new Set())], steps, repeated);
      for (const other of read) {
        // Two definitions of one name: only one of them runs.
        if (other.index === index) continue;
        const [on, back] = [other.later.has(id), later.has(other.id)];
        // Two nodes on one loop are named by their names, so the order of `nodes` does not matter.
        if (on && !(back && name < other.name)) pair(other.steps, steps);
        else if (back) pair(steps, other.steps);
      }
      read.push({ id, index, name, later, steps });
    }
    // Which step reads the value of a context provider is not read: its flow counts with every step.
    return enter(flowsOfProviders({ component: flow, names }, ""), read.flatMap((r) => r.steps), again);
  };
  visit(doc, "", false, [doc], namesFor(doc, []));
  return { returns: [...returns].sort(), pairs: [...pairs.keys()].sort().map((key) => pairs.get(key)) };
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
