// What the rules and the tarball reader answer for values and faults that a run of the
// check has to tell apart (cinatra#7011).

import { describe, it, expect, vi, afterEach } from "vitest";
import { gzipSync } from "node:zlib";
import { applyConnectorKnownFindingsFloor, checkExtensionFiles, isInScope, modelFactsOf, NODE_IMPORT_CONDITIONS, nodePackageExportsResolve, partitionAgainstBaseline } from "../../../packages/extensions/check/src/index.mjs";
import { checkSubmissionFiles, copyOfBytes, entryFault, submissionFindings } from "../../../packages/extensions/check/src/submission-rules.mjs";
import { readPackageTarball } from "../../../packages/extensions/check/src/read-tarball.mjs";
import { TarballError } from "../../../packages/extensions/check/src/tarball-error.mjs";

const fileList = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));

describe("an export nested too deeply to be resolved", () => {
  it("is never dropped in silence", { timeout: 120_000 }, () => {
    const nested = (depth) => `{"name":"@example-org/sample","version":"0.1.0","cinatra":{"kind":"skill"},"exports":{"./setup-page":${'{"default":'.repeat(depth)}"./x.mjs"${"}".repeat(depth)}}}`;
    const outcomes = new Set();
    // The depth at which the resolution runs out of stack differs from host to host: many are tried.
    for (let depth = 250; depth <= 20_000; depth += 250) {
      try {
        const rules = checkExtensionFiles(fileList({ "package.json": nested(depth) })).findings.map((f) => f.rule);
        outcomes.add(rules.includes("roles.setup-page-export-outside-connector") ? "the finding" : `nothing at depth ${depth}`);
      } catch (error) {
        outcomes.add(error instanceof RangeError ? "a range error" : `${error.message} at depth ${depth}`);
      }
    }
    expect([...outcomes].sort()).toEqual(["a range error", "the finding"]);
  });

  it("goes on to the caller as a range error", () => {
    let target = "./x.mjs";
    for (let depth = 0; depth < 100_000; depth += 1) target = { default: target };
    expect(() => nodePackageExportsResolve({ "./setup-page": target }, "./setup-page", NODE_IMPORT_CONDITIONS)).toThrow(RangeError);
  });
});

describe("what the tarball reader calls a damaged archive", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["an ArrayBuffer", () => new ArrayBuffer(8)],
    ["a text", () => "made-up"],
    ["nothing", () => undefined],
  ])("is not %s given for the bytes", async (_label, make) => {
    await expect(readPackageTarball(make())).rejects.toThrow(new TypeError("The archive must be given as bytes."));
  });

  it("is not an allocation that fails while it reads", async () => {
    const input = gzipSync(Buffer.alloc(1024, 1));
    const toString = Buffer.prototype.toString;
    const failure = new RangeError("Array buffer allocation failed");
    vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (...args) {
      if (this.length === 512 && this[0] === 1) throw failure;
      return toString.apply(this, args);
    });
    await expect(readPackageTarball(input)).rejects.toBe(failure);
  });

  it.each([
    ["no gzip data", () => Buffer.from("made-up")],
    ["cut short", () => gzipSync(Buffer.alloc(1024)).subarray(0, 8)],
  ])("is compressed data that is %s", async (_label, make) => {
    const error = await readPackageTarball(make()).catch((e) => e);
    expect(error).toBeInstanceOf(TarballError);
    expect(error.code).toBe("invalid-archive");
  });
});

describe("the form of an entry of the file list", () => {
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]);
  const whole = () => new Uint8Array(elf).buffer;

  it.each([
    ["a DataView", () => new DataView(whole())],
    ["an ArrayBuffer", whole],
    ["a typed array of wider numbers", () => new Uint16Array(whole())],
    ["a text", () => "made-up"],
    ["a list of numbers", () => [...elf]],
    ["nothing", () => null],
  ])("refuses %s as content", (_label, make) => {
    expect(entryFault("made-up.bin", make())).toBe("the content of made-up.bin is no Uint8Array");
    expect(() => submissionFindings([{ path: "made-up.bin", bytes: make() }])).toThrow("the content of made-up.bin is no Uint8Array; the check fails closed.");
  });

  it("is asked before the path", () => {
    expect(() => submissionFindings([{ path: "../x", bytes: "made-up" }])).toThrow("the content of ../x is no Uint8Array; the check fails closed.");
  });

  it("refuses a path that is no text", () => {
    expect(entryFault(5, elf)).toBe("a path in the file list is no text");
    expect(entryFault("made-up.bin", elf)).toBeNull();
  });

  it("copies a part of a larger buffer as its own bytes", async () => {
    const bytes = new Uint8Array(new Uint8Array([120, 120, ...elf, 121]).buffer, 2, elf.length);
    const copy = copyOfBytes(bytes);
    expect(copy).toEqual(elf);
    expect(copy.buffer).not.toBe(bytes.buffer);
    const files = [{ path: "made-up.bin", bytes }];
    expect(submissionFindings(files).findings.map((f) => f.rule)).toEqual(["install.machine-code"]);
    expect(await checkSubmissionFiles(files)).toEqual(submissionFindings(files));
  });
});

