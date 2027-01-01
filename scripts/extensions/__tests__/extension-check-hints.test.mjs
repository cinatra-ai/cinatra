// The hints of the check service for the person who approves an extension: which of the host
// ports that a package asks for its code does not use. Each package is a tarball.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { buildServerEntryPack } from "../build-server-entry.mjs";

const { readPackageTarball } = await import("../../../packages/extensions/check/src/read-tarball.mjs");
const { submissionHints } = await import("../../../packages/extensions/check/src/submission-hints.mjs").catch(() => ({}));
const { checkWithHints } = await import("../../../docker/extension-check/hints.mjs").catch(() => ({}));
const { checkPackage } = await import("../../../docker/extension-check/imports.mjs");
const { createCheckServer, ANSWER_HINTS_BYTES, ANSWER_HINTS_LIMIT } = await import("../../../docker/extension-check/server.mjs");

function entry(path, bytes) {
  const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length });
  header.encode();
  return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}
const tarball = (files) => gzipSync(Buffer.concat([...Object.entries(files).map(([path, text]) => entry(path, Buffer.from(text))), Buffer.alloc(1024)]));
const manifest = (requestedHostPorts) =>
  JSON.stringify({ name: "@example-org/sample", version: "0.1.0", cinatra: { kind: "connector", requestedHostPorts } });
const packed = (files, ports = ["nango"]) => tarball({ "package.json": manifest(ports), ...files });
const hintsOf = async (bytes) => submissionHints(await readPackageTarball(bytes));

const rights = (asked, unused) => [{ code: "rights", asked, unused }];
/** The ports of `asked` whose names stand in no code file, for a package with `files`. */
async function unused(files, asked = ["nango"]) {
  const hints = await hintsOf(packed(files, asked));
  expect(hints).toEqual(rights(asked, expect.any(Array)));
  return hints[0].unused;
}

describe("the rights hint", () => {
  it("names the ports asked for without logger and runtime, unknown names or repeats, and those named nowhere", async () => {
    const files = { "register.mjs": "export const register = (ctx) => ctx.ui.page();" };
    expect(await hintsOf(packed(files, ["ui", "logger", "nango", "runtime", "made-up", "nango"]))).toEqual(rights(["nango", "ui"], ["nango"]));
  });

  it("is given also where every name stands in the code", async () => {
    expect(await hintsOf(packed({ "register.mjs": "export const register = (c) => c.nango;" }))).toEqual(rights(["nango"], []));
  });

  it.each([[[]], [["logger", "runtime"]], ["nango"], [undefined]])("has nothing where the package asks for %j", async (ports) => {
    expect(await hintsOf(tarball({ "package.json": manifest(ports), "register.mjs": "export default 1;" }))).toEqual([]);
  });

  it.each([
    ["as a member", "export const f = (deps) => deps.nango.get();"],
    ["in minified code", "export const register=e=>{e.nango.get()};"],
    ["in a text", 'export const f = (x) => x["nango"];'],
    ["in a taken apart name", "export const register = ({nango:n}) => n;"],
    ["in a comment", "// asks nango\nexport const f = 1;"],
    ["as a part of a dashed text", 'export const f = "nango-system";'],
    ["alone in the file", "nango"],
    ["in code that does not parse", "const = nango ("],
  ])("finds a name %s", async (_label, text) => {
    expect(await unused({ "register.mjs": text })).toEqual([]);
  });

  it.each([
    ["the start of a longer word", "export const nangoClient = 1;"],
    ["the end of a longer word", "export const getnango = 1;"],
    ["a word with a digit behind it", "export const nango2 = 1;"],
    ["a word with a low line", "export const the_nango = 1, nango_ = 2;"],
    ["a word with a dollar sign", "export const $nango = 1, nango$ = 2;"],
    ["a word with a letter that is not Latin", "export const \u00e9nango = 1, nango\u00e9 = 2;"],
    ["a word in another case", "export const Nango = 1;"],
    ["a name put together while running", 'export const f = (x) => x["nan" + "go"];'],
  ])("does not find a name in %s", async (_label, text) => {
    expect(await unused({ "register.mjs": text })).toEqual(["nango"]);
  });

  it.each(["src/setup-page.tsx", "src/settings.jsx", "src/a.ts", "src/a.mts", "src/a.cts", "src/a.js", "src/a.cjs", "register.mjs", "test/helper.mjs"])("reads the code file %s", async (path) => {
    expect(await unused({ [path]: "x.nango" })).toEqual([]);
  });

  it.each(["node_modules/lib/index.js", "dist/node_modules/lib/index.js", "src/__tests__/a.mjs", "src/a.test.ts", "src/a.d.ts", "README.md", "cinatra/config.json"])("does not read %s", async (path) => {
    expect(await unused({ [path]: "x.nango", "register.mjs": "export default 1;" })).toEqual(["nango"]);
  });

  it.each([
    ["a list", "[]", "is not a JSON object"],
    ["a number", "42", "is not a JSON object"],
    ["null", "null", "is not a JSON object"],
    ["a text", '"nango"', "is not a JSON object"],
    ["no JSON", "{", SyntaxError],
    ["no UTF-8", Buffer.from(manifest(["nango"]).replace("sample", "sample\u00ff"), "latin1"), TypeError],
    ["behind a byte order mark", `\ufeff${manifest(["nango"])}`, SyntaxError],
  ])("is not given where the check says that it cannot read package.json: %s", async (_label, text, why) => {
    const bytes = tarball({ "package.json": text, "register.mjs": "x.nango" });
    const said = await checkPackage({ bytes });
    expect(said.findings.map((finding) => finding.rule)).toContain("check.package-unreadable");
    await expect(hintsOf(bytes)).rejects.toThrow(why);
  }, 30_000);

  it.each([
    ["a list", []],
    ["a number", 42],
    ["null", null],
    ["a text", "nango"],
  ])("has nothing where `cinatra` is %s", async (_label, cinatra) => {
    expect(await hintsOf(tarball({ "package.json": JSON.stringify({ name: "@example-org/sample", cinatra }), "register.mjs": "x.nango" }))).toEqual([]);
  });

  it("takes from the list of rights only the texts that name a port", async () => {
    expect(await hintsOf(packed({ "register.mjs": "export default 1;" }, [null, 42, ["ui"], { ui: true }, "nango"]))).toEqual(rights(["nango"], ["nango"]));
  });
});

