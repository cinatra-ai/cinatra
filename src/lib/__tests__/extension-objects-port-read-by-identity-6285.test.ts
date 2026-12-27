/**
 * ONE RECORD BY ITS IDENTITY FOR A FLOW STEP (cinatra#6285).
 *
 * `objects_read` with `{ type, identity }` reads one record of a type the run's
 * own pinned declaration admits, of the run's organisation and of ANY of its
 * runs, through the host's own `objects_get` under the actor the passthrough
 * built for the run. Every outside read is injected through the port's `deps`;
 * the `objects_get` stand-in answers only rows of the actor's organisation and
 * scope, as the real one does, so the suite pins that the read hands the run's
 * own actor to it and adds nothing to what it answers.
 *
 * Every package and type is under a fixture scope.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-objects-port-read-by-identity-6285.test.ts
 *
 * Before the change the read is not exported yet:
 * red-first-expect: is not a function
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ArbitrableClaim } from "@cinatra-ai/objects/claims";

import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import { AuthzError } from "@/lib/authz/errors";
import { readExtensionObjectByIdentity } from "@/lib/extension-objects-port";

afterEach(() => {
  vi.restoreAllMocks();
});

const ORG = "org-fixture";
const OTHER_ORG = "org-fixture-other";
const CALLER = "@fixture-scope/fixture-tool-pack";
const DECLARED_ARTIFACTS = "@fixture-scope/fixture-artifacts";
const UNDECLARED_ARTIFACTS = "@fixture-scope/other-artifacts";
const BINDING = `${DECLARED_ARTIFACTS}:binding`;
const KEYLESS = `${DECLARED_ARTIFACTS}:keyless`;
const UNREGISTERED = `${DECLARED_ARTIFACTS}:unregistered`;
const OTHER_BINDING = `${UNDECLARED_ARTIFACTS}:binding`;

const RUN = { id: "run-fixture-later", orgId: ORG, runBy: "user-fixture" };
const ACTOR: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-fixture",
  organizationId: ORG,
  platformRole: "member",
  authSource: "a2a",
  policyVersion: POLICY_VERSION,
};
/** The primitive actor the passthrough built for the run (its scope ceiling rides in `oboCeiling`). */
const SAVE_ACTOR = {
  actorType: "human",
  userId: "user-fixture",
  source: "a2a",
  orgId: ORG,
  oboCeiling: { scope: "personal" },
} as never;

const edge = (packageName: string, kind: string) => ({
  packageName,
  kind,
  edgeType: "runtime",
  versionConstraint: { kind: "semver-range", range: "^1.0.0" },
  requirement: "required",
});
const AGENT_CINATRA: Record<string, unknown> = {
  apiVersion: "cinatra.ai/v1",
  kind: "agent",
  dependencies: [edge(DECLARED_ARTIFACTS, "artifact")],
};
const claim = (objectTypeId: string, extensionPackage: string): ArbitrableClaim => ({
  id: `claim-${objectTypeId}`,
  scope: "platform",
  objectTypeId,
  claimKind: "dedicated",
  status: "active",
  extensionPackage,
  extensionVersion: "1.0.0",
  generation: 1,
});
const CLAIMS: readonly ArbitrableClaim[] = [
  claim(BINDING, DECLARED_ARTIFACTS),
  claim(KEYLESS, DECLARED_ARTIFACTS),
  claim(UNREGISTERED, DECLARED_ARTIFACTS),
  claim(OTHER_BINDING, UNDECLARED_ARTIFACTS),
];
const keyOf = (data: Record<string, unknown>) =>
  typeof data.key === "string" && data.key !== "" ? data.key : null;
const TYPES: Record<string, { identityKey?: (data: Record<string, unknown>) => string | null }> = {
  [BINDING]: { identityKey: keyOf },
  [KEYLESS]: {},
  [OTHER_BINDING]: { identityKey: keyOf },
};

/** The id the save mints: bound to the organisation, as the real one is. */
const idFor = (type: string, data: Record<string, unknown>, orgId: string) => {
  const key = keyOf(data);
  return key ? `obj:${orgId}:${type}:${key}` : null;
};

type StoredRow = { version: number; id: string; type: string; orgId: string; runId: string; scope: string; data: Record<string, unknown> };
/** Written by an EARLIER run of the same organisation, and one of another organisation. */
const ROWS: StoredRow[] = [
  { id: idFor(BINDING, { key: "p-1" }, ORG)!, type: BINDING, version: 9, orgId: ORG, runId: "run-fixture-first", scope: "personal", data: { key: "p-1", board: "b-1" } },
  { id: idFor(BINDING, { key: "p-2" }, OTHER_ORG)!, type: BINDING, version: 9, orgId: OTHER_ORG, runId: "run-other", scope: "personal", data: { key: "p-2" } },
  { id: idFor(BINDING, { key: "p-team" }, ORG)!, type: BINDING, version: 9, orgId: ORG, runId: "run-fixture-first", scope: "team", data: { key: "p-team" } },
];

/** The `objects_get` stand-in: org-scoped, and a row outside the actor's ceiling is refused 404-hidden. */
function fakeObjectsGet(calls: Array<{ input: unknown; actor: Record<string, unknown> }>) {
  return async (request: { input: { objectId: string }; actor: Record<string, unknown> }) => {
    calls.push({ input: request.input, actor: request.actor });
    const row = ROWS.find((r) => r.id === request.input.objectId && r.orgId === request.actor.orgId);
    if (!row) return { object: null };
    const ceiling = (request.actor.oboCeiling as { scope?: string } | undefined)?.scope;
    if (ceiling && ceiling !== row.scope) throw new AuthzError({ statusCode: 404, reason: "hidden" });
    return { object: { id: row.id, type: row.type, version: row.version, data: row.data } };
  };
}