describe("a value of a package file that is no text is read as empty", () => {
  // Such an object cannot be turned into a text or a key.
  const NO_TEXT = () => ({ toString: 1, valueOf: 1 });
  const files = (pkg, more = {}) => fileList({ "package.json": JSON.stringify(pkg), ...Object.fromEntries(Object.entries(more).map(([path, value]) => [path, typeof value === "string" ? value : JSON.stringify(value)])) });
  const named = (cinatra, more = {}) => ({ name: "@example-org/sample", version: "0.1.0", cinatra, ...more });
  const assistant = { assistant: { abiVersion: 1 } };
  const dependency = (kind) => [{ packageName: "@example-org/other", edgeType: "runtime", requirement: "required", versionConstraint: { kind, range: "^1.0.0" } }];

  it.each([
    ["the name of an agent with a flow", (value) => files(named({ kind: "agent" }, { name: value }), { "cinatra/oas.json": {} }), "manifest.license-missing"],
    ["the name of an artifact with a type claim", (value) => files(named({ kind: "artifact", artifact: { objectTypes: [] } }, { name: value })), "manifest.artifact-descriptor-invalid"],
    ["the name of an artifact with a display and no exports", (value) => files(named({ kind: "artifact", artifact: { ui: { abiVersion: 1, renderers: { detail: { entry: "./src/view.ts" } } } } }, { name: value }), { "src/view.ts": "export const a = 1;\n" }), "manifest.artifact-ui-exports-missing"],
    ["the kind of a version constraint", (value) => files(named({ kind: "connector", dependencies: dependency(value) })), "manifest.dependencies-malformed"],
    ["a requested host port of an assistant", (value) => files(named({ kind: "connector", requestedHostPorts: [value] }), { "cinatra/config.json": assistant }), "manifest.requested-host-ports-unknown"],
  ])("%s", async (_label, make, rule) => {
    const where = async (value) => {
      const list = make(value);
      const findings = [...checkExtensionFiles(list).findings, ...(await checkSubmissionFiles(list)).findings];
      return findings.map((f) => `${f.rule} ${f.file}`);
    };
    // Every finding that an empty text gets, and no other.
    const empty = await where("");
    expect(empty).toContain(`${rule} package.json`);
    expect(empty.length).toBeGreaterThan(1);
    expect(await where(NO_TEXT())).toEqual(empty);
  });

  const hard = (rule) => [{ rule, severity: "error", file: "package.json", detail: "d" }];

  it("the name in the known findings of a connector", () => {
    const rule = "env-ban.direct-process-env-access";
    const out = applyConnectorKnownFindingsFloor(named({ kind: "connector" }, { name: NO_TEXT() }), hard(rule), { [`:package.json:${rule}`]: "made-up" });
    expect(out.floored.map((f) => f.floorKey)).toEqual([`:package.json:${rule}`]);
    expect(out.findings).toEqual([]);
  });

  it("the name a recorded baseline is asked for", () => {
    const out = partitionAgainstBaseline(NO_TEXT(), hard("made-up"), { "": { "made-up::package.json": "made-up" } }, false, "b");
    expect(out.known).toHaveLength(1);
    expect(out.blocking).toEqual([]);
  });

  it.each([
    ["an object", { name: {} }],
    ["nothing", {}],
  ])("a package whose name is %s has the key without a name", (_label, pkg) => {
    const rule = "env-ban.direct-process-env-access";
    const floor = applyConnectorKnownFindingsFloor({ ...pkg, cinatra: { kind: "connector" } }, hard(rule), { [`:package.json:${rule}`]: "made-up" });
    expect(floor.floored.map((f) => f.floorKey)).toEqual([`:package.json:${rule}`]);
    const out = partitionAgainstBaseline(pkg.name, hard("made-up"), { "": { "made-up::package.json": "made-up" } }, false, "b");
    expect([out.known.length, out.blocking.length]).toEqual([1, 0]);
  });

  it("a declared library of a model", () => {
    const pkg = named({ kind: "connector", llmProvider: {}, serverExternalPackages: [NO_TEXT(), "made-up"] }, { dependencies: { "": "1", "made-up": "1" } });
    expect(modelFactsOf(pkg, [], () => "").libraries).toEqual(["made-up"]);
  });

  it("an entry of the files field", () => {
    expect(isInScope("src/a.ts", [NO_TEXT(), null, "src"])).toBe(true);
    expect(isInScope("src/a.ts", [NO_TEXT()])).toBe(false);
  });

  // A fixed sweep: each place of these packages gets each of these values once.
  const full = (kind, exported) => ({
    "package.json": named(
      {
        kind, sdkAbiRange: "^2.26.0", apiVersion: "1", serverEntry: "./src/index.ts", logo: "cinatra/logo.svg", uiSurface: "schema-config", requestedHostPorts: ["db"],
        dependencies: dependency("semver-range"), tools: [{ name: "t", module: "./src/index.ts" }], fieldRenderers: [{ id: "a", component: "./src/index.ts" }],
        views: { abiVersion: 1, entries: [{ viewType: "example.view", entry: "./src/index.ts", propsApiVersion: 1 }] },
        llmProvider: { abiVersion: 2, provider: "x", defaultCapable: true, wizardEligible: true, capabilities: { media_input: {}, function_tools: {}, native_mcp: { status: "native" } } },
        llmRequirements: [{ preferredProvider: "x" }], webhooks: [{ id: "a", handler: "./src/index", factory: "x" }], category: { is: "x", label: "X", needsProvider: true },
        connectionKeys: ["a"], settingsOwner: "person", signInMethods: [{ id: "a" }], outsideSystem: { name: "x" },
        configSchema: { fields: [{ kind: "select", key: "b", label: "B", options: [{ value: "a", label: "A" }] }] },
        artifact: {
          objectTypes: [{ type: "@example-org/sample:thing", claim: "dedicated", dispositions: { projection: "raw" }, schema: { type: "object", "x-cinatra-record-address": "a" } }],
          ui: { abiVersion: 1, sdkAbiRange: "^2.26.0", renderers: { detail: { entry: "./src/index.ts", propsApiVersion: 1 } }, registryItems: [{ name: "a", entry: "./src/index.ts", type: "registry:ui", description: "d" }] },
        },
      },
      { license: "Apache-2.0", files: ["src"], ...(exported ? { exports: { ".": "./src/index.ts" } } : {}), dependencies: { a: "1" }, peerDependencies: { b: "1" }, scripts: { test: "x" } },
    ),
    "cinatra/config.json": { formatVersion: 1, access: { scope: { default: "workspace" } }, assistant: { abiVersion: 1, preferredTag: "a" } },
    "cinatra/oas.json": { component_type: "Flow", id: "f", name: "F", inputs: [{ title: "a" }], start_node: { $component_ref: "s" }, metadata: { cinatra: { produces: ["x"], contextSlots: [{ slotId: "a" }] } }, $referenced_components: { s: { component_type: "StartNode", metadata: { cinatra: { required: ["b"], hidden: ["c"] } } }, a: { component_type: "ApiNode", url: "x", data: { tool: "x", input: { name: "x" } } } } },
  });
  const places = (value, path = []) => (value === null || typeof value !== "object" ? [] : Object.entries(value).flatMap(([key, inner]) => [[...path, key], ...places(inner, [...path, key])]));
  // The places inside the files; a file that is no object is a fault of the package.
  const inside = (docs) => places(docs).filter((path) => path.length > 1);
  const VALUES = [NO_TEXT, () => null, () => 1, () => [NO_TEXT()]];
  const texts = { "README.md": "# Sample\n", "src/index.ts": "export const a = 1;\n" };

  it.each([
    ["agent", true],
    ["artifact", true],
    ["artifact", false],
    ["connector", true],
    ["skill", true],
  ])("every place of a %s package (exports: %s) is checked without a throw and answered with findings", { timeout: 60_000 }, async (kind, exported) => {
    const base = full(kind, exported);
    const thrown = [];
    // Which finding the rules give differs from place to place; only that there is one is claimed.
    const unanswered = [];
    const compiled = { path: "vendor/made-up.node", bytes: Buffer.from("made-up") };
    for (const path of inside(base)) {
      for (const make of VALUES) {
        const docs = structuredClone(base);
        const holder = path.slice(0, -1).reduce((at, key) => at[key], docs);
        holder[path.at(-1)] = make();
        const list = [...files(docs["package.json"], { ...texts, "cinatra/config.json": docs["cinatra/config.json"], "cinatra/oas.json": docs["cinatra/oas.json"] }), compiled];
        try {
          const rules = checkExtensionFiles(list).findings.map((f) => f.rule);
          const submitted = (await checkSubmissionFiles(list)).findings.map((f) => f.rule);
          if (rules.length === 0 || !submitted.includes("install.machine-code")) unanswered.push(path.join("."));
        } catch (error) {
          thrown.push(`${path.join(".")} = ${JSON.stringify(make())}: ${error.message}`);
        }
      }
    }
    expect(thrown).toEqual([]);
    expect(unanswered).toEqual([]);
  });
});
