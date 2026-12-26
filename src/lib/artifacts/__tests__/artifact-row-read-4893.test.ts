/**
 * The authorised artifact row read of `getArtifact`, in `../artifact-read`
 * (cinatra#4893): the row read with the actor's ownership filter, the artifact
 * type check and the canonical `object.read` decision, in that order, with the
 * real authorization kernel. The object store is a fixture (no database).
 *
 *   pnpm exec vitest run src/lib/artifacts/__tests__/artifact-row-read-4893.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const getObjectById = vi.fn();

vi.mock("@/lib/objects-store", () => ({
  getObjectById: (...a: unknown[]) => getObjectById(...a),
}));
vi.mock("@/lib/register-all-object-types", () => ({
  registerAllObjectTypes: vi.fn(),
}));

import type { ActorContext } from "@/lib/authz/actor-context";
import { SEMANTIC_ARTIFACT_OBJECT_TYPE } from "@cinatra-ai/artifacts";
import * as artifactRead from "../artifact-read";

const ORG = "org-A";

type RowRead = (input: {
  artifactId: string;
  orgId: string | null;
  actor?: ActorContext;
  allowDeleted?: boolean;
}) => unknown;

function rowRead(): RowRead {
  return (artifactRead as Record<string, unknown>).readArtifactRowForActor as RowRead;
}

function row(over: Record<string, unknown> = {}) {
  return {
    id: "a1",
    type: SEMANTIC_ARTIFACT_OBJECT_TYPE,
    data: {},
    orgId: ORG,
    ownerLevel: "organization",
    ownerId: ORG,
    visibility: "org",
    projectId: null,
    ...over,
  };
}

function member(over: Partial<ActorContext> = {}): ActorContext {
  return {
    principalType: "HumanUser",
    principalId: "u1",
    organizationId: ORG,
    orgRole: "member",
    platformRole: "member",
    authSource: "ui",
    policyVersion: "test",
    ...over,
  } as ActorContext;
}

beforeEach(() => {
  getObjectById.mockReset();
});

describe("the authorised artifact row read", () => {
  it("answers the row for an actor with object.read, read through the actor's ownership filter", () => {
    // red-first-expect: is not a function
    const rec = row();
    getObjectById.mockReturnValue(rec);
    const actor = member();
    expect(rowRead()({ artifactId: "a1", orgId: ORG, actor, allowDeleted: true })).toBe(rec);
    expect(getObjectById).toHaveBeenCalledWith("a1", { orgId: ORG }, actor, { allowDeleted: true });
  });

  it("refuses an actor without object.read although the store returned the row", () => {
    // red-first-expect: is not a function
    getObjectById.mockReturnValue(row());
    const serviceAccount = member({
      principalType: "ServiceAccount",
      principalId: "svc-1",
      orgRole: undefined,
    } as Partial<ActorContext>);
    expect(rowRead()({ artifactId: "a1", orgId: ORG, actor: serviceAccount })).toBeNull();
  });

  it("refuses an object that is not of an artifact type, also for an actor with object.read", () => {
    // red-first-expect: is not a function
    getObjectById.mockReturnValue(row({ type: "@example-org/notes:note" }));
    expect(rowRead()({ artifactId: "a1", orgId: ORG, actor: member() })).toBeNull();
  });

  it("answers nothing for a row the store does not return", () => {
    // red-first-expect: is not a function
    getObjectById.mockReturnValue(null);
    expect(rowRead()({ artifactId: "a1", orgId: ORG, actor: member() })).toBeNull();
  });
});