describe("a package built by the build of a release", () => {
  const scratch = [];
  afterEach(() => {
    for (const made of scratch.splice(0)) rmSync(made, { recursive: true, force: true });
  });
  const folder = () => {
    const made = mkdtempSync(join(tmpdir(), "hints-test-"));
    scratch.push(made);
    return made;
  };
  const listed = (root, inside = root) =>
    readdirSync(inside, { withFileTypes: true }).flatMap((item) => {
      const path = join(inside, item.name);
      return item.isDirectory() ? listed(root, path) : [[relative(root, path), readFileSync(path, "utf8")]];
    });

  it("is read in the built start file and in the screens, which the build does not bundle", async () => {
    const source = folder();
    const files = {
      "package.json": JSON.stringify({
        name: "@example-org/sample",
        version: "0.1.0",
        type: "module",
        exports: { "./register": "./src/register.ts" },
        cinatra: { kind: "connector", serverEntry: "./register", requestedHostPorts: ["nango", "ui", "mcp", "secrets"] },
      }),
      "src/register.ts": 'import { read } from "./deps";\nexport function register(ctx: { ui: unknown }) { return read(ctx); }\n',
      "src/deps.ts": 'export const read = ({ ui, mcp: tools }: any) => [ui, tools];\n',
      "src/setup-page.tsx": "export default function Page({ ctx }: any) { return <p>{ctx.nango.name}</p>; }\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), text);
    }
    const built = await buildServerEntryPack({ packageDir: source, outDir: join(folder(), "package") });
    expect(built.mode).toBe("bundled");
    const pack = Object.fromEntries(listed(built.packDir));
    expect(pack["register.mjs"]).toContain("mcp: tools");
    expect(await hintsOf(tarball(pack))).toEqual(rights(["secrets", "nango", "mcp", "ui"], ["secrets"]));
    // The start file alone, without the sources beside it.
    const alone = { "package.json": pack["package.json"], "register.mjs": pack["register.mjs"] };
    expect(await hintsOf(tarball(alone))).toEqual(rights(["secrets", "nango", "mcp", "ui"], ["secrets", "nango"]));
  });
});

