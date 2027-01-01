// cinatra#7014: what the answer of an install says of the extension check: the shape and its
// limits, and the answer of the install tool.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import { FIXES } from "../../check/src/result.mjs";

const registry = vi.hoisted(() => ({ resolved: vi.fn(), install: vi.fn(), rows: [] as Array<Record<string, unknown>> }));
vi.mock("@cinatra-ai/registries", async (importOriginal) => ({ ...(await importOriginal<object>()), getPublishedExtensionSummary: registry.resolved }));
vi.mock("../index", () => ({ extensionRegistry: {} }));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageNames: async (names: string[]) =>
    new Map(names.map((name) => [name, registry.rows.filter((row) => row.packageName === name)])),
}));
vi.mock("@/lib/extension-install-batch", () => ({ installExtensionWithDependencies: registry.install }));

import { createExtensionsPrimitiveHandlers } from "../mcp/handlers";

// Imported per call, so that without the module each test fails for that reason.
// red-first-expect: Cannot find module
const answerOf = async () => import("../install-check-answer");

const ROOT = "@acme/root-connector";
const storeDir = mkdtempSync(join(tmpdir(), "check-answer-"));
mkdirSync(join(storeDir, "src"));
writeFileSync(join(storeDir, "src/a.mjs"), "");
writeFileSync(join(storeDir, "package.json"), "{}");
writeFileSync(join(storeDir, "src/\u202Eb.mjs"), "");
const LONG_FOLDER = `${"a".repeat(200)}/`.repeat(3);
mkdirSync(join(storeDir, LONG_FOLDER), { recursive: true });
writeFileSync(join(storeDir, LONG_FOLDER, "a.mjs"), "");
afterAll(() => rmSync(storeDir, { recursive: true, force: true }));

const SECRET = "made-up-secret-value";
const warning = (more: Record<string, unknown> = {}) => ({ rule: "manifest.license-missing", severity: "warning" as const, message: `it is "${SECRET}"`, fix: "Set license.", ...more });
const checked = (...warnings: ReturnType<typeof warning>[]) => ({ state: "checked" as const, warnings });

describe("the answer about one package", () => {
  it("has the rule, its fixed sentence and the place, and never the message of the check", async () => {
    const answer = (await answerOf()).installCheckAnswer(ROOT, checked(warning({ file: "src/a.mjs", line: 2 }), warning()), storeDir);
    expect(answer).toEqual({
      state: "checked",
      total: 2,
      warnings: [{ rule: "manifest.license-missing", file: "src/a.mjs", line: 2, sentence: "Set license." }, { rule: "manifest.license-missing", sentence: "Set license." }],
      note: expect.stringContaining("server log"),
    });
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(JSON.stringify(answer)).not.toContain(storeDir);
  });

  it.each([
    ["a name that is no file of the package", SECRET],
    ["a folder", "src"],
    ["a path of the server", join(storeDir, "package.json")],
    ["a path that leaves the package", `../${storeDir.split("/").at(-1)}/package.json`],
    ["a path through a file", "package.json/x"],
    ["a file whose name turns the text around", "src/\u202Eb.mjs"],
    ["a path that is too long", `${LONG_FOLDER}a.mjs`],
  ])("leaves the place out: %s", async (_what, file) => {
    const answer = (await answerOf()).installCheckAnswer(ROOT, checked(warning({ file, line: 3 })), storeDir);
    expect(answer).toMatchObject({ warnings: [{ rule: "manifest.license-missing", sentence: "Set license." }] });
    expect(JSON.stringify(answer)).not.toMatch(/"file"|"line"/);
  });

  it("lists 20 warnings at most and says how many there are", async () => {
    const { installCheckAnswer } = await answerOf();
    const many = (count: number) => installCheckAnswer(ROOT, checked(...Array.from({ length: count }, (_, i) => warning({ rule: `a.r${i}` }))), storeDir);
    expect(many(20)).toMatchObject({ total: 20, warnings: { length: 20 } });
    const answer = many(5000);
    expect(answer).toMatchObject({ total: 5000, warnings: { length: 20, 0: { rule: "a.r0" }, 19: { rule: "a.r19" } } });
  });

  it("cuts a sentence at 500 characters, which no sentence of the check has", async () => {
    const { installCheckAnswer, MOST_CHARACTERS } = await answerOf();
    expect(installCheckAnswer(ROOT, checked(warning({ fix: "a".repeat(501) })), storeDir)).toMatchObject({ warnings: [{ sentence: "a".repeat(500) }] });
    expect(Math.max(...Object.values(FIXES as Record<string, string>).map((fix) => fix.length))).toBeLessThanOrEqual(MOST_CHARACTERS);
  });

  it("has an empty list, a total of 0 and no note only for a check that found nothing", async () => {
    expect((await answerOf()).installCheckAnswer(ROOT, checked(), storeDir)).toEqual({ state: "checked", total: 0, warnings: [] });
  });

  it.each([
    ["could-not-run", { state: "could-not-run" as const }],
    ["stopped-after-20-seconds", { state: "stopped-after-20-seconds" as const }],
    ["not-checked", undefined],
  ])("says that there is no result: %s", async (state, result) => {
    const answer = (await answerOf()).installCheckAnswer(ROOT, result, storeDir);
    expect(answer).toEqual({ state, sentence: expect.stringMatching(/does not mean that the package has no warnings/) });
  });
});

