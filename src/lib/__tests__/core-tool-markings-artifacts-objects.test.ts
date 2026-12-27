/**
 * Core's own tools declare the five markings with these values (cinatra#6471, second
 * stage: artifacts, context, approvals, the memory proposal, objects, change sets and
 * memory recall).
 *
 * scripts/audit/tool-markings-gate.mjs checks that a tool declares the markings, not that
 * they are true. This file pins the value each tool was reviewed with, as the
 * registrations make them: a changed value, a missing `annotations` object or a new tool
 * of these registries fails until the table is changed with it.
 */
// red-first-expect: expected undefined to be false
// red-first-pin: a core tool's plan, and so its chat class, is the same with and without the markings
import { describe, expect, it } from "vitest";

import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration } from "@cinatra-ai/mcp-server/capability-plan";
import { registerApprovalsPrimitives } from "@/lib/approvals/approvals-mcp";
import { registerContextPrimitives } from "@/lib/artifacts/context-mcp";
import { registerArtifactPrimitives } from "@/lib/artifacts/mcp";
import { registerMemoryPromotionPrimitives } from "@/lib/memory/mcp";
import { registerObjectsPrimitives } from "../../../packages/objects/src/mcp/registry";

type Registered = Record<string, { annotations?: unknown }>;

/** Each registration a registry makes, by tool name. */
function registrationsOf(register: (server: never) => void): Registered {
  const seen: Registered = {};
  register({
    registerTool: (name: string, config: { annotations?: unknown }) => {
      seen[name] = config;
    },
  } as never);
  return seen;
}

const markingsOf = (register: (server: never) => void) =>
  Object.fromEntries(Object.entries(registrationsOf(register)).map(([name, config]) => [name, config.annotations]));

/** A tool that only reads; `openWorldHint` when it reads a system outside this instance. */
const reads = (title: string, openWorldHint = false) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint });

/** A tool that writes, with the hints that are true for it. */
const writes = (title: string, ...hints: ("destructiveHint" | "idempotentHint" | "openWorldHint")[]) => ({
  title,
  readOnlyHint: false,
  destructiveHint: hints.includes("destructiveHint"),
  idempotentHint: hints.includes("idempotentHint"),
  openWorldHint: hints.includes("openWorldHint"),
});

describe("the markings of core's artifact, context, approval, memory and object tools", () => {
  it("the artifact tools", () => {
    expect(markingsOf(registerArtifactPrimitives)).toStrictEqual({
      artifacts_list: reads("List artifacts"),
      artifacts_get: reads("Read an artifact"),
      artifacts_tombstone: writes("Delete an artifact", "destructiveHint", "idempotentHint"),
      artifact_assertion_list: reads("List type assignments"),
      artifact_assertion_get: reads("Read a type assignment"),
      artifact_representation_list: reads("List artifact revisions"),
      artifact_representation_get: reads("Read an artifact revision"),
      artifact_representation_latest: reads("Read the latest artifact revision"),
      artifact_extension_search: reads("Search artifact extensions"),
      artifact_extension_get: reads("Read an artifact extension"),
      artifact_authoring_emit: writes("Create an artifact"),
      artifact_authoring_chain_get: reads("Read an authoring chain"),
      artifact_promote_request: writes("Request wider artifact access"),
    });
  });

  it("the context tools: resolving a slot stores snapshots, so it is a write", () => {
    expect(markingsOf(registerContextPrimitives)).toStrictEqual({
      context_resolve: writes("Resolve a context slot", "idempotentHint"),
      context_list_eligible_assertions: reads("List eligible type assignments"),
    });
  });

  it("the approval tools reach the marketplace, and only the decision writes", () => {
    expect(markingsOf(registerApprovalsPrimitives)).toStrictEqual({
      approvals_list: reads("List approvals", true),
      approvals_get: reads("Read an approval", true),
      approvals_decide: writes("Decide an approval", "destructiveHint", "openWorldHint"),
    });
  });

  it("the memory proposal adds a request", () => {
    expect(markingsOf(registerMemoryPromotionPrimitives)).toStrictEqual({
      memory_promote_request: writes("Request wider memory access"),
    });
  });

  it("the object, change set and memory recall tools", () => {
    expect(markingsOf(registerObjectsPrimitives)).toStrictEqual({
      objects_save: writes("Save an object", "destructiveHint"),
      objects_list: reads("List objects"),
      objects_get: reads("Read an object"),
      objects_update: writes("Update an object", "destructiveHint"),
      objects_delete: writes("Delete an object", "destructiveHint", "idempotentHint"),
      objects_classify: writes("Classify data"),
      objects_types_list: reads("List object types"),
      memory_recall: reads("Recall memory"),
      change_set_undo: writes("Undo a change set", "destructiveHint", "openWorldHint"),
      object_version_restore: writes("Restore an object version", "destructiveHint", "openWorldHint"),
      change_set_get: reads("Read a change set"),
      change_set_list: reads("List change sets"),
      object_history_list: reads("List object history"),
      change_set_eligibility_get: reads("Check if a change set can be undone"),
      freshness_check_for_change_set: writes("Check remote content for changes", "openWorldHint"),
      remote_effect_attempts_list_for_change_set: reads("List remote restore attempts"),
      remote_effect_attempt_retry: writes("Retry a remote restore", "destructiveHint", "openWorldHint"),
    });
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const all: Registered = {
      ...registrationsOf(registerArtifactPrimitives),
      ...registrationsOf(registerContextPrimitives),
      ...registrationsOf(registerApprovalsPrimitives),
      ...registrationsOf(registerMemoryPromotionPrimitives),
      ...registrationsOf(registerObjectsPrimitives),
    };
    expect(Object.keys(all)).toHaveLength(36);
    const host = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
    for (const [name, config] of Object.entries(all)) {
      const { annotations: _markings, ...unmarked } = config;
      // The marking's own answer (`onlyReads`, cinatra#6459) is no part of the chat class.
      const { onlyReads: _reads, ...plan } = planPrimitiveRegistration({ name, config, order: 0, host });
      const { onlyReads, ...unmarkedPlan } = planPrimitiveRegistration({ name, config: unmarked, order: 0, host });
      expect(onlyReads, name).toBe(false);
      expect(plan, name).toStrictEqual(unmarkedPlan);
    }
  });
});
