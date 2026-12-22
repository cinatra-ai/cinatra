/**
 * cinatra#6408 — a step a new agent takes from an installed agent is the
 * HOST's copy of that agent's steps, and the creation review does not review
 * it again (maintainer decision of 2026-12-19: an agent made in the chat may
 * combine only agents installed on this instance at an approved version; the
 * review of a new agent covers its own steps, not the installed agents it uses).
 *
 * THE COPY. A proposed flow names an installed agent with a `FlowNode` whose
 * `metadata.cinatra.packageName` names it (the form cinatra#6407 checks). The
 * author agent and the chat name the agent and wire its inputs and outputs;
 * they do not write its steps. When the FlowNode's subflow is not in the flow
 * (no `subflow`, or a `$component_ref` to a component the flow does not hold),
 * the host places it: the installed agent's flow, read from the installed
 * package at its installed version, as a Flow in the component scope the
 * FlowNode resolves in (the `$referenced_components` of the root, or of the
 * ordinary nested flow that holds the FlowNode) whose `metadata.cinatra`
 * records `packageName` and `packageVersion`; its step ids are renamed `<source name>__<step>` (the form
 * the extension check of cinatra#6403 reads). A subflow the flow already holds
 * is kept as it is and compared in the review.
 *
 * THE REVIEW. A copy is a Flow in the `$referenced_components` of the root or
 * of an ordinary nested flow (or a FlowNode's inline subflow) whose
 * `metadata.cinatra.packageName` names its source. A copy that equals the host's copy of the installed source at the
 * version it records (the whole copy: its steps by the shared rule of
 * embedded-copy-equality.ts, and its frame) is UNCHANGED: the report names it,
 * and the rule check and the reviewer agents read only its interface (id,
 * name, metadata, inputs and outputs), not its steps. Any other copy (a
 * changed step, another frame, another recorded version, a source that is not
 * installed here at an approved version) DIFFERS: the report names it and how,
 * and it is reviewed as the new agent's own code. The approval asks again: a
 * copy the review left out as unchanged must still equal the agent installed
 * here at the version it records (`copiesChangedSinceReview`).
 *
 * Generic: core places and compares copies of any agent; it names none.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { cinatraOf, compareCopy, differences, isPlainObject, stepPrefix } from "./embedded-copy-equality";

type JsonObject = Record<string, unknown>;

/** An installed agent's flow at its installed version. */
export type InstalledAgentFlow = { packageName: string; version: string; flow: JsonObject };

/** Reads an installed agent's flow; null when it is not installed here at an approved version or cannot be read. */
export type ReadInstalledAgentFlow = (packageName: string) => Promise<InstalledAgentFlow | null>;

export const EMBEDDED_COPY_UNCHANGED = "embedded_copy_unchanged" as const;
export const EMBEDDED_COPY_DIFFERS = "embedded_copy_differs" as const;
export const PROPOSAL_NAMED_AGENT_UNREADABLE = "proposal_named_agent_unreadable" as const;
export const PROPOSAL_COPY_ID_TAKEN = "proposal_copy_id_taken" as const;

/** A Flow below the root that records the agent it was copied from. */
export function isEmbeddedCopy(node: unknown): boolean {
  return isPlainObject(node) && node.component_type === "Flow" && typeof cinatraOf(node)?.packageName === "string";
}

/** The id the host gives a copy of `packageName` when the FlowNode names none. */
export const copyIdOf = (packageName: string): string => `${packageName.slice(packageName.indexOf("/") + 1)}-subflow`;

/**
 * Rename the source's step ids in a copy of its flow: the keys of its root
 * `$referenced_components`, each step's own `id`, and every `$component_ref`
 * that points at one of them. A nested Flow with its own
 * `$referenced_components` resolves its own ids first; those are not renamed.
 */
