// The extension check as an HTTP service (cinatra#3828), over real HTTP on the loopback address.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { runExtensionCheck } from "../../../packages/extensions/check/src/run-check.mjs";
import { rulesVersion } from "../../../packages/extensions/check/src/version.mjs";
import { superviseRun } from "../../../packages/extensions/check/src/run-supervisor.mjs";

// Loaded so that, where the service is not there, each test fails by its own assertion.
const { ANSWER_FINDINGS_BYTES, BODY_LIMIT_BYTES, BODY_TIME_LIMIT_MS, createCheckServer } = await import("../../../docker/extension-check/server.mjs").catch(() => ({}));
beforeEach(() => expect(createCheckServer, "the check has its service").toBeTypeOf("function"));

const ROOT = resolve(fileURLToPath(import.meta.url), "../../../..");
const CHECK = join(ROOT, "packages/extensions/check");
const SERVICE = join(ROOT, "docker/extension-check");

const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

async function serve(options) {
  const logged = [];
  const server = createCheckServer({ log: (line) => logged.push(line), ...options });
  servers.push(server);
  await new Promise((done) => server.listen(0, "localhost", done));
  return { port: server.address().port, logged };
}

/** One request; `chunks` are sent without a length, `body` with one. */
function ask(port, { method = "POST", path = "/check", body, chunks, headers } = {}) {
  return new Promise((done, failed) => {
    const sent = request({ host: "localhost", port, method, path, headers, agent: false }, (response) => {
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        done({ status: response.statusCode, text, body: text ? JSON.parse(text) : undefined });
      });
    });
    sent.on("error", failed);
    for (const chunk of chunks ?? []) sent.write(chunk);
    sent.end(body);
  });
}

function entry(path, bytes, more = {}) {
  const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length, ...more });
  header.encode();
  return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}
