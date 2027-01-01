// What the rules and the tarball reader answer for values and faults that a run of the
// check has to tell apart (cinatra#7011).

import { describe, it, expect, vi, afterEach } from "vitest";
import { Gunzip, gunzipSync, gzipSync } from "node:zlib";
import { Parser, Header } from "tar";
import { applyConnectorKnownFindingsFloor, checkExtensionFiles, isInScope, modelFactsOf, NODE_IMPORT_CONDITIONS, nodePackageExportsResolve, partitionAgainstBaseline } from "../../../packages/extensions/check/src/index.mjs";
import { checkSubmissionFiles } from "../../../packages/extensions/check/src/submission-rules.mjs";
import { readPackageTarball, TarballError as exportedByTheReader } from "../../../packages/extensions/check/src/read-tarball.mjs";
import { TarballError } from "../../../packages/extensions/check/src/tarball-error.mjs";

/** What `promise` rejects with; a value that it gives, also an error, fails the test. */
const rejectionOf = (promise) => promise.then(
  (value) => { throw new Error(`no rejection, but ${String(value)}`); },
  (error) => error,
);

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

  it("is refused with the class that the reader exports", () => {
    expect(exportedByTheReader).toBe(TarballError);
  });

  it.each([
    ["an ArrayBuffer", () => new ArrayBuffer(8)],
    ["a text", () => "made-up"],
    ["nothing", () => undefined],
  ])("is not %s given for the bytes", async (_label, make) => {
    const error = await rejectionOf(readPackageTarball(make()));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe("The archive must be given as bytes.");
  });

  it("is not an allocation that fails while it reads", async () => {
    const input = packed();
    const toString = Buffer.prototype.toString;
    const failure = new RangeError("Array buffer allocation failed");
    vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (...args) {
      // The header block of the one file.
      if (this.length === 512 && this[0] === 0x70) throw failure;
      return toString.apply(this, args);
    });
    await expect(readPackageTarball(input)).rejects.toBe(failure);
  });

  it("is not a fault of the machine while a header block is checked", async () => {
    const input = packed();
    const failure = new RangeError("Array buffer allocation failed");
    const decode = vi.spyOn(Header.prototype, "decode").mockImplementation(() => {
      throw failure;
    });
    expect(await rejectionOf(readPackageTarball(input))).toBe(failure);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  // One file, so that the parser gets a header, gives an entry and reads content.
  function packed() {
    const header = new Header({ path: "package/a.txt", type: "File", size: 1 });
    header.encode();
    return gzipSync(Buffer.concat([header.block, Buffer.from("a".padEnd(512, "\0")), Buffer.alloc(1024)]));
  }

  it("reads the archive of the cases below", async () => {
    expect((await readPackageTarball(packed())).map((file) => file.path)).toEqual(["a.txt"]);
  });

  // red-first-expect: is not defined on the object
  it.each([
    ["the parser when it takes a block", Parser.prototype, "push", function (failure) { throw failure; }],
    ["an error that the parser hands on", Parser.prototype, "push", function (failure) { this.warn("TAR_ENTRY_INVALID", failure); }],
    ["the parser when it gives an entry", Parser.prototype, "next", function (failure) { throw failure; }],
    ["the unpacking stream", Gunzip.prototype, "_transform", function (failure, _chunk, _encoding, done) { done(failure); }],
  ])("is not a fault of the machine that comes out of %s", async (_label, target, method, fail) => {
    const input = packed();
    const failure = new RangeError("Array buffer allocation failed");
    vi.spyOn(target, method).mockImplementation(function (...args) {
      return fail.call(this, failure, ...args);
    });
    expect(await rejectionOf(readPackageTarball(input))).toBe(failure);
  });

  const zlibCoded = (code) => Object.assign(new Error("made-up fault"), { code });

  it.each([
    ["the parser when it takes a block, with zlib's code for bad data", Parser.prototype, "push", "Z_DATA_ERROR", function (failure) { throw failure; }],
    ["the parser when it gives an entry, with zlib's code for bad data", Parser.prototype, "next", "Z_DATA_ERROR", function (failure) { throw failure; }],
    ["the unpacking stream when it has no memory", Gunzip.prototype, "_transform", "Z_MEM_ERROR", function (failure, _chunk, _encoding, done) { done(failure); }],
  ])("is not what comes out of %s", async (_label, target, method, code, fail) => {
    const input = packed();
    const failure = zlibCoded(code);
    vi.spyOn(target, method).mockImplementation(function (...args) {
      return fail.call(this, failure, ...args);
    });
    expect(await rejectionOf(readPackageTarball(input))).toBe(failure);
  });

  it.each([
    ["a plain Error", () => new Error("made-up fault")],
    ["a plain Error with its own code", () => Object.assign(new Error("made-up fault"), { code: "ERR_MADE_UP" })],
    ["a TypeError", () => new TypeError("made-up fault")],
    ["a RangeError", () => new RangeError("Array buffer allocation failed")],
  ])("is not %s that reaches the parser's complaints, which goes on unchanged", async (_label, make) => {
    const input = packed();
    const failure = make();
    const fields = { ...failure };
    vi.spyOn(Parser.prototype, "push").mockImplementation(function () {
      this.warn("TAR_ENTRY_INVALID", failure);
    });
    expect(await rejectionOf(readPackageTarball(input))).toBe(failure);
    expect({ ...failure }).toEqual(fields);
  });

  // Two files; `spoil` changes the header block of the second one.
  function spoiled(spoil) {
    const blocks = ["package/a.txt", "package/b.txt"].flatMap((path) => {
      const header = new Header({ path, type: "File", size: 1, mtime: new Date(0) });
      header.encode();
      return [Buffer.from(header.block), Buffer.from("a".padEnd(512, "\0"))];
    });
    spoil(blocks[2]);
    return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
  }
  // The modification time, written as a number in base 256, under a checksum that fits it.
  const timeOf = (first) => (block) => {
    block.fill(0xff, 136, 148).writeUInt8(first, 136);
    block.fill(32, 148, 156);
    block.write(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  };
  const damaged = "The gzip tar archive is damaged or incomplete.";

  it.each([
    ["a number out of range", timeOf(0x80)],
    ["a number in no known encoding", timeOf(0x81)],
    ["a checksum that does not fit", (block) => block.write("c", 8)],
  ])("is an archive with %s, and no name of that block is quoted", async (_label, spoil) => {
    const error = await rejectionOf(readPackageTarball(spoiled(spoil)));
    expect(error).toBeInstanceOf(TarballError);
    expect([error.code, error.message]).toEqual(["invalid-archive", damaged]);
  });

  // Text of a file must not come back as the name of an entry: a block is a header only if its checksum holds.
  const SECRET = "zqXv9QkJ7wPz4TnB";
  const textWith = (byte156, start = SECRET) => {
    const text = Buffer.from(start.padEnd(600, " made-up words"));
    text.write(byte156, 156);
    return text;
  };

  it.each([
    ["a letter that is no type", textWith("Q")],
    ["the type of a file", textWith("0")],
    ["the type of a folder", textWith("5")],
    ["the type of an extended header", textWith("x", `PaxHeader/${SECRET}`)],
  ])("is gzipped text whose byte 156 is %s", async (_label, text) => {
    const error = await rejectionOf(readPackageTarball(gzipSync(text)));
    expect([error.code, error.message]).toEqual(["invalid-archive", damaged]);
  });

  it("is a tarball whose size field is too small, so that content stands where a header is read", async () => {
    const header = new Header({ path: "package/a.txt", type: "File", size: 1 });
    header.encode();
    const content = Buffer.alloc(1024);
    textWith("Q", "a".repeat(512)).copy(content, 0, 0, 512);
    textWith("Q").copy(content, 512, 0, 512);
    const error = await rejectionOf(readPackageTarball(gzipSync(Buffer.concat([header.block, content, Buffer.alloc(1024)]))));
    expect([error.code, error.message]).toEqual(["invalid-archive", damaged]);
  });

  it.each([
    ["ends inside a file", 1536],
    ["ends after a file, without the end blocks", 2048],
  ])("is an archive that %s", async (_label, length) => {
    const whole = gunzipSync(spoiled(() => {}));
    const error = await rejectionOf(readPackageTarball(gzipSync(whole.subarray(0, length))));
    expect(error).toBeInstanceOf(TarballError);
    expect([error.code, error.message]).toEqual(["invalid-archive", `${damaged} ("package/b.txt")`]);
  });

  it("is what the parser itself says of what it reads", async () => {
    const input = packed();
    const push = Parser.prototype.push;
    // The blocks go on, so that the archive is refused for the complaint or not at all.
    vi.spyOn(Parser.prototype, "push").mockImplementation(function (...args) {
      this.warn("TAR_BAD_ARCHIVE", "made-up complaint", { entry: { path: "package/only-the-complaint" } });
      return push.apply(this, args);
    });
    const error = await rejectionOf(readPackageTarball(input));
    expect(error).toBeInstanceOf(TarballError);
    expect([error.code, error.message]).toEqual(["invalid-archive", `${damaged} ("package/only-the-complaint")`]);
  });

  it.each(["Z_DATA_ERROR", "Z_BUF_ERROR", "Z_NEED_DICT"])("is what the unpacking stream says with %s", async (code) => {
    const input = packed();
    vi.spyOn(Gunzip.prototype, "_transform").mockImplementation((_chunk, _encoding, done) => done(zlibCoded(code)));
    const error = await rejectionOf(readPackageTarball(input));
    expect(error).toBeInstanceOf(TarballError);
    expect(error.code).toBe("invalid-archive");
  });

  it.each([
    ["no gzip data", () => Buffer.from("made-up")],
    ["cut short", () => gzipSync(Buffer.alloc(1024)).subarray(0, 8)],
  ])("is compressed data that is %s", async (_label, make) => {
    const error = await rejectionOf(readPackageTarball(make()));
    expect(error).toBeInstanceOf(TarballError);
    expect(error.code).toBe("invalid-archive");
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
    ["the kind of a version constraint", (value) => files(named({ kind: "connector", dependencies: dependency(value) })), "manifest.dependencies-malformed"],
    ["a requested host port of an assistant", (value) => files(named({ kind: "connector", requestedHostPorts: [value] }), { "cinatra/config.json": assistant }), "manifest.requested-host-ports-unknown"],
  ])("%s", async (_label, make, rule) => {
    const where = async (value) => {
      const list = make(value);
      const findings = [...checkExtensionFiles(list).findings, ...(await checkSubmissionFiles(list)).findings];
      // A message that quotes the value is compared with the value left out.
      return findings.map((f) => ({ ...f, detail: f.detail.replace(JSON.stringify(value), `""`) }));
    };
    // Every finding that an empty text gets, and no other.
    const empty = await where("");
    expect(empty.filter((found) => found.rule === rule && found.file === "package.json")).not.toEqual([]);
    expect(empty.length).toBeGreaterThan(1);
    expect(await where(NO_TEXT())).toEqual(empty);
  });

  // The messages that put the name of the package into their text, each whole.
  const refusedFlow = (code, told) => `An installation refuses this flow (${code}): : ${told}`;
  const flow = { component_type: "Flow", id: "f", inputs: [{ title: "topic" }], metadata: { made: "{{BASE_URL}}" }, $referenced_components: { start: { component_type: "StartNode" }, end: { component_type: "EndNode" } } };
  const artifact = (more) => ({ kind: "artifact", artifact: { accepts: { dashboard: true }, ...more } });

  it.each([
    [
      "the two refusals of a flow",
      (more) => files({ version: "0.1.0", cinatra: { kind: "agent" }, ...more }, { "cinatra/oas.json": flow }),
      /^flow\./,
      [
        { rule: "flow.visible-input-not-asked", file: "cinatra/oas.json", item: `inputs[] "topic" (Flow "f")`, severity: "advisory", detail: refusedFlow("visible_input_setup_omission", `visible Flow input "topic" has no default and is not declared required in the StartNode's metadata.cinatra.required. Setup cannot ask for it as a required field. Declare it required or give the Flow and StartNode input an explicit default before installing.`) },
        { rule: "flow.environment-placeholder", file: "cinatra/oas.json", severity: "advisory", detail: refusedFlow("OAS-RUNTIME-017", "the flow carries {{BASE_URL}}; the only environment placeholder a flow may carry is {{CINATRA_BASE_URL}} (cinatra#5062). The flow service refuses to load it. Remove the placeholder, or pass the value as a flow input.") },
      ],
    ],
    [
      "a type claim of an artifact",
      (more) => files({ version: "0.1.0", cinatra: artifact({ objectTypes: [] }), ...more }),
      /^manifest\.artifact-descriptor-invalid$/,
      [{ rule: "manifest.artifact-descriptor-invalid", file: "package.json", detail: "cinatra.artifact: : cinatra.artifact.objectTypes must be a non-empty array of claim entries." }],
    ],
    [
      "a display without exports",
      (more) => files({ version: "0.1.0", cinatra: artifact({ ui: { abiVersion: 1, renderers: { detail: { entry: "./src/view.ts" } } } }), ...more }, { "src/view.ts": "export const a = 1;\n" }),
      /^manifest\.artifact-ui-exports-missing$/,
      [{ rule: "manifest.artifact-ui-exports-missing", file: "package.json", detail: `cinatra.artifact.ui.renderers.detail declares a display but the package declares NO "exports" subpath map — an artifact extension publishes its display through its OWN exports, so a consumer imports "/src/view" rather than a deep internal path the host has to keep alive with a per-extension alias. Add "exports": { "./src/view": "./src/view.ts" }.` }],
    ],
  ])("a name that is empty, an object or missing is left out of %s", (_label, make, asked, expected) => {
    for (const more of [{ name: "" }, { name: {} }, { name: NO_TEXT() }, {}]) {
      const found = checkExtensionFiles(make(more)).findings.filter((f) => asked.test(f.rule));
      expect(found, JSON.stringify(more)).toStrictEqual(expected);
    }
    // A name that is a text is in each of these messages.
    const told = checkExtensionFiles(make({ name: "@example-org/sample" })).findings.filter((f) => asked.test(f.rule));
    expect(told.map((f) => [f.rule, f.detail.includes("@example-org/sample")])).toEqual(expected.map((f) => [f.rule, true]));
  });

  const hard = (rule) => [{ rule, severity: "error", file: "package.json", detail: "d" }];

  it("a name that is a text is part of the key of a known finding and of a recorded baseline", () => {
    const rule = "env-ban.direct-process-env-access";
    const pkg = named({ kind: "connector" });
    const floor = applyConnectorKnownFindingsFloor(pkg, hard(rule), { [`@example-org/sample:package.json:${rule}`]: "made-up" });
    expect(floor.floored.map((f) => f.floorKey)).toEqual([`@example-org/sample:package.json:${rule}`]);
    const recorded = { "@example-org/sample": { "made-up::package.json": "made-up" } };
    const out = partitionAgainstBaseline(pkg.name, hard("made-up"), recorded, false, "b");
    expect([out.known.length, out.blocking.length]).toEqual([1, 0]);
  });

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
    // Which findings the rules give differs from place to place; these two are in each answer.
    const unanswered = [];
    const compiled = { path: "vendor/made-up.node", bytes: Buffer.from("made-up") };
    // A copy of a host package gets a finding from one of the last rules, whatever the manifest says.
    const copy = { path: "node_modules/@cinatra-ai/sdk-extensions/index.js", bytes: Buffer.from("made-up") };
    expect(inside(base).length).toBeGreaterThan(0);
    for (const path of inside(base)) {
      for (const make of VALUES) {
        const docs = structuredClone(base);
        const holder = path.slice(0, -1).reduce((at, key) => at[key], docs);
        holder[path.at(-1)] = make();
        const list = [...files(docs["package.json"], { ...texts, "cinatra/config.json": docs["cinatra/config.json"], "cinatra/oas.json": docs["cinatra/oas.json"] }), compiled, copy];
        try {
          const rules = checkExtensionFiles(list).findings.map((f) => f.rule);
          const submitted = (await checkSubmissionFiles(list)).findings.map((f) => f.rule);
          if (!rules.includes("manifest.sdk-copy-in-package") || !submitted.includes("install.machine-code")) unanswered.push(path.join("."));
        } catch (error) {
          thrown.push(`${path.join(".")} = ${JSON.stringify(make())}: ${error.message}`);
        }
      }
    }
    expect(thrown).toEqual([]);
    expect(unanswered).toEqual([]);
  });
});