function readBy(
  request: Record<string, unknown>,
  opts: { saveActor?: unknown; actor?: ActorContext | null; cinatra?: Record<string, unknown> } = {},
) {
  const calls: Array<{ input: unknown; actor: Record<string, unknown> }> = [];
  const idCalls: Array<{ type: string; orgId: string }> = [];
  const audit = vi.fn(async () => {});
  const result = readExtensionObjectByIdentity(
    {
      packageName: CALLER,
      packageVersion: "1.2.3",
      cinatra: opts.cinatra ?? AGENT_CINATRA,
      run: RUN,
      actor: opts.actor === null ? undefined : (opts.actor ?? ACTOR),
      ...("saveActor" in opts ? (opts.saveActor ? { saveActor: opts.saveActor as never } : {}) : { saveActor: SAVE_ACTOR }),
    },
    request,
    {
      readClaims: () => CLAIMS,
      resolveType: (t) => TYPES[t] ?? null,
      collectHandlers: async () => ({ objects_get: fakeObjectsGet(calls) }),
      objectIdForIdentity: (type, data, orgId) => {
        idCalls.push({ type, orgId });
        return idFor(type, data, orgId);
      },
      audit,
    },
  );
  return { result, calls, idCalls, audit };
}

const NOT_READABLE = /^extension_tool: objects\.read: no object of the type ".*" with this identity can be read in this organisation$/;

describe("readExtensionObjectByIdentity (cinatra#6285)", () => {
  it("finds a record another run of the same organisation saved", async () => {
    const { result, calls, idCalls } = readBy({ type: BINDING, identity: { key: "p-1" } });
    await expect(result).resolves.toEqual({
      objectId: idFor(BINDING, { key: "p-1" }, ORG),
      type: BINDING,
      version: 9,
      data: { key: "p-1", board: "b-1" },
    });
    // The id is minted in the RUN's organisation, and the read goes through objects_get under the run's own actor.
    expect(idCalls).toEqual([{ type: BINDING, orgId: ORG }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({ objectId: idFor(BINDING, { key: "p-1" }, ORG) });
    expect(calls[0]!.actor).toMatchObject({ orgId: ORG, oboCeiling: { scope: "personal" }, runId: RUN.id });
  });

  it("refuses a record of another organisation: the identity names no row of this one", async () => {
    const { result } = readBy({ type: BINDING, identity: { key: "p-2" } });
    await expect(result).rejects.toThrow(NOT_READABLE);
  });

  it("respects the run's scope: a record outside its ceiling is refused as a missing one", async () => {
    const { result, calls } = readBy({ type: BINDING, identity: { key: "p-team" } });
    await expect(result).rejects.toThrow(NOT_READABLE);
    expect(calls).toHaveLength(1);
  });

  it("refuses a type the run's declaration does not admit, and reads nothing", async () => {
    const { result, calls, idCalls } = readBy({ type: OTHER_BINDING, identity: { key: "p-1" } });
    await expect(result).rejects.toThrow(/declares no artifact dependency that owns/);
    expect(calls).toHaveLength(0);
    expect(idCalls).toHaveLength(0);
  });

  it("refuses a type this process does not hold, and one with no identity key", async () => {
    await expect(readBy({ type: UNREGISTERED, identity: { key: "p-1" } }).result).rejects.toThrow(
      /is not a type this process holds/,
    );
    await expect(readBy({ type: KEYLESS, identity: { key: "p-1" } }).result).rejects.toThrow(
      /declares no identity key/,
    );
  });

  it("refuses fields that give no identity, and reads nothing", async () => {
    const { result, calls } = readBy({ type: BINDING, identity: { other: "x" } });
    await expect(result).rejects.toThrow(/gives these fields no identity/);
    expect(calls).toHaveLength(0);
  });

  for (const key of ["externalId", "external_id", "cinatraAgentRunId", "boundRun"]) {
    it(`refuses a host-set key in the identity (${key}), and reads nothing`, async () => {
      const { result, calls } = readBy({ type: BINDING, identity: { key: "p-1", nested: { [key]: "x" } } });
      await expect(result).rejects.toThrow(/is set by the host and may not stand anywhere in `identity`/);
      expect(calls).toHaveLength(0);
    });
  }

  it("refuses without the run's own primitive actor rather than reading under a wider one", async () => {
    const { result, calls } = readBy({ type: BINDING, identity: { key: "p-1" } }, { saveActor: undefined });
    await expect(result).rejects.toThrow(/the run carries no actor context to read under/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a run that carries no actor context, and a package that is no agent", async () => {
    await expect(readBy({ type: BINDING, identity: { key: "p-1" } }, { actor: null }).result).rejects.toThrow(
      /the run carries no actor context/,
    );
    await expect(
      readBy({ type: BINDING, identity: { key: "p-1" } }, { cinatra: { ...AGENT_CINATRA, kind: "connector" } }).result,
    ).rejects.toThrow(/is no agent package/);
  });

  for (const bad of [{ type: "", identity: { key: "p-1" } }, { type: BINDING }, { type: BINDING, identity: "p-1" }]) {
    it(`refuses a request it cannot read (${JSON.stringify(bad)})`, async () => {
      const { result, calls } = readBy(bad);
      await expect(result).rejects.toThrow(/^extension_tool: objects\.read: `(type|identity)` must be/);
      expect(calls).toHaveLength(0);
    });
  }
});