function renameSteps(flow: JsonObject, prefix: string): JsonObject {
  const steps = isPlainObject(flow.$referenced_components) ? flow.$referenced_components : {};
  const ids = new Set(Object.keys(steps));
  const walk = (node: unknown, scope: ReadonlySet<string>): unknown => {
    if (Array.isArray(node)) return node.map((v) => walk(v, scope));
    if (!isPlainObject(node)) return node;
    let inner = scope;
    if (node.component_type === "Flow" && isPlainObject(node.$referenced_components)) {
      const local = new Set(Object.keys(node.$referenced_components));
      inner = new Set([...scope].filter((id) => !local.has(id)));
    }
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [
        k,
        k === "$component_ref" && typeof v === "string" && inner.has(v) ? `${prefix}${v}` : walk(v, inner),
      ]),
    );
  };
  const out = { ...flow };
  for (const [k, v] of Object.entries(flow)) {
    if (k !== "$referenced_components") out[k] = walk(v, ids);
  }
  out.$referenced_components = Object.fromEntries(
    Object.entries(steps).map(([id, step]) => {
      const renamed = walk(step, ids);
      if (isPlainObject(renamed) && renamed.id === id) renamed.id = `${prefix}${id}`;
      return [`${prefix}${id}`, renamed];
    }),
  );
  return out;
}

/** The host's copy of an installed agent's flow, under `copyId`, recording the agent and its version. */
export function hostCopyOf(source: InstalledAgentFlow, copyId: string): JsonObject {
  const renamed = renameSteps(structuredClone(source.flow), stepPrefix(source.packageName));
  const metadata = isPlainObject(renamed.metadata) ? renamed.metadata : {};
  const cinatra = isPlainObject(metadata.cinatra) ? metadata.cinatra : {};
  return {
    ...renamed,
    id: copyId,
    metadata: { ...metadata, cinatra: { ...cinatra, packageName: source.packageName, packageVersion: source.version } },
  };
}

/**
 * The FlowNodes of the new agent's own steps, each with the component scope
 * its `$component_ref` resolves in: the `$referenced_components` of the
 * nearest enclosing Flow that has them (the root's, when the root has none,
 * is `rootScope`). Ordinary nested flows are the agent's own steps and are
 * read; an embedded copy is another agent's steps and is not.
 */
function ownFlowNodes(oas: unknown, rootScope: JsonObject): Array<{ node: JsonObject; scope: JsonObject }> {
  const out: Array<{ node: JsonObject; scope: JsonObject }> = [];
  const walk = (node: unknown, scope: JsonObject, root: boolean): void => {
    if (Array.isArray(node)) return node.forEach((v) => walk(v, scope, false));
    if (!isPlainObject(node)) return;
    if (!root && isEmbeddedCopy(node)) return;
    let inner = scope;
    if (node.component_type === "Flow" && isPlainObject(node.$referenced_components)) inner = node.$referenced_components;
    if (node.component_type === "FlowNode") out.push({ node, scope: inner });
    for (const v of Object.values(node)) walk(v, inner, false);
  };
  walk(oas, rootScope, true);
  return out;
}

export type PlacedCopy = { packageName: string; packageVersion: string; copyId: string };
export type PlacementRefusal = {
  error: string;
  code: typeof PROPOSAL_NAMED_AGENT_UNREADABLE | typeof PROPOSAL_COPY_ID_TAKEN;
  agents: Array<{ packageName: string; reason: string }>;
};

/**
 * Place the host's copy of every installed agent a FlowNode names whose
 * subflow the flow does not hold. Returns the flow to keep (a copy; the input
 * is not changed) with the copies placed, or a refusal naming each agent
 * whose flow the host cannot read. Reads nothing when nothing is to place.
 */