const tarball = (entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
const packed = (files) => tarball(files.map(({ path, bytes }) => entry(path, bytes)));
const fileList = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const manifest = (cinatra, more = {}) => JSON.stringify({ name: "@example-org/sample", version: "0.1.0", cinatra, ...more });

function folderFiles(folder, inside = "") {
  return readdirSync(join(folder, inside), { withFileTypes: true }).flatMap((item) => {
    const path = inside ? `${inside}/${item.name}` : item.name;
    return item.isDirectory() ? folderFiles(folder, path) : [{ path, bytes: readFileSync(join(folder, path)) }];
  });
}

const version = rulesVersion(folderFiles(CHECK).filter(({ path }) => !path.startsWith("node_modules/")));
const withFile = (findings) => findings.map((finding) => ({ file: "", ...finding }));
const small = () => packed(folderFiles(join(CHECK, "test-packages/skill-good")));
const clean = { state: "checked", version, findings: [] };

describe("POST /check", () => {
  const BAD = { agent: "roles.program-file-in-agent", artifact: "manifest.artifact-extraneous-keys", connector: "manifest.connector-missing-access-config", skill: "roles.hitl-declaration-outside-agent" };

  it.each(Object.entries(BAD))("answers the good %s test package with no finding and the bad one with its finding", async (kind, rule) => {
    const { port } = await serve();
    for (const [name, rules] of [[`${kind}-good`, []], [`${kind}-bad`, [rule]]]) {
      const files = folderFiles(join(CHECK, "test-packages", name));
      const answer = await ask(port, { body: packed(files) });
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ state: "checked", version, findings: withFile((await runExtensionCheck({ files })).findings) });
      expect(answer.body.findings.map((finding) => finding.rule)).toEqual(rules);
    }
  });

  it("answers several mistakes together, each with its fix, and runs no install script", async () => {
    const folder = mkdtempSync(join(tmpdir(), "extension-check-service-"));
    const mark = join(folder, "mark");
    try {
      const files = fileList({
        "package.json": manifest({ kind: "connector" }, { scripts: { postinstall: `node -e "require('fs').writeFileSync('${mark}','')"` } }),
      });
      const { port } = await serve();
      const answer = await ask(port, { body: packed(files) });
      expect(answer.body.findings).toEqual(withFile((await runExtensionCheck({ files })).findings));
      expect(answer.body.findings.map((finding) => finding.rule)).toEqual(expect.arrayContaining(["install.lifecycle-script", "manifest.connector-missing-access-config"]));
      for (const finding of answer.body.findings) expect(finding.fix.length).toBeGreaterThan(0);
      expect(existsSync(mark)).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  const tooLargeFile = () => {
    const header = new Header({ path: "package/big", type: "File", size: 64 * 1024 * 1024 + 1 });
    header.encode();
    return gzipSync(Buffer.concat([header.block, Buffer.alloc(1024)]));
  };

  it.each([
    ["a link out of the package", () => tarball([entry("a", Buffer.alloc(0), { type: "SymbolicLink", linkpath: "../../outside" })]), "archive.entry-type"],
    ["a file over its size limit", tooLargeFile, "archive.file-too-large"],
    ["a compressed bomb", () => tarball(["a", "b", "c"].map((name) => entry(name, Buffer.alloc(44 * 1024 * 1024)))), "archive.total-too-large"],
    ["no bytes at all", () => Buffer.alloc(0), "archive.invalid-archive"],
  ])("answers %s by its one error, with the missing file name as empty text, and goes on", async (_label, body, rule) => {
    const { port } = await serve();
    const answer = await ask(port, { body: body() });
    expect(answer.body.findings.map((finding) => [finding.rule, finding.severity, finding.file])).toEqual([[rule, "error", ""]]);
    expect((await ask(port, { body: small() })).body).toEqual(clean);
  });

  it("takes a body of 16 MiB and refuses one byte more, with a length or in chunks", async () => {
    const lengths = [];
    const { port } = await serve({ run: async ({ bytes }) => (lengths.push(bytes.length), { state: "checked", findings: [] }) });
    expect(BODY_LIMIT_BYTES).toBe(16 * 1024 * 1024);
    expect((await ask(port, { body: Buffer.alloc(BODY_LIMIT_BYTES) })).status).toBe(200);
    for (const sent of [{ body: Buffer.alloc(BODY_LIMIT_BYTES + 1) }, { chunks: [Buffer.alloc(BODY_LIMIT_BYTES), Buffer.alloc(1)] }]) {
      expect(await ask(port, sent)).toMatchObject({ status: 413, body: { error: "too-large" } });
    }
    expect((await ask(port, { chunks: [Buffer.from("ab"), Buffer.from("cd")] })).status).toBe(200);
    expect(lengths).toEqual([BODY_LIMIT_BYTES, 4]);
  });

  /** The head of a request that promises 100 bytes and sends one. */
  const halfSent = (port) => {
    const socket = connect(port, "localhost");
    socket.on("error", () => {});
    socket.write("POST /check HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\na");
    return socket;
  };
  const until = async (port, status) => {
    for (let tries = 0; tries < 100; tries++) {
      const answer = await ask(port, { body: small() });
      if (answer.status === status) return answer;
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error(`no answer ${status}`);
  };

  it("gives a client 30 seconds to send, answers 408 after them and frees the run", async () => {
    expect(BODY_TIME_LIMIT_MS).toBe(30_000);
    const { port } = await serve({ bodyTimeMs: 200 });
    const socket = halfSent(port);
    let text = "";
    socket.on("data", (data) => (text += data));
    await new Promise((done) => socket.on("close", done));
    expect(text).toMatch(/^HTTP\/1\.1 408 /);
    expect((await ask(port, { body: small() })).body).toEqual(clean);
  });

  it("frees the run when the client breaks off, and runs no check on the part", async () => {
    const lengths = [];
    const { port } = await serve({ run: async ({ bytes }) => (lengths.push(bytes.length), { state: "checked", findings: [] }) });
    const socket = halfSent(port);
    await until(port, 503);
    lengths.length = 0;
    socket.destroy();
    await until(port, 200);
    expect(lengths).toEqual([small().length]);
  });

  it("answers 503 while a run is under way, and the next request after it", async () => {
    let finish;
    let started;
    const running = new Promise((done) => (started = done));
    const { port } = await serve({ run: () => (started(), new Promise((done) => (finish = done))) });
    const first = ask(port, { body: small() });
    await running;
    expect(await ask(port, { body: small() })).toMatchObject({ status: 503, body: { error: "busy" } });
    expect((await ask(port, { method: "GET", path: "/version" })).status).toBe(200);
    finish({ state: "checked", findings: [] });
    expect((await first).body).toEqual(clean);
    const third = ask(port, { body: small() });
    await new Promise((done) => setTimeout(done, 50));
    finish({ state: "checked", findings: [] });
    expect((await third).status).toBe(200);
  });

  const KEY = "made-up-key-0000";

  const worker = (code) => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  it.each([
    ["its time is up", "stopped-after-20-seconds", { timeoutMs: 1, heapMb: 512 }],
    ["the worker ends without an answer", "could-not-run", { timeoutMs: 20_000, heapMb: 512, worker: worker("process.exit(1)") }],
    ["the worker fails", "could-not-run", { timeoutMs: 20_000, heapMb: 512, worker: worker("throw new Error('made-up')") }],
    ["the worker runs out of memory", "could-not-run", { timeoutMs: 20_000, heapMb: 16, worker: worker("const all = []; for (;;) all.push(new Array(10_000).fill({}));") }],
  ])("gives a run whose %s no findings, and takes the next request", async (_label, state, limits) => {
    let calls = 0;
    const { port, logged } = await serve({ run: (input) => (calls++ === 0 ? superviseRun(input, limits) : runExtensionCheck(input)) });
    const answer = await ask(port, { body: small() });
    expect([answer.status, answer.body]).toEqual([200, { state, version }]);
    expect((await ask(port, { body: small() })).body).toEqual(clean);
    expect(logged).toEqual([`The run answered ${state}.`]);
  });

  it("keeps the run of a client that left, and takes the next request after it", async () => {
    let finish;
    let started;
    const running = new Promise((done) => (started = done));
    const { port, logged } = await serve({ run: () => (started(), new Promise((done) => (finish = done))) });
    const left = request({ host: "localhost", port, method: "POST", path: "/check", agent: false });
    left.on("error", () => {});
    left.end(small());
    await running;
    left.destroy();
    await new Promise((done) => setTimeout(done, 50));
    expect((await ask(port, { body: small() })).status).toBe(503);
    finish({ state: "checked", findings: [] });
    const next = ask(port, { body: small() });
    await new Promise((done) => setTimeout(done, 50));
    finish({ state: "checked", findings: [] });
    expect((await next).body).toEqual(clean);
    expect(logged).toEqual([]);
  });

  it.each(["could-not-run", "stopped-after-20-seconds"])("answers %s without findings, and logs the state without the reason", async (state) => {
    const { port, logged } = await serve({ run: async () => ({ state, reason: `The check failed. ${KEY}` }) });
    expect((await ask(port, { body: small() })).body).toEqual({ state, version });
    expect(logged).toEqual([`The run answered ${state}.`]);
  });

  const thrown = (kind, more) => Object.assign(new kind(KEY), more);
  class Named extends Error {
    name = KEY;
  }

  it.each([
    ["an error", thrown(Error), "Error"],
    ["a built-in class with a code of Node", thrown(TypeError, { code: "ERR_WORKER_OUT_OF_MEMORY" }), "TypeError ERR_WORKER_OUT_OF_MEMORY"],
    ["a code of the system", thrown(RangeError, { code: "ENOMEM" }), "RangeError ENOMEM"],
    ["a name of its own", thrown(Named), "Error"],
    ["a code that is a text", thrown(Error, { code: KEY }), "Error"],
    ["a code with a key behind a known start", thrown(Error, { code: `ERR_X ${KEY}` }), "Error"],
    ["a key before a known code", thrown(Error, { code: `${KEY} ERR_X` }), "Error"],
    ["a code in capitals with figures", thrown(Error, { code: "EMADEUPKEY0000" }), "Error"],
    ["no error at all", KEY, "Error"],
    ["nothing", null, "Error"],
  ])("answers 500 to %s, logs only its class and code, and goes on", async (_label, failure, logs) => {
    let calls = 0;
    const { port, logged } = await serve({
      run: async () => {
        if (calls++ === 0) throw failure;
        return { state: "checked", findings: [] };
      },
    });
    expect(await ask(port, { body: small() })).toMatchObject({ status: 500, body: { error: "failed" } });
    expect((await ask(port, { body: small() })).body).toEqual(clean);
    expect(logged).toEqual([`The request failed: ${logs}`]);
  });
});

describe("the findings of an answer", () => {
  const finding = (severity, message) => ({ rule: "made-up.rule", severity, file: "a", message, fix: "f" });
  const answerTo = async (findings) => {
    const { port } = await serve({ run: async () => ({ state: "checked", findings }) });
    return ask(port, { body: Buffer.from("a") });
  };
  const leftOut = (severity, number) => ({ rule: "check.findings-left-out", severity, file: "", message: `Findings left out of this answer: ${number}.`, fix: "Correct the listed findings and submit the package again." });

  it("are well-formed text", async () => {
    const answer = await answerTo([{ ...finding("error", "a\ud800b"), file: "c\udc00" }]);
    expect(answer.text).not.toMatch(/\\ud[89a-f]/i);
    expect(answer.body.findings[0]).toMatchObject({ message: "a\ufffdb", file: "c\ufffd" });
  });

  it("are all sent in their order up to 500", async () => {
    const findings = [finding("warning", "w"), ...Array.from({ length: 499 }, () => finding("error", "e"))];
    expect((await answerTo(findings)).body.findings).toEqual(findings);
  });

  it.each([
    ["warning", 498, ["error", "error", "warning"]],
    ["error", 501, ["error", "error", "error"]],
  ])("over 500 are the errors first and then the number left out, as %s", async (severity, errors, severities) => {
    const findings = [finding("warning", "w"), finding("warning", "w"), finding("warning", "w"), ...Array.from({ length: errors }, (_, at) => finding("error", `e${at}`))];
    const sent = (await answerTo(findings)).body.findings;
    expect(sent).toHaveLength(500);
    expect([sent[0].severity, sent[1].severity, sent[498].severity]).toEqual(severities);
    expect(sent[499]).toEqual(leftOut(severity, findings.length - 499));
  });

  it("stay below 1 MiB", async () => {
    const long = "\u00e9".repeat(5000);
    const answer = await answerTo(Array.from({ length: 200 }, () => finding("error", long)));
    const sent = answer.body.findings;
    expect(Buffer.byteLength(answer.text)).toBeLessThan(1024 * 1024);
    const kept = sent.slice(0, -1);
    const size = (list) => list.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)) + 1, 0);
    expect(size(kept)).toBeLessThanOrEqual(ANSWER_FINDINGS_BYTES);
    expect(size([...kept, kept[0]])).toBeGreaterThan(ANSWER_FINDINGS_BYTES);
    expect(sent.at(-1)).toEqual(leftOut("error", 200 - kept.length));
  });
});

