// The rule manifest.agent-context-slots-invalid (cinatra#7743): the check of an
// extension package refuses a wrong context slot and names it, also in a flow
// inside the flow; and no pinned extension has a wrong one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { KNOWN_KINDS } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../audit/lib/assert-extensions-cloned.mjs";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const RULE = "manifest.agent-context-slots-invalid";

const slot = (slotId, entries) => ({
  slotId, acceptedArtifactExtensions: entries, selectionMode: "interactive", resolutionMode: "override",
});
const flow = (slots, inside = {}) => ({
  component_type: "Flow", id: "made-up-flow", nodes: [], start_node: { $component_ref: "start" },
  metadata: { cinatra: { contextSlots: slots } }, $referenced_components: inside,
});
const slotFindings = (oas) => {
  const files = {
    "package.json": JSON.stringify({
      name: "@example-org/made-up-agent", version: "0.1.0", license: "MIT", files: ["cinatra"],
      cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent" },
    }),
    "cinatra/oas.json": JSON.stringify(oas),
  };
  const list = Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));
  return checkExtensionFiles(list).findings.filter((finding) => finding.rule === RULE);
};

/** The packages the CI run with the required extensions alone still has. */
const readRequired = () =>
  new Set(JSON.parse(readFileSync(join(ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));

/**
 * The flow of a pinned package that is an agent by its manifest, null for
 * another kind; both files as of the locked commit. A manifest that is missing
 * or invalid, and an agent whose flow file is missing or no JSON object, are
 * errors that name the file.
 */
const readPinnedFlow = (root, name, sha) => {
  const { dir, rel } = packCheckout(root, name, sha);
  const files = packFiles(dir, sha, rel);
  const read = (path) => readPinnedJson(dir, sha, files.find((entry) => entry.rel === path), `${rel}/${path}`);
  const manifest = read("package.json");
  if (manifest?.name !== name || !KNOWN_KINDS.includes(manifest.cinatra?.kind)) {
    throw new Error(`${rel}/package.json at the pinned commit names no package ${name} of a known kind`);
  }
  if (manifest.cinatra.kind !== "agent") return null;
  const oas = read("cinatra/oas.json");
  if (oas === null || typeof oas !== "object" || Array.isArray(oas)) throw new Error(`${rel}/cinatra/oas.json at the pinned commit is no flow`);
  return oas;
};

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const NAME = "@example-org/made-up-agent";
/** Commits `files` as the made-up package and reads its flow at that commit. */
const readCommitted = (files) => {
  const root = mkdtempSync(join(tmpdir(), "context-slots-7743-"));
  roots.push(root);
  const dir = join(root, "extensions", NAME.slice(1));
  mkdirSync(join(dir, "cinatra"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "made up");
  for (const [path, data] of Object.entries(files)) writeFileSync(join(dir, path), typeof data === "string" ? data : JSON.stringify(data));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "pin");
  return readPinnedFlow(root, NAME, git("rev-parse", "HEAD").trim());
};
const manifestOf = (kind, name = NAME) => ({ name, cinatra: { kind } });

describe("the context slots of an agent package", () => {
  it("takes package names -7743", () => {
    const good = slot("voice", ["@example-org/voice-artifact", "@example-org/idea-artifact"]);
    expect(slotFindings(flow([good], { inner: flow([good]) }))).toEqual([]);
    // Without this the empty answer above would prove nothing.
    expect(slotFindings(flow([slot("voice", [{}])]))).toHaveLength(1);
  });

  it("refuses a wrong entry and names the slot -7743", () => {
    expect(slotFindings(flow([slot("voice", ["@example-org/voice-artifact"]), slot("ideas", [{}])]))).toEqual([{
      rule: RULE,
      file: "cinatra/oas.json",
      detail: 'context slot "ideas": acceptedArtifactExtensions[0] must be a package name',
    }]);
  });

  it("refuses it in a flow inside the flow -7743", () => {
    const oas = flow([slot("voice", ["@example-org/voice-artifact"])], { inner: flow([slot("deep", [""])]) });
    expect(slotFindings(oas).map((finding) => finding.detail)).toEqual([
      'context slot "deep": acceptedArtifactExtensions[0] must be a package name',
    ]);
  });

  it("refuses a slot id that is declared twice, also in a flow inside the flow -7743", () => {
    const twice = [slot("voice", ["@example-org/voice-artifact"]), slot("voice", ["@example-org/idea-artifact"])];
    const details = (oas) => slotFindings(oas).map((finding) => finding.detail);
    expect(details(flow(twice))).toEqual(['context slot "voice": is declared twice']);
    expect(details(flow([], { inner: flow(twice) }))).toEqual(['context slot "voice": is declared twice']);
  });

  it("reads the slots of a flow, not a field of the same name in other data -7743", () => {
    const inner = flow("no list");
    const data = { title: "made-up data", metadata: { cinatra: { contextSlots: "no list" } } };
    expect(slotFindings(flow([], { inner })).map((finding) => finding.detail)).toEqual(["contextSlots must be a list"]);
    expect(slotFindings(flow([], { data }))).toEqual([]);
  });

  // red-first-pin: reads the flow of an agent, and none of another kind -7743
  it("reads the flow of an agent, and none of another kind -7743", () => {
    expect(readCommitted({ "package.json": manifestOf("agent"), "cinatra/oas.json": flow([]) })).toEqual(flow([]));
    expect(readCommitted({ "package.json": manifestOf("connector") })).toBeNull();
    expect(readCommitted({ "package.json": manifestOf("connector"), "cinatra/oas.json": flow([]) })).toBeNull();
  });

  // Each wrong manifest is refused with and without a flow file beside it.
  const noPackage = "extensions/example-org/made-up-agent/package.json at the pinned commit names no package @example-org/made-up-agent of a known kind";
  const wrongManifests = {
    "no manifest": [undefined, "extensions/example-org/made-up-agent/package.json is missing"],
    "a manifest that is not JSON": ["{", "extensions/example-org/made-up-agent/package.json at the pinned commit is not JSON"],
    "a manifest that is no object": ["null", noPackage],
    "a manifest of another package": [manifestOf("agent", "@example-org/other-agent"), noPackage],
    "a manifest without a kind": [{ name: NAME }, noPackage],
    "a manifest of an unknown kind": [manifestOf("agnet"), noPackage],
  };
  const flowFile = { "cinatra/oas.json": flow([]) };
  it.each([
    ...Object.entries(wrongManifests).flatMap(([title, [data, message]]) => {
      const files = data === undefined ? {} : { "package.json": data };
      return [[title, files, message], [`${title}, beside a flow file`, { ...files, ...flowFile }, message]];
    }),
    ["an agent's manifest and no flow file", { "package.json": manifestOf("agent") }, "extensions/example-org/made-up-agent/cinatra/oas.json is missing"],
    ...["null", "[]", '"text"'].map((text) => [
      `an agent's manifest and the flow file ${text}`, { "package.json": manifestOf("agent"), "cinatra/oas.json": text },
      "extensions/example-org/made-up-agent/cinatra/oas.json at the pinned commit is no flow",
    ]),
  ])("refuses by name a pinned package with %s -7743", (_title, files, message) => {
    expect(() => readCommitted(files)).toThrow(message);
  });

  // Every package of both extension locks, read at its locked commit. A package
  // that is missing or cannot be read, a wrong manifest and an agent without a
  // flow fail the test. Only the CI run with the required extensions alone
  // may leave out the others.
  // red-first-pin: finds nothing wrong in any pinned extension -7743
  it("finds nothing wrong in any pinned extension -7743", () => {
    const requiredOnly = requiredOnlyTree();
    const required = readRequired();
    const flows = [];
    for (const { name, sha } of pinnedPacks(ROOT)) {
      if (requiredOnly && !required.has(name) && !existsSync(join(ROOT, "extensions", name.slice(1)))) continue;
      const oas = readPinnedFlow(ROOT, name, sha);
      if (oas !== null) flows.push({ name, oas });
    }
    // No required extension has a context slot today; the full tree has some.
    if (!requiredOnly) expect(flows.filter(({ oas }) => oas.metadata?.cinatra?.contextSlots?.length > 0).length).toBeGreaterThan(0);
    expect(flows.flatMap(({ name, oas }) => slotFindings(oas).map(({ detail }) => `${name}: ${detail}`))).toEqual([]);
  });
});
