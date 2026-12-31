// The ONE place that decides which directory a by-slug / by-name read of an
// agent definition takes (cinatra#4920). Used by the by-slug handlers
// (mcp/agent-source-paths.ts) and by the compiler (oas-compiler.ts), which
// pass their own vendor lists, so they cannot disagree about the order. The
// reader of agent_source_read and agent_source_validate walks opened folders in
// the same order (openSource, mcp/agent-source-paths.ts).
//
// Pure (node:fs and node:path only) so the compiler can import it without
// pulling in the instance-identity store (agent-source-paths imports it hard;
// the compiler reads it lazily on purpose).
//
// Order, the one the retired four-rung probe had:
//   1. for each vendor, in the order given (operator first, then first-party):
//      <root>/<vendor>/<slug>/            (cinatra/oas.json; old: cinatra/agent.json)
//   2. the flat directory <root>/<slug>/
//                                         (old only: cinatra/agent.json, agent.json)
// The FIRST directory that holds ANY definition file decides: a
// `cinatra/oas.json` there is read; only an old-layout file there is the
// migration error for THAT directory. A later directory is never consulted.
// An old file is never read.
//
// It also holds the two values a definition must declare that the compiler and
// the CI check (scripts/ci-validate-agents.mjs) both read. That check runs under
// plain node with nothing installed and imports this file as it is, so keep it
// to node: imports and to types that node can strip.

import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/** The one `agentspec_version` the compiler accepts. */
export const OAS_AGENTSPEC_VERSION = "26.1.0";

/** The values the compiler accepts for a Flow's `metadata.cinatra.type`. */
export const OAS_CINATRA_TYPES = ["orchestrator", "leaf", "node", "flow"] as const;

export type AgentDefinitionLookup =
  | { kind: "oas"; path: string; rootDir: string }
  | { kind: "old"; found: string; required: string; message: string };

export function agentOasPath(root: string, vendor: string, slug: string): string {
  return join(root, vendor, slug, "cinatra", "oas.json");
}

export function oldDefinitionFileMessage(found: string, required: string): string {
  const show = (p: string) => relative(process.cwd(), p) || p;
  return (
    `Agent definition is in the old layout: found ${show(found)} in ${show(dirname(found).replace(/[\\/]cinatra$/, ""))}, which is no longer read. ` +
    `The definition must be at ${show(required)}; move it there.`
  );
}

export function findAgentDefinition(args: {
  root: string;
  vendors: string[];
  slug: string;
}): AgentDefinitionLookup | null {
  return selectAgentDefinition(args, existsSync);
}

/** The same order as `findAgentDefinition` over any "does this file exist" answer, so a caller that already walked the tree needs no second read. */
export function selectAgentDefinition(
  args: { root: string; vendors: readonly string[]; slug: string },
  exists: (file: string) => boolean,
): AgentDefinitionLookup | null {
  const { root, vendors, slug } = args;
  const old = (found: string, required: string): AgentDefinitionLookup => ({
    kind: "old",
    found,
    required,
    message: oldDefinitionFileMessage(found, required),
  });
  for (const vendor of vendors) {
    const oas = agentOasPath(root, vendor, slug);
    if (exists(oas)) return { kind: "oas", path: oas, rootDir: join(root, vendor, slug) };
    const oldFile = join(root, vendor, slug, "cinatra", "agent.json");
    if (exists(oldFile)) return old(oldFile, oas);
  }
  // The flat directory holds old-layout files only; it names the first
  // vendor's `cinatra/oas.json` as the place to move the definition to.
  if (vendors.length > 0) {
    const required = agentOasPath(root, vendors[0], slug);
    const legacyRoot = join(/* turbopackIgnore: true */ root, slug);
    for (const found of [join(legacyRoot, "cinatra", "agent.json"), join(legacyRoot, "agent.json")]) {
      if (exists(found)) return old(found, required);
    }
  }
  return null;
}