export async function placeInstalledAgentCopies(
  oas: unknown,
  read: ReadInstalledAgentFlow,
): Promise<{ ok: true; oas: unknown; placed: PlacedCopy[] } | ({ ok: false } & PlacementRefusal)> {
  if (!isPlainObject(oas)) return { ok: true, oas, placed: [] };
  const flow = structuredClone(oas);
  const rootHasRefs = isPlainObject(flow.$referenced_components);
  const rootRefs: JsonObject = rootHasRefs ? (flow.$referenced_components as JsonObject) : {};
  const placed: PlacedCopy[] = [];
  const unreadable: Array<{ packageName: string; reason: string }> = [];
  const taken: Array<{ packageName: string; reason: string }> = [];
  const cache = new Map<string, InstalledAgentFlow | null>();
  for (const { node, scope: refs } of ownFlowNodes(flow, rootRefs)) {
    const packageName = cinatraOf(node)?.packageName;
    if (typeof packageName !== "string" || packageName.trim() === "") continue;
    const subflow = node.subflow;
    if (isPlainObject(subflow) && subflow.component_type === "Flow") continue;
    const ref = isPlainObject(subflow) && typeof subflow.$component_ref === "string" ? subflow.$component_ref : null;
    if (ref !== null && Object.hasOwn(refs, ref)) continue;
    const copyId = ref ?? copyIdOf(packageName);
    if (Object.hasOwn(refs, copyId)) {
      // The FlowNode names no subflow and the flow holds this id: it is the copy
      // when it records this agent, otherwise the id is another component's.
      if (isEmbeddedCopy(refs[copyId]) && cinatraOf(refs[copyId])?.packageName === packageName) {
        node.subflow = { $component_ref: copyId };
      } else {
        taken.push({ packageName, reason: `the flow already holds a component "${copyId}" that is not a copy of it` });
      }
      continue;
    }
    if (!cache.has(packageName)) cache.set(packageName, await read(packageName));
    const source = cache.get(packageName) ?? null;
    if (!source) {
      unreadable.push({ packageName, reason: "the host cannot read its installed flow" });
      continue;
    }
    refs[copyId] = hostCopyOf(source, copyId);
    node.subflow = { $component_ref: copyId };
    placed.push({ packageName, packageVersion: source.version, copyId });
  }
  if (unreadable.length > 0) {
    return {
      ok: false,
      code: PROPOSAL_NAMED_AGENT_UNREADABLE,
      agents: unreadable,
      error:
        "This agent cannot be proposed: the host places the steps of each agent it uses from the installed package, " +
        `and it cannot read ${unreadable.map((a) => a.packageName).join(", ")}. The proposal was not saved.`,
    };
  }
  if (taken.length > 0) {
    return {
      ok: false,
      code: PROPOSAL_COPY_ID_TAKEN,
      agents: taken,
      error:
        "This agent cannot be proposed: " +
        taken.map((a) => `${a.packageName}: ${a.reason}`).join("; ") +
        ". Name the subflow of the step that uses the agent with an id of its own. The proposal was not saved.",
    };
  }
  if (!rootHasRefs && Object.keys(rootRefs).length > 0) flow.$referenced_components = rootRefs;
  return { ok: true, oas: flow, placed };
}

export type EmbeddedCopyReport = {
  copyId: string;
  packageName: string;
  /** The version the copy records, or null when it records none. */
  recordedVersion: string | null;
  /** The installed version it was compared with, or null when the source could not be read. */
  installedVersion: string | null;
  state: "unchanged" | "differs";
  /** For a copy that differs: the source steps that differ, and the places of its frame that differ. */
  differingSteps?: string[];
  differingFrame?: string[];
  reason?: string;
};

/**
 * The copies a flow holds, in the agent's own steps: copies in the
 * `$referenced_components` of the root or of an ordinary nested flow, and
 * FlowNodes' inline subflows. A copy inside a copy is part of that copy.
 */
function copiesOf(oas: JsonObject): Array<{ copy: JsonObject; replace: (stub: JsonObject) => void }> {
  const out: Array<{ copy: JsonObject; replace: (stub: JsonObject) => void }> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const holder = node;
      if (key === "$referenced_components" && isPlainObject(value)) {
        for (const [id, component] of Object.entries(value)) {
          if (isEmbeddedCopy(component)) out.push({ copy: component as JsonObject, replace: (stub) => (value[id] = stub) });
          else walk(component);
        }
      } else if (key === "subflow" && node.component_type === "FlowNode" && isEmbeddedCopy(value)) {
        out.push({ copy: value as JsonObject, replace: (stub) => (holder.subflow = stub) });
      } else {
        walk(value);
      }
    }
  };
  walk(oas);
  return out;
}

