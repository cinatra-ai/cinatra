// The reading of the outward tool publishing step check, connector stage (cinatra#6422): what the host SERVES, and what each
// served registration states about acting outward. Shared by the test of record
// (src/lib/__tests__/outward-tool-publishing-step-connectors.test.ts) and the test on made-up modules
// (src/lib/__tests__/outward-tool-publishing-step-connectors-served.test.ts). The rule is in
// scripts/audit/outward-tool-publishing-step-connectors-gate.mjs.
//
// The host's own registration pass, `registerAllCapabilities` (src/lib/mcp-server.ts), runs against a recording server, so its own
// precedence decides what is served: the platform and connector modules register first and claim their names, and a registry
// registration (`ctx.mcp.registerTool`) under a claimed name is skipped. Nothing here re-implements that rule. The pass runs once
// for every condition of CONDITIONS, because the host hands the connector modules the trusted actor resolver and a module may
// register a tool only for a signed-in actor; the registrations of all conditions are joined.
import { readOutwardStatement, readPrimitiveProvenance } from "@cinatra-ai/mcp-server/capability-plan";

export type Statement = "acts-outward" | "none" | "unstated";
/** One served registration of an extension's tool: its owning package, its name and what it states. */
export type ReadTool = { owner: string; name: string; statement: Statement };
export type Actor = { userId: string | null; organizationId: string | null; orgRole: string | null } | null;

/** The shapes the host's trusted actor resolver (`resolveExtensionActorSummary`) returns, made up. */
export const CONDITIONS: readonly { label: string; actor: Actor }[] = [
  { label: "no actor", actor: null },
  { label: "a signed-in user without an organisation", actor: { userId: "user-made-up", organizationId: null, orgRole: null } },
  { label: "a signed-in user in an organisation", actor: { userId: "user-made-up", organizationId: "org-made-up", orgRole: "owner" } },
];

/** A server that records each `registerTool(name, config, ...)` call and accepts every other call. */
function recordingServer(onTool: (name: string, config: unknown) => void): never {
  return new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "registerTool") return (name: string, config: unknown) => void onTool(name, config);
        if (prop === "then") return undefined;
        return () => undefined;
      },
    },
  ) as never;
}

/**
 * Run the host's registration pass once per condition and read what it served.
 * `setActor` makes the host's trusted actor resolver answer with the condition's actor; `moduleOwner` names the package of the
 * connector module whose `registerCapabilities` is running (a module's own registrations carry no owner stamp), and is
 * `undefined` outside a connector module. A served registration owned by no extension (core's own) is not returned.
 * Returns the extension registrations per condition label.
 */
export async function readServedByCondition(input: {
  setActor: (actor: Actor) => void;
  moduleOwner: () => string | undefined;
}): Promise<Record<string, ReadTool[]>> {
  const { registerAllCapabilities } = await import("@/lib/mcp-server");
  const byCondition: Record<string, ReadTool[]> = {};
  for (const condition of CONDITIONS) {
    input.setActor(condition.actor);
    const served: ReadTool[] = [];
    await registerAllCapabilities(
      recordingServer((name, config) => {
        const provenance = readPrimitiveProvenance(config);
        const owner =
          provenance.kind === "resolved" && provenance.provenance.dispatchTarget?.kind !== "host"
            ? provenance.provenance.ownerPackage
            : input.moduleOwner();
        if (owner) served.push({ owner, name, statement: readOutwardStatement(config).statement });
      }),
    );
    byCondition[condition.label] = served;
  }
  input.setActor(null);
  return byCondition;
}

/** The extension registrations of every condition, joined. */
export const joined = (byCondition: Record<string, ReadTool[]>): ReadTool[] => Object.values(byCondition).flat();