describe("the other requests", () => {
  it("answers the version of the check, to HEAD without a body", async () => {
    const { port } = await serve();
    expect((await ask(port, { method: "GET", path: "/version" })).body).toEqual(version);
    expect(await ask(port, { method: "HEAD", path: "/version" })).toMatchObject({ status: 200, text: "" });
  });

  it.each([["GET", "/check"], ["POST", "/version"], ["GET", "/"], ["POST", "/check/"], ["PUT", "/check"]])("answers %s %s as not found", async (method, path) => {
    const { port } = await serve();
    expect((await ask(port, { method, path })).status).toBe(404);
  });

  it("refuses a very long header line and goes on", async () => {
    const { port } = await serve();
    const socket = connect(port, "localhost");
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (data) => (text += data));
    socket.write(`GET /version HTTP/1.1\r\nHost: x\r\nX-Long: ${"a".repeat(20_000)}\r\n\r\n`);
    await new Promise((done) => socket.on("close", done));
    expect(text).toMatch(/^HTTP\/1\.1 431 /);
    expect((await ask(port, { method: "GET", path: "/version" })).status).toBe(200);
  });
});

describe("the service as a process", () => {
  it("listens, checks a package and ends with code 0 on SIGTERM", async () => {
    const child = spawn(process.execPath, [join(SERVICE, "server.mjs")], { env: { ...process.env, PORT: "0", HOST: "localhost" } });
    try {
      const port = await new Promise((done, failed) => {
        child.stdout.on("data", (data) => done(Number(/port (\d+)/.exec(String(data))?.[1])));
        child.on("exit", () => failed(new Error("the service ended")));
      });
      expect((await ask(port, { body: small() })).body).toEqual(clean);
      const ended = new Promise((done) => child.on("exit", (code, signal) => done([code, signal])));
      child.kill("SIGTERM");
      expect(await ended).toEqual([0, null]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("has the libraries of the check at the same versions, also in the lock file", () => {
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    const wanted = read(join(CHECK, "package.json")).dependencies;
    const lock = read(join(SERVICE, "package-lock.json"));
    expect(read(join(SERVICE, "package.json")).dependencies).toEqual(wanted);
    expect(lock.packages[""].dependencies).toEqual(wanted);
    for (const [name, at] of Object.entries(wanted)) expect(lock.packages[`node_modules/${name}`].version).toBe(at);
  });
});