const FRAME_EXCLUDED = new Set(["$referenced_components"]);
const frameOf = (flow: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(flow).filter(([k]) => !FRAME_EXCLUDED.has(k)));

/**
 * What the rule check and the reviewer agents read of an unchanged copy: its
 * interface, not its steps.
 */
function interfaceOf(copy: JsonObject, report: EmbeddedCopyReport): JsonObject {
  const metadata = isPlainObject(copy.metadata) ? copy.metadata : {};
  const cinatra = isPlainObject(metadata.cinatra) ? metadata.cinatra : {};
  return {
    component_type: "Flow",
    id: copy.id,
    name: copy.name,
    metadata: {
      ...metadata,
      cinatra: {
        ...cinatra,
        unchangedCopy:
          `The steps of ${report.packageName} ${report.installedVersion}, placed unchanged from the agent installed ` +
          "on this instance at an approved version; they are not part of this review.",
      },
    },
    ...(copy.inputs !== undefined ? { inputs: copy.inputs } : {}),
    ...(copy.outputs !== undefined ? { outputs: copy.outputs } : {}),
    $referenced_components: {},
  };
}

/**
 * Compare each copy a flow holds with the host's copy of its installed source.
 * Returns the report of every copy and the flow the review reads: each
 * unchanged copy is replaced by its interface; every other step stays.
 */
export async function recognizeEmbeddedCopies(
  oas: JsonObject,
  read: ReadInstalledAgentFlow,
): Promise<{ copies: EmbeddedCopyReport[]; reviewed: JsonObject }> {
  const reviewed = structuredClone(oas);
  const copies: EmbeddedCopyReport[] = [];
  const cache = new Map<string, InstalledAgentFlow | null>();
  for (const { copy, replace } of copiesOf(reviewed)) {
    const record = cinatraOf(copy)!;
    const packageName = record.packageName as string;
    const recordedVersion = typeof record.packageVersion === "string" ? record.packageVersion : null;
    const copyId = typeof copy.id === "string" ? copy.id : "(no id)";
    if (!cache.has(packageName)) cache.set(packageName, await read(packageName).catch(() => null));
    const source = cache.get(packageName) ?? null;
    const base = { copyId, packageName, recordedVersion, installedVersion: source?.version ?? null };
    if (!source) {
      copies.push({ ...base, state: "differs", reason: "its source is not installed on this instance at an approved version, or its flow cannot be read" });
      continue;
    }
    if (recordedVersion !== source.version) {
      copies.push({ ...base, state: "differs", reason: `it records version ${recordedVersion ?? "(none)"}; the installed version is ${source.version}` });
      continue;
    }
    const host = hostCopyOf(source, copyId);
    if (isDeepStrictEqual(copy, host)) {
      const report: EmbeddedCopyReport = { ...base, state: "unchanged" };
      copies.push(report);
      replace(interfaceOf(copy, report));
      continue;
    }
    const differingSteps = [...new Set(compareCopy(copy, source.flow, packageName, []).found.map((d) => d.step))];
    const differingFrame = differences(frameOf(copy), frameOf(host));
    copies.push({ ...base, state: "differs", differingSteps, differingFrame, reason: "it differs from the installed agent's flow" });
  }
  return { copies, reviewed };
}

