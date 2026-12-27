/**
 * Core's own skill and extension tools declare the five markings with these values
 * (cinatra#6471, third stage).
 *
 * scripts/audit/tool-markings-gate.mjs checks that a tool declares the markings, not that
 * they are true. This file pins the value each tool was reviewed with, as the
 * registrations make them: a changed value, a missing `annotations` object or a new tool
 * of these registries fails until the table is changed with it.
 *
 * The third case holds the markings against core's classification table: a tool whose
 * action there writes never declares itself a read. The last case pins that a marking on a
 * core registration does not decide what the delegated chat may call.
 */
// red-first-expect: expected undefined to be false
// red-first-pin: a tool that core's classification table counts as a write does not declare itself a read
// red-first-pin: a core tool's plan, and so its chat class, is the same with and without the markings
import { describe, expect, it } from "vitest";

import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration } from "@cinatra-ai/mcp-server/capability-plan";
import { PRIMITIVE_CLASSIFICATIONS } from "@/lib/authz/inventory-augment";
import { registerExtensionsPrimitives } from "../../../packages/extensions/src/mcp/registry";
import { registerSkillsPrimitives } from "../../../packages/skills/src/mcp/registry";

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

type Hints = { destructive: boolean; idempotent: boolean; openWorld: boolean };

/** A tool that stores nothing. */
const reads = (title: string, openWorldHint = false) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint });
/** A tool that stores something, or that core counts as a write. */
const writes = (title: string, { destructive, idempotent, openWorld }: Hints) => ({
  title,
  readOnlyHint: false,
  destructiveHint: destructive,
  idempotentHint: idempotent,
  openWorldHint: openWorld,
});
/** A repeat can leave something more or something else behind: a revision, a job, an audit row, a new result. */
const NOT_REPEATABLE: Hints = { destructive: true, idempotent: false, openWorld: true };

describe("the markings of core's skill and extension tools", () => {
  it("a skill tool reads only when it stays off the catalog sync", () => {
    expect(markingsOf(registerSkillsPrimitives)).toStrictEqual({
      // These read the stored catalog snapshot, or the schedule row.
      skills_catalog_list: reads("List catalog skills"),
      skills_library_list: reads("Search the skill library"),
      skills_personal_list: reads("List personal skills"),
      skills_personal_list_for_agent: reads("List an agent's personal skills"),
      skills_personal_get: reads("Read a personal skill"),
      skills_match_schedule_get: reads("Read the skill match schedule"),
      skills_packages_list: reads("List skill packages"),
      skills_installed_list: reads("List installed skills"),
      skills_installed_get: reads("Read an installed skill"),
      skills_installed_resolve_for_agent: reads("Resolve an agent's skills"),
      skills_recommend_for_task: reads("Recommend skills for a task"),
      // Answers with a count, but reaches the catalog sync, which writes and can queue another job on a repeat.
      skills_matches_refresh: writes("Refresh skill matches", NOT_REPEATABLE),
      // These change something on purpose.
      skills_personal_upsert: writes("Save a personal skill", NOT_REPEATABLE),
      skills_personal_delete: writes("Delete a personal skill", NOT_REPEATABLE),
      skills_personal_skill_create_or_update: writes("Write a personal skill from prompts", NOT_REPEATABLE),
      skills_installed_upsert: writes("Update an installed skill", NOT_REPEATABLE),
      skills_packages_install_from_github: writes("Install a skill package", NOT_REPEATABLE),
      skills_packages_uninstall: writes("Uninstall a skill package", NOT_REPEATABLE),
      skills_match_schedule_set: writes("Set the skill match schedule", { destructive: true, idempotent: true, openWorld: false }),
      skills_match_batch_run_now: writes("Start a skill match run", NOT_REPEATABLE),
      skills_match_evaluate_pair: writes("Evaluate a skill match", NOT_REPEATABLE),
      // Its only outside call goes to the configured language model, which is not the open world.
      skills_match_batch_cancel: writes("Cancel a skill match run", { destructive: true, idempotent: false, openWorld: false }),
    });
  });

  it("only the extension search reads, and every extension tool reaches the registry", () => {
    expect(markingsOf(registerExtensionsPrimitives)).toStrictEqual({
      extensions_search: reads("Search extensions", true),
      extensions_install: writes("Install an extension", NOT_REPEATABLE),
      extensions_update: writes("Update an extension", NOT_REPEATABLE),
      extensions_uninstall: writes("Uninstall an extension", NOT_REPEATABLE),
      extensions_archive: writes("Archive an extension", NOT_REPEATABLE),
      extensions_restore: writes("Restore an extension", NOT_REPEATABLE),
      extensions_force_delete: writes("Force delete an extension", NOT_REPEATABLE),
      // A dry run that stores nothing; core's classification table counts it as an uninstall.
      extensions_purge: writes("Plan an extension purge", { destructive: false, idempotent: true, openWorld: true }),
      extensions_purge_execute: writes("Purge an extension", NOT_REPEATABLE),
      extensions_registry_unpublish: writes("Deprecate an extension version", NOT_REPEATABLE),
      extensions_registry_delete: writes("Delete an extension version", NOT_REPEATABLE),
    });
  });

  it("a tool that core's classification table counts as a write does not declare itself a read", () => {
    const all = { ...markingsOf(registerSkillsPrimitives), ...markingsOf(registerExtensionsPrimitives) };
    const readsAgainstTheTable = Object.entries(all)
      .filter(([, markings]) => (markings as { readOnlyHint?: boolean } | undefined)?.readOnlyHint === true)
      .filter(([name]) => !["read", "list"].includes(PRIMITIVE_CLASSIFICATIONS[name]?.action ?? "none"))
      .map(([name]) => name);
    expect(readsAgainstTheTable).toStrictEqual([]);
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const all: Registered = { ...registrationsOf(registerSkillsPrimitives), ...registrationsOf(registerExtensionsPrimitives) };
    expect(Object.keys(all)).toHaveLength(33);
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