describe("the hints of the service", () => {
  const servers = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });
  /** The whole text of the answer of a server with `options` to the package `bytes`. */
  async function answerOf(bytes, options) {
    const server = createCheckServer({ log: () => {}, ...options });
    servers.push(server);
    await new Promise((done) => server.listen(0, "localhost", done));
    return new Promise((done, failed) => {
      const sent = request({ host: "localhost", port: server.address().port, path: "/check", method: "POST", headers: { "content-length": bytes.length } }, (response) => {
        const parts = [];
        response.on("data", (part) => parts.push(part));
        // Decoded once: a letter can be split between two pieces.
        response.on("end", () => done(Buffer.concat(parts).toString("utf8")));
      });
      sent.on("error", failed);
      sent.end(bytes);
    });
  }
  const worker = (code) => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  const sample = () => packed({ "register.mjs": "export const register = () => {};" });
  const checked = { state: "checked", findings: [] };

  it("stand beside the answer, which stays byte for byte as it was", async () => {
    const without = await answerOf(sample(), { run: checkPackage });
    const withHints = await answerOf(sample());
    expect(JSON.parse(without).findings.length).toBeGreaterThan(0);
    expect(without).not.toContain('"hints"');
    expect(withHints).toBe(`${without.slice(0, -1)},"hints":${JSON.stringify(rights(["nango"], ["nango"]))}}`);
  });

  it.each([
    ["fail", "throw new Error('secret text of the package');", "could-not-run"],
    ["end without an answer", "process.exit(0);", "could-not-run"],
    ["do not finish", "for (;;);", "stopped-after-20-seconds"],
  ])("are missing where they %s, and the check counts", async (_label, code, state) => {
    const logged = [];
    const check = async () => checked;
    const answer = await checkWithHints({ bytes: sample() }, { check, worker: worker(code), timeLimitMs: 2_000, log: (line) => logged.push(line) });
    expect(answer).toEqual(checked);
    expect(Object.keys(answer)).toEqual(["state", "findings"]);
    expect(logged).toEqual([`The hints answered ${state}.`]);
  });

  it("are missing from the answer for a package that they cannot read", async () => {
    const bytes = tarball({ "package.json": "{", "register.mjs": "export default 1;" });
    const without = await answerOf(bytes, { run: checkPackage });
    expect(JSON.parse(without).state).toBe("checked");
    expect(await answerOf(bytes)).toBe(without);
  });

  const posts = "import { parentPort } from 'node:worker_threads'; parentPort.postMessage([1]);";

  it("have only the time that the check has left", async () => {
    const check = () => new Promise((done) => setTimeout(() => done(checked), 2_000));
    const options = { check, worker: worker(posts), log: () => {} };
    expect(await checkWithHints({ bytes: sample() }, { ...options, timeLimitMs: 2_000 })).toEqual(checked);
    expect(await checkWithHints({ bytes: sample() }, { ...options, timeLimitMs: 6_000 })).toEqual({ ...checked, hints: [1] });
  });

  /** The answer and the log of a run whose clock stands still until the check or the copy moves it. */
  async function timed({ checkedAt = 0, copiedAt = checkedAt, copy = (view) => new Uint8Array(view), result = checked, limit = { timeLimitMs: 10_000 } }) {
    let time = 0;
    let copies = 0;
    const logged = [];
    const check = async () => {
      time = checkedAt;
      return result;
    };
    const copying = (view) => {
      copies += 1;
      time = copiedAt;
      return copy(view);
    };
    const options = { check, worker: worker(posts), ...limit, now: () => time, copy: copying, log: (line) => logged.push(line) };
    return { answer: await checkWithHints({ bytes: sample() }, options), logged, copies };
  }
  const noTime = ["The hints had no time left."];

  it("are left out, with no copy made, where no time is left after the check", async () => {
    expect(await timed({ checkedAt: 10_000 })).toEqual({ answer: checked, logged: noTime, copies: 0 });
  });

  it("are left out where the copy leaves no time", async () => {
    expect(await timed({ checkedAt: 9_000, copiedAt: 10_000 })).toEqual({ answer: checked, logged: noTime, copies: 1 });
  });

  it("give the thread only what is left after the copy", async () => {
    // One millisecond is left, and no thread answers within it.
    const stopped = ["The hints answered stopped-after-20-seconds."];
    expect(await timed({ copiedAt: 9_999 })).toEqual({ answer: checked, logged: stopped, copies: 1 });
  });

  it("have by default the time of one run of the check", async () => {
    expect(await timed({ checkedAt: 20_000, limit: {} })).toEqual({ answer: checked, logged: noTime, copies: 0 });
  });

  it("make no copy of the package where the check did not check", async () => {
    const result = { state: "could-not-run", reason: "none" };
    expect(await timed({ result })).toEqual({ answer: result, logged: [], copies: 0 });
  });

  it("leave the bytes of the caller as they were", async () => {
    const bytes = sample();
    const before = Buffer.from(bytes);
    const answer = await checkWithHints({ bytes }, { check: async () => checked });
    expect(answer).toEqual({ ...checked, hints: rights(["nango"], ["nango"]) });
    expect(Buffer.from(bytes)).toEqual(before);
  });

  it("are left out where the package cannot be copied", async () => {
    const copy = () => {
      throw new RangeError("secret text of the package");
    };
    expect(await timed({ copy })).toEqual({ answer: checked, logged: ["The hints answered could-not-run."], copies: 1 });
  });

  it("run in a thread with a heap limit of their own", async () => {
    const code = "import { parentPort, resourceLimits } from 'node:worker_threads'; parentPort.postMessage(resourceLimits.maxOldGenerationSizeMb);";
    expect(await checkWithHints({ bytes: sample() }, { check: async () => checked, worker: worker(code) })).toEqual({ ...checked, hints: 512 });
  });

  it("have not the whole time of a run once the check has used a part of it", async () => {
    const check = () => new Promise((done) => setTimeout(() => done(checked), 5_000));
    // Longer than the 3 seconds that are left, shorter than the 8 seconds of the run.
    const late = "import { parentPort } from 'node:worker_threads'; setTimeout(() => parentPort.postMessage([1]), 5_000);";
    const logged = [];
    const answer = await checkWithHints({ bytes: sample() }, { check, worker: worker(late), timeLimitMs: 8_000, log: (line) => logged.push(line) });
    expect(answer).toEqual(checked);
    expect(logged).toEqual(["The hints answered stopped-after-20-seconds."]);
  }, 30_000);

  it.each([
    [0, {}],
    [1, { hintsLeftOut: 1 }],
  ])("are at most as many as the limit, with %i more left out", async (more, left) => {
    expect(ANSWER_HINTS_LIMIT).toBe(100);
    const hints = Array.from({ length: ANSWER_HINTS_LIMIT + more }, (_, index) => ({ code: "rights", index }));
    const answer = JSON.parse(await answerOf(sample(), { run: async () => ({ ...checked, hints }) }));
    const { version, ...rest } = answer;
    expect(rest).toEqual({ ...checked, hints: hints.slice(0, ANSWER_HINTS_LIMIT), ...left });
  });

  it.each([
    [100_000, 2, {}],
    [100_001, 1, { hintsLeftOut: 1 }],
  ])("are as a list at most their bytes: a list of %i bytes", async (bytes, kept, left) => {
    const padded = (length) => ({ code: "readme_links", target: "a".repeat(length) });
    const empty = Buffer.byteLength(JSON.stringify([padded(0), padded(0)]));
    const hints = [padded(1_000), padded(bytes - empty - 1_000)];
    expect(Buffer.byteLength(JSON.stringify(hints))).toBe(bytes);
    const { version, ...rest } = JSON.parse(await answerOf(sample(), { run: async () => ({ ...checked, hints }) }));
    expect(rest).toEqual({ ...checked, hints: hints.slice(0, kept), ...left });
  });

  it("take at most their bytes, in their order, with the rest counted", async () => {
    expect(ANSWER_HINTS_BYTES).toBe(100_000);
    // Each takes 40,000 bytes with its comma, in letters of two bytes each.
    const hint = (index, letter) => ({ code: "readme_links", index, target: letter.repeat((40_000 - 46) / Buffer.byteLength(letter)) });
    const hints = [hint(0, "\u00e9"), hint(1, "\u00e9"), hint(2, "\u00e9"), { code: "rights" }];
    expect(Buffer.byteLength(JSON.stringify(hints[1])) + 1).toBe(40_000);
    const { version, ...rest } = JSON.parse(await answerOf(sample(), { run: async () => ({ ...checked, hints }) }));
    expect(rest).toEqual({ ...checked, hints: hints.slice(0, 2), hintsLeftOut: 2 });
  });
});