describe("the answer about the packages installed with it", () => {
  const found = (total: number) => ({ state: "checked" as const, total, warnings: [] });

  it("names those with warnings and those without a result, and none that is clean", async () => {
    const none = { state: "could-not-run" as const, sentence: "no result" };
    const checks = [
      { packageName: "@acme/clean", check: found(0) },
      { packageName: "@acme/warned", check: found(3) },
      { packageName: "@acme/unread", check: none },
      { packageName: ROOT, check: found(1) },
    ];
    expect((await answerOf()).installChecks(ROOT, checks)).toEqual({
      checkWarnings: found(1),
      dependencyCheckWarnings: {
        withWarnings: { total: 1, packageNames: ["@acme/warned"] },
        withoutResult: { total: 1, packageNames: ["@acme/unread"] },
      },
    });
  });

  const none = (state: "not-checked" | "could-not-run" | "stopped-after-20-seconds") => ({ state, sentence: "no result" });
  it.each([
    ["warnings, then there already", [found(1), none("not-checked")], ["withWarnings"]],
    ["there already, then warnings", [none("not-checked"), found(1)], ["withWarnings"]],
    ["warnings in both versions", [found(1), found(2)], ["withWarnings"]],
    ["clean, then there already", [found(0), none("not-checked")], []],
    ["never checked", [none("not-checked"), none("not-checked")], ["withoutResult"]],
    ["clean, and a version whose check could not run", [found(0), none("could-not-run")], ["withoutResult"]],
    ["a version whose check stopped, and clean", [none("stopped-after-20-seconds"), found(0)], ["withoutResult"]],
    ["warnings, and a version whose check could not run", [found(1), none("could-not-run")], ["withWarnings", "withoutResult"]],
  ])("names a package once in a list that was installed twice: %s", async (_what, twice, lists) => {
    const answer = (await answerOf()).installChecks(ROOT, [...twice.map((check) => ({ packageName: "@acme/a", check })), { packageName: ROOT, check: found(0) }]);
    const listed = (list: string) => (lists.includes(list) ? { total: 1, packageNames: ["@acme/a"] } : { total: 0, packageNames: [] });
    expect(answer.dependencyCheckWarnings).toEqual({ withWarnings: listed("withWarnings"), withoutResult: listed("withoutResult") });
  });

  it("answers for the package itself with its last check", async () => {
    expect((await answerOf()).installChecks(ROOT, [{ packageName: ROOT, check: found(1) }, { packageName: ROOT, check: found(0) }])).toEqual({ checkWarnings: found(0) });
  });

  it("names 20 at most and says how many there are", async () => {
    const checks = Array.from({ length: 21 }, (_, i) => ({ packageName: `@acme/d${i}`, check: found(1) }));
    expect((await answerOf()).installChecks(ROOT, checks)).toMatchObject({
      checkWarnings: { state: "not-checked" },
      dependencyCheckWarnings: { withWarnings: { total: 21, packageNames: { length: 20 } }, withoutResult: { total: 0, packageNames: [] } },
    });
  });
});

describe("the answer of extensions_install", () => {
  const actor: Actor = { actorType: "model", userId: "user-1", source: "agent", orgId: "org-a" };
  const call = () => createExtensionsPrimitiveHandlers().extensions_install({ packageName: ROOT, packageVersion: "latest" }, actor);
  const peer = (packageName: string) => ({ packageName, kind: "connector", edgeType: "peer", requirement: "required", versionConstraint: { kind: "exact", version: "1.0.0" } });

  beforeEach(() => {
    registry.rows = [{ id: "row-1", packageName: "@acme/there", status: "active", isDefault: true, ownerLevel: "organization", organizationId: "org-a" }];
    const dependencies = [peer("@acme/there"), peer("@acme/missing")];
    registry.resolved.mockReset().mockResolvedValue({ kind: "connector", resolvedVersion: "1.2.0", manifest: { name: ROOT, version: "1.2.0", cinatra: { kind: "connector", dependencies } } });
    registry.install.mockReset();
  });

  it.each([
    ["with a warning", { state: "checked", total: 1, warnings: [{ rule: "manifest.license-missing", file: "package.json", sentence: "Set license." }], note: "a note" }],
    ["with none", { state: "checked", total: 0, warnings: [] }],
    ["whose check could not run", { state: "could-not-run", sentence: "could not run" }],
    ["whose check stopped", { state: "stopped-after-20-seconds", sentence: "stopped" }],
  ])("for a package %s, beside the dependencies that are missing, with one install as before", async (_what, check) => {
    registry.install.mockResolvedValue({ checks: [{ packageName: ROOT, check }] });
    expect(await call()).toEqual({
      success: true,
      packageName: ROOT,
      packageVersion: "1.2.0",
      checkWarnings: check,
      notInstalledDependencies: [{ packageName: "@acme/missing", kind: "connector", edgeType: "peer", requirement: "required", version: "1.0.0" }],
    });
    expect(registry.install.mock.calls).toEqual([[{ packageName: ROOT, version: "1.2.0", actor }]]);
  });
});