/** The report's line for one copy. */
export function embeddedCopyFinding(c: EmbeddedCopyReport): {
  code: typeof EMBEDDED_COPY_UNCHANGED | typeof EMBEDDED_COPY_DIFFERS;
  severity: "suggestion" | "warning";
  message: string;
  location: string;
} {
  if (c.state === "unchanged") {
    return {
      code: EMBEDDED_COPY_UNCHANGED,
      severity: "suggestion",
      location: `$referenced_components.${c.copyId}`,
      message:
        `The subflow "${c.copyId}" is unchanged from ${c.packageName} ${c.installedVersion}, the agent installed on this ` +
        "instance at an approved version; it was not reviewed again.",
    };
  }
  const where = [
    ...(c.differingSteps && c.differingSteps.length > 0 ? [`steps ${c.differingSteps.join(", ")}`] : []),
    ...(c.differingFrame && c.differingFrame.length > 0 ? [`places ${c.differingFrame.join(", ")}`] : []),
  ];
  return {
    code: EMBEDDED_COPY_DIFFERS,
    severity: "warning",
    location: `$referenced_components.${c.copyId}`,
    message:
      `The subflow "${c.copyId}" names ${c.packageName} but differs from it: ${c.reason}` +
      (where.length > 0 ? ` (${where.join("; ")})` : "") +
      ". It was reviewed as this agent's own steps.",
  };
}

/**
 * The installed agent's flow as the host reads it for organization `orgId`:
 * only an agent installed here at an approved version (the trust reading of
 * cinatra#6407, `readInstalledAgentTrust`), from the installed package
 * (`cinatra/oas.json` and its `package.json`) whose version is the installed
 * version. Null otherwise.
 */
export function installedAgentFlowReader(orgId: string): ReadInstalledAgentFlow {
  return async (packageName) => {
    try {
      const { readInstalledAgentTrust } = await import("@/lib/extension-install-anchor");
      const { isShippedRowSource, shippedRowImage } = await import("./install-from-package");
      const trust = await readInstalledAgentTrust(packageName, orgId, {
        isShippedRow: isShippedRowSource,
        shippedImage: async (row) => (await shippedRowImage(row, "agent")) !== null,
      });
      if (trust.state !== "installed-trusted") return null;
      const { probeInstalledOasPathForRead } = await import("./installed-oas-path");
      const oasPath = probeInstalledOasPathForRead(packageName).path;
      if (!oasPath) return null;
      const flow = JSON.parse(await readFile(oasPath, "utf8")) as unknown;
      const pkg = JSON.parse(await readFile(join(dirname(dirname(oasPath)), "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (!isPlainObject(flow) || pkg.name !== packageName || typeof pkg.version !== "string") return null;
      if (trust.version !== null && trust.version !== pkg.version) return null;
      return { packageName, version: pkg.version, flow };
    } catch (err) {
      console.warn(`[embedded-agent-copy] the installed flow of ${packageName} could not be read:`, err);
      return null;
    }
  };
}

/**
 * At the approval: the copies the stored review report named unchanged that
 * are not unchanged any more against the agent installed here now (it was
 * updated or removed, or the copy is not the one the review read). Each such
 * copy was left out of the review, so the proposal has to be reviewed again.
 * A report without copies names none; a copy the review read as differing
 * was reviewed and is not asked again.
 */
export async function copiesChangedSinceReview(
  oas: unknown,
  reviewReport: unknown,
  read: ReadInstalledAgentFlow,
): Promise<Array<{ copyId: string; packageName: string; reason: string }>> {
  const reported = isPlainObject(reviewReport) && Array.isArray(reviewReport.embeddedCopies) ? reviewReport.embeddedCopies : [];
  const unchanged = reported.filter((c): c is EmbeddedCopyReport => isPlainObject(c) && c.state === "unchanged");
  if (unchanged.length === 0 || !isPlainObject(oas)) return [];
  const { copies } = await recognizeEmbeddedCopies(oas, read);
  const out: Array<{ copyId: string; packageName: string; reason: string }> = [];
  for (const was of unchanged) {
    const now = copies.find((c) => c.copyId === was.copyId && c.packageName === was.packageName);
    if (now?.state === "unchanged" && now.installedVersion === was.installedVersion) continue;
    out.push({
      copyId: was.copyId,
      packageName: was.packageName,
      reason: !now
        ? "the copy is not in the proposal"
        : now.installedVersion === null
          ? `it is no longer installed here at an approved version (reviewed at ${was.installedVersion})`
          : `reviewed at ${was.installedVersion}, installed now at ${now.installedVersion}`,
    });
  }
  return out;
}
