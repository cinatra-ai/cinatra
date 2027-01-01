// The extension check as an HTTP service (cinatra#3828), over real HTTP on the loopback address.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFile, execSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request, STATUS_CODES } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { RUN_TIME_LIMIT_MS, runExtensionCheck } from "../../../packages/extensions/check/src/run-check.mjs";
import { rulesVersion } from "../../../packages/extensions/check/src/version.mjs";
import { superviseRun } from "../../../packages/extensions/check/src/run-supervisor.mjs";

// Loaded so that, where the service is not there, each test fails by its own assertion.
const { ANSWER_FINDINGS_BYTES, BODY_LIMIT_BYTES, CONNECTION_LIMIT, IDLE_TIME_LIMIT_MS, REQUEST_TIME_LIMIT_MS, TIMEOUT_CHECK_MS, createCheckServer, plainPath } = await import("../../../docker/extension-check/server.mjs").catch(() => ({}));
beforeEach(() => expect(createCheckServer, "the check has its service").toBeTypeOf("function"));

const ROOT = resolve(fileURLToPath(import.meta.url), "../../../..");
const CHECK = join(ROOT, "packages/extensions/check");
const SERVICE = join(ROOT, "docker/extension-check");

const LOOPBACK = "127.0.0.1";

const servers = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

async function serve(options) {
  const logged = [];
  const server = createCheckServer({ log: (...line) => logged.push(line.length === 1 ? line[0] : line), ...options });
  servers.push(server);
  await new Promise((done) => server.listen(0, LOOPBACK, done));
  return { port: server.address().port, logged, server };
}

/** A raw connection: `answer` resolves with all that came back once it has ended. */
function open(port, sent) {
  const socket = connect(port, LOOPBACK);
  let text = "";
  // One character per byte: nothing is replaced or joined wrongly between pieces.
  socket.setEncoding("latin1");
  socket.on("error", (error) => (socket.failed = error.code));
  socket.on("data", (data) => (text += data));
  socket.answer = new Promise((done) => socket.on("close", () => done(text)));
  socket.received = () => text;
  socket.write(sent);
  return socket;
}
const head = (more, path = "/check", method = "POST") => `${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n${more}\r\n`;
/** The whole of an answer Node makes itself, the same on Node 22 and 24. */
const own = (code) => `HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\nConnection: close\r\n\r\n`;
const CONTINUE = "HTTP/1.1 100 Continue\r\n\r\n";
/** The code of each error a connection of `server` ends with: what the platform refused it for. */
function connectionErrors(server) {
  const codes = [];
  server.on("connection", (socket) => socket.on("error", (error) => codes.push(error.code)));
  return codes;
}
/** Watches `console` and the two output streams; the function gives what was written through them. */
function printing() {
  const names = ["error", "log", "warn", "info", "debug", "trace", "dir", "table"];
  const spies = [...names.map((name) => vi.spyOn(console, name)), vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")];
  return () => spies.flatMap((spy) => spy.mock.calls);
}
/** A run that only records what it was given. */
function recorded() {
  const given = [];
  return { given, run: async ({ bytes }) => (given.push(Buffer.from(bytes).toString("latin1")), { state: "checked", findings: [] }) };
}

/** `length` bytes that differ along their whole length: a part dropped, moved or zeroed shows. */
function distinct(length) {
  const bytes = Buffer.alloc(length);
  for (let at = 0; at < length; at += 1) bytes[at] = at % 4 === 0 ? (at >>> 2) & 255 : at % 4 === 1 ? (at >>> 10) & 255 : at % 4 === 2 ? (at >>> 18) & 255 : 7;
  return bytes;
}
const latin1 = (bytes) => bytes.toString("latin1");

/** A run that waits for the test: `started()` resolves when the next run has begun, with its `finish`. */
function heldRun() {
  const begun = [];
  const waiting = [];
  return {
    run: () => new Promise((finish) => (waiting.length ? waiting.shift()(finish) : begun.push(finish))),
    started: () => new Promise((done) => (begun.length ? done(begun.shift()) : waiting.push(done))),
  };
}

const DATE_VALUE = "[A-Z][a-z]{2}, \\d{2} [A-Z][a-z]{2} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT";

/** One request with the length of `body`. */
function ask(port, { method = "POST", path = "/check", body, headers } = {}) {
  return new Promise((done, failed) => {
    const information = [];
    const sent = request({ host: LOOPBACK, port, method, path, headers, agent: false }, (response) => {
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("end", () => {
        // Names, order and repeats as on the wire: `response.headers` drops a second content type.
        const pairs = Array.from({ length: response.rawHeaders.length / 2 }, (_, at) => response.rawHeaders.slice(2 * at, 2 * at + 2));
        const dates = pairs.filter(([name, value]) => name === "Date" && new RegExp(`^${DATE_VALUE}$`).test(value));
        if (dates.length !== 1) return failed(new Error(`expected one date, found ${dates.length}: ${JSON.stringify(pairs)}`));
        try {
          // Bytes that are no UTF-8 fail here, and a byte order mark stays.
          const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
          const { statusCode: code, statusMessage, httpVersion } = response;
          done({ status: code, statusMessage, httpVersion, information, headers: pairs.filter((pair) => pair !== dates[0]), text, body: text ? JSON.parse(text) : undefined });
        } catch (error) {
          failed(error);
        }
      });
    });
    sent.on("information", (interim) => information.push(interim.statusCode));
    sent.on("error", failed);
    sent.end(body);
  });
}

/** The whole of an answer of the service, as `ask` gives it: a key, a byte or a header more shows. */
function reply(code, body) {
  const text = JSON.stringify(body);
  const headers = [["content-type", "application/json"], ["content-length", String(Buffer.byteLength(text))], ["connection", "close"]];
  return { status: code, statusMessage: STATUS_CODES[code], httpVersion: "1.1", information: [], headers, text, body };
}
/** The same as it stands on the connection, without the date. */
function wire(code, body) {
  const { headers, text } = reply(code, body);
  const lines = headers.map(([name, value]) => `${name}: ${value}\r\n`);
  return `HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\n${lines.join("")}\r\n${text}`;
}
/** `text` without its date, which it must have exactly once. */
function undated(text) {
  const dates = text.match(new RegExp(`\r\nDate: ${DATE_VALUE}(?=\r\n)`, "g")) ?? [];
  return dates.length === 1 ? text.replace(dates[0], "") : `expected one date, found ${dates.length}: ${text}`;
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
const NOT_RUN = { state: "not-run" };
const clean = { state: "checked", version, lists: NOT_RUN, findings: [] };
// The run of the service itself also has the hints (extension-check-hints.test.mjs).
// The test packages name no support address.
const noSupport = [{ code: "no_support_address" }];
const served = { ...clean, hints: noSupport };

describe("POST /check", () => {
  const BAD = { agent: "roles.program-file-in-agent", artifact: "manifest.artifact-extraneous-keys", connector: "manifest.connector-missing-access-config", skill: "roles.hitl-declaration-outside-agent" };

  it.each(Object.entries(BAD))("answers the good %s test package with no finding and the bad one with its finding", async (kind, rule) => {
    const { port } = await serve();
    for (const [name, rules] of [[`${kind}-good`, []], [`${kind}-bad`, [rule]]]) {
      const files = folderFiles(join(CHECK, "test-packages", name));
      const answer = await ask(port, { body: packed(files) });
      expect(answer).toEqual(reply(200, answer.body));
      expect(answer.body).toEqual({ state: "checked", version, lists: NOT_RUN, findings: withFile((await runExtensionCheck({ files })).findings), hints: noSupport });
      expect(answer.body.findings.map((finding) => finding.rule)).toEqual(rules);
    }
  });

  it("answers several mistakes together, each with its fix, and runs no install script", async () => {
    const folder = mkdtempSync(join(tmpdir(), "extension-check-service-"));
    const mark = join(folder, "mark");
    try {
      const postinstall = `node -e "require('fs').writeFileSync('${mark}','')"`;
      const files = fileList({ "package.json": manifest({ kind: "connector" }, { scripts: { postinstall } }) });
      const { port } = await serve();
      const answer = await ask(port, { body: packed(files) });
      expect(answer).toEqual(reply(200, answer.body));
      expect(answer.body.findings).toEqual(withFile((await runExtensionCheck({ files })).findings));
      expect(answer.body.findings.map((finding) => finding.rule)).toEqual(expect.arrayContaining(["install.lifecycle-script", "manifest.connector-missing-access-config"]));
      for (const finding of answer.body.findings) expect(finding.fix.length).toBeGreaterThan(0);
      expect(existsSync(mark)).toBe(false);
      // The script does leave its mark where it is run.
      execSync(postinstall);
      expect(existsSync(mark)).toBe(true);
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
    const bytes = body();
    const answer = await ask(port, { body: bytes });
    expect(answer).toEqual(reply(200, answer.body));
    expect(answer.body).toEqual({ state: "checked", version, lists: NOT_RUN, findings: withFile((await runExtensionCheck({ bytes })).findings) });
    expect(answer.body.findings.map((finding) => [finding.rule, finding.severity, finding.file])).toEqual([[rule, "error", ""]]);
    expect(await ask(port, { body: small() })).toEqual(reply(200, served));
  });

  it("gives the run a body of 16 MiB as it was sent, byte for byte", async () => {
    const { run, given } = recorded();
    const { port } = await serve({ run });
    expect(BODY_LIMIT_BYTES).toBe(16 * 1024 * 1024);
    const body = distinct(BODY_LIMIT_BYTES);
    expect(await ask(port, { body })).toEqual(reply(200, clean));
    expect(given).toHaveLength(1);
    expect(given[0].length).toBe(body.length);
    expect(given[0] === latin1(body)).toBe(true);
  });

  it.each([
    ["413 to the largest length the parser takes", () => head("Content-Length: 18446744073709551615\r\n"), 413, "too-large"],
    ["413 to a declared length of one byte more", () => head(`Content-Length: ${BODY_LIMIT_BYTES + 1}\r\n`), 413, "too-large"],
    ["411 to a body without a declared length", () => head("Transfer-Encoding: chunked\r\n"), 411, "length-required"],
    ["411 to no length at all", () => head(""), 411, "length-required"],
    ["411 to another transfer encoding", () => head("Transfer-Encoding: gzip\r\n"), 411, "length-required"],
  ])("answers %s before any of the body is sent, and closes", async (_label, sent, expected, error) => {
    const { run, given } = recorded();
    const { port } = await serve({ run });
    const text = await open(port, sent()).answer;
    expect(undated(text)).toBe(wire(expected, { error }));
    expect(given).toEqual([]);
  });

  it("gives the run the declared bytes, also when they come in several pieces", async () => {
    const { run, given } = recorded();
    const { port, server } = await serve({ run });
    const pieces = [];
    const received = new Promise((done) =>
      server.prependListener("request", (request) => {
        const push = request.push.bind(request);
        request.push = (part, encoding) => {
          if (part) pieces.push(latin1(part));
          const more = push(part, encoding);
          done();
          return more;
        };
      }),
    );
    const socket = open(port, `${head("Content-Length: 4\r\n")}ab`);
    await received;
    expect([socket.received(), given]).toEqual(["", []]);
    socket.write("cd");
    expect(undated(await socket.answer)).toBe(wire(200, clean));
    expect(pieces).toEqual(["ab", "cd"]);
    expect(given).toEqual(["abcd"]);
  });

  // The platform refuses these before the service sees a request.
  it.each([
    ["a length of -1", "Content-Length: -1\r\n", "abcd", "HPE_INVALID_CONTENT_LENGTH"],
    ["a length of 1e3", "Content-Length: 1e3\r\n", "abcd", "HPE_INVALID_CONTENT_LENGTH"],
    ["a length of 0x10", "Content-Length: 0x10\r\n", "abcd", "HPE_INVALID_CONTENT_LENGTH"],
    ["a length too large for the parser", "Content-Length: 99999999999999999999\r\n", "abcd", "HPE_INVALID_CONTENT_LENGTH"],
    ["a length of +4", "Content-Length: +4\r\n", "abcd", "HPE_INVALID_CONTENT_LENGTH"],
    ["two lengths that differ", "Content-Length: 4\r\nContent-Length: 5\r\n", "abcd", "HPE_UNEXPECTED_CONTENT_LENGTH"],
    ["two lengths that agree", "Content-Length: 4\r\nContent-Length: 4\r\n", "abcd", "HPE_UNEXPECTED_CONTENT_LENGTH"],
    ["a length, then a transfer encoding", "Content-Length: 4\r\nTransfer-Encoding: chunked\r\n", "0\r\n\r\n", "HPE_INVALID_TRANSFER_ENCODING"],
    ["a transfer encoding, then a length", "Transfer-Encoding: chunked\r\nContent-Length: 4\r\n", "0\r\n\r\n", "HPE_INVALID_CONTENT_LENGTH"],
  ])("answers %s with 400 and runs nothing", async (_label, headers, sent, refusal) => {
    const { run, given } = recorded();
    const { port, logged, server } = await serve({ run });
    const refused = connectionErrors(server);
    expect(await open(port, `${head(headers)}${sent}`).answer).toBe(own(400));
    expect(refused).toEqual([refusal]);
    expect([given, logged]).toEqual([[], []]);
  });

  it("gives the run no byte beyond the declared length, though surplus that is no request gets 400 in place of the findings", async () => {
    const { run, given } = recorded();
    const { port, server } = await serve({ run });
    const refused = connectionErrors(server);
    const text = await open(port, `${head("Content-Length: 4\r\n")}abcdEXTRA`).answer;
    expect(text).toBe(own(400));
    // What follows the body is read as the next request, and it is none.
    expect(refused).toEqual(["HPE_INVALID_METHOD"]);
    expect(given).toEqual(["abcd"]);
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(given).toEqual(["abcd", latin1(small())]);
  });

  it("runs nothing when the client leaves before the declared bytes are there, and frees the run", async () => {
    const { run, given } = recorded();
    const { port, logged, server } = await serve({ run });
    const arrived = new Promise((done) => server.once("request", (request) => done(request)));
    const socket = open(port, `${head("Content-Length: 4\r\n")}ab`);
    const request = await arrived;
    expect(await ask(port, { body: small() })).toEqual(reply(503, { error: "busy" }));
    const gone = new Promise((done) => request.once("close", done));
    socket.destroy();
    await gone;
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(given).toEqual([latin1(small())]);
    // Read after a whole further request: by now the service has seen the body end early.
    expect(logged).toEqual([]);
  });

  it.each([
    ["though the body is not all there", "", "ab"],
    ["without asking a client that waits for it", "Expect: 100-continue\r\n", ""],
  ])("answers 500 where the buffer for the body cannot be made, %s", async (_label, expecting, part) => {
    const { run, given } = recorded();
    const { port, logged } = await serve({ run });
    const alloc = Buffer.alloc;
    const made = vi.spyOn(Buffer, "alloc").mockImplementation((size, ...rest) => {
      if (size === 4321) throw new RangeError("no room");
      return alloc(size, ...rest);
    });
    const text = await open(port, `${head(`${expecting}Content-Length: 4321\r\n`)}${part}`).answer;
    expect(undated(text)).toBe(wire(500, { error: "failed" }));
    expect(made).toHaveBeenCalledWith(4321);
    expect([given, logged]).toEqual([[], ["The request failed: RangeError"]]);
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(given).toEqual([latin1(small())]);
  });

  it("sets Node's request, header and idle timeouts, the first two checked once a second", async () => {
    const { server } = await serve();
    // Nothing moves on the connection while a run is on, so this stands well above the time of a run.
    expect([IDLE_TIME_LIMIT_MS, server.timeout]).toEqual([60_000, 60_000]);
    expect(IDLE_TIME_LIMIT_MS).toBeGreaterThan(2 * RUN_TIME_LIMIT_MS);
    expect([REQUEST_TIME_LIMIT_MS, TIMEOUT_CHECK_MS]).toEqual([30_000, 1_000]);
    expect([server.requestTimeout, server.headersTimeout, server.connectionsCheckingInterval]).toEqual([REQUEST_TIME_LIMIT_MS, REQUEST_TIME_LIMIT_MS, TIMEOUT_CHECK_MS]);
  });

  it("gives the run to a request with fewer bytes than declared, ends it with 408 once its time is up, and is then free", async () => {
    const { run, given } = recorded();
    const { port, logged, server } = await serve({ run, requestTimeMs: 10_000, checkEveryMs: 100 });
    const arrived = new Promise((done) => server.once("request", done));
    const begun = performance.now();
    const socket = open(port, `${head("Content-Length: 4\r\n")}ab`);
    await arrived;
    expect(await ask(port, { body: small() })).toEqual(reply(503, { error: "busy" }));
    expect(await socket.answer).toBe(own(408));
    // Not before the time: a loaded machine can only make this longer.
    expect(performance.now() - begun).toBeGreaterThanOrEqual(10_000);
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(given).toEqual([latin1(small())]);
    expect(logged).toEqual([]);
  }, 40_000);

  it("ends a request with no end of its headers with 408 once its time is up, before the service sees it", async () => {
    const { run, given } = recorded();
    const { port, server } = await serve({ run, requestTimeMs: 1_000, checkEveryMs: 100 });
    let seen = 0;
    server.on("request", () => (seen += 1));
    const begun = performance.now();
    expect(await open(port, "POST /check HTTP/1.1\r\nHost: x\r\n").answer).toBe(own(408));
    expect(performance.now() - begun).toBeGreaterThanOrEqual(1_000);
    expect([seen, given]).toEqual([0, []]);
  }, 20_000);

  it("does not end a run that takes longer than the time of the request", async () => {
    // The run waits for the 408 of a request begun after it: then the time of its own has passed too.
    let later;
    const { port } = await serve({
      run: async () => {
        later = await open(port, "POST /check HTTP/1.1\r\nHost: x\r\n").answer;
        return { state: "checked", findings: [] };
      },
      requestTimeMs: 2_000,
      checkEveryMs: 100,
    });
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(later).toBe(own(408));
  }, 20_000);

  it.each([
    ["a checked package", () => `${head("Content-Length: 1\r\n")}a`, 200, clean],
    ["the version", () => head("", "/version", "GET"), 200, version],
    ["another path", () => head("", "/nope", "GET"), 404, { error: "not-found" }],
  ])("closes the connection behind %s, though the client asks to keep it", async (_label, sent, expected, body) => {
    const { port } = await serve({ run: recorded().run });
    const socket = open(port, sent());
    expect(undated(await socket.answer)).toBe(wire(expected, body));
    expect(socket.failed).toBeUndefined();
  });

  const MANY = "X:a\r\n".repeat(2_100);
  it.each([
    ["checks a request", 4, 200, clean, ["abcd"]],
    ["answers 413 to an oversized length", BODY_LIMIT_BYTES + 1, 413, { error: "too-large" }, []],
  ])("%s behind 2,100 headers", async (_label, length, expected, body, runs) => {
    const { run, given } = recorded();
    const { port } = await serve({ run });
    const socket = open(port, `${head(`${MANY}Content-Length: ${length}\r\n`)}${expected === 200 ? "abcd" : ""}`);
    expect(undated(await socket.answer)).toBe(wire(expected, body));
    expect(socket.failed).toBeUndefined();
    expect(given).toEqual(runs);
  });

  it("leaves headers over 16 KiB to Node, which answers 431", async () => {
    const { run, given } = recorded();
    const { port, server } = await serve({ run });
    const refused = connectionErrors(server);
    expect(await open(port, head(`X: ${"a".repeat(17_000)}\r\nContent-Length: 4\r\n`)).answer).toBe(own(431));
    expect([refused, given]).toEqual([["HPE_HEADER_OVERFLOW"], []]);
  });

  const EXPECT = "Expect: 100-continue\r\n";
  it.each([
    ["413", `Content-Length: ${16 * 1024 * 1024 + 1}\r\n`, 413, "too-large"],
    ["411", "", 411, "length-required"],
  ])("answers %s to a client that waits to be asked for its body, without asking for it", async (_label, headers, expected, error) => {
    const { port } = await serve({ run: recorded().run });
    const text = await open(port, head(`${EXPECT}${headers}`)).answer;
    // Also: no "100 Continue" before it.
    expect(undated(text)).toBe(wire(expected, { error }));
  });

  it("answers 503 to a client that waits to be asked for its body, without asking for it", async () => {
    const { run, started } = heldRun();
    const { port } = await serve({ run });
    const first = ask(port, { body: small() });
    const finish = await started();
    const text = await open(port, head(`${EXPECT}Content-Length: 4\r\n`)).answer;
    expect(undated(text)).toBe(wire(503, { error: "busy" }));
    finish({ state: "checked", findings: [] });
    expect(await first).toEqual(reply(200, clean));
  });

  it("asks for the body of a request that passed, and checks it", async () => {
    const { run, given } = recorded();
    const { port } = await serve({ run });
    const socket = open(port, head(`${EXPECT}Content-Length: 4\r\n`));
    await new Promise((done) => socket.once("data", done));
    expect([socket.received(), given]).toEqual(["HTTP/1.1 100 Continue\r\n\r\n", []]);
    socket.write("abcd");
    expect(undated(await socket.answer)).toBe(`${CONTINUE}${wire(200, clean)}`);
    expect(given).toEqual(["abcd"]);
  });

  it("takes only the first request of a connection, and runs nothing for the one behind it", async () => {
    const { run, given } = recorded();
    const { port, server } = await serve({ run });
    const reached = [];
    server.on("request", (request) => reached.push(request.url));
    const text = await open(port, `${head("", "/nope", "GET")}${head("Content-Length: 4\r\n")}abcd`).answer;
    expect(undated(text)).toBe(wire(404, { error: "not-found" }));
    // The one behind it did reach the service, with its whole body in the same write.
    expect(reached).toEqual(["/nope", "/check"]);
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(given).toEqual([latin1(small())]);
  });

  it.each([
    ["a request of HTTP/1.0 without Host", "POST /check HTTP/1.0\r\nContent-Length: 4\r\n\r\n"],
    ["a request that asks for an upgrade", head("Upgrade: websocket\r\nContent-Length: 4\r\n").replace("Connection: keep-alive", "Connection: upgrade")],
  ])("checks %s as any other", async (_label, sent) => {
    const { run, given } = recorded();
    const { port } = await serve({ run });
    expect(undated(await open(port, `${sent}abcd`).answer)).toBe(wire(200, clean));
    expect(given).toEqual(["abcd"]);
  });

  it("answers a PUT with a body as not found, and runs nothing", async () => {
    const { run, given } = recorded();
    const { port } = await serve({ run });
    const text = await open(port, `${head("Content-Length: 4\r\n", "/check", "PUT")}abcd`).answer;
    expect(undated(text)).toBe(wire(404, { error: "not-found" }));
    expect(given).toEqual([]);
  });

  it("takes eight connections, drops the next without an answer, and takes one again when one has closed", async () => {
    const { port, server } = await serve();
    const accepted = [];
    server.on("connection", (socket) => accepted.push(socket));
    let dropped = 0;
    server.on("drop", () => (dropped += 1));
    const open8 = Array.from({ length: 8 }, () => open(port, ""));
    await vi.waitFor(() => expect(accepted).toHaveLength(8), { timeout: 20_000 });
    expect(await open(port, head("", "/version", "GET")).answer).toBe("");
    expect([accepted.length, dropped]).toEqual([8, 1]);
    const closed = Promise.race(accepted.map((socket) => new Promise((done) => socket.once("close", done))));
    open8[0].destroy();
    await closed;
    expect(await ask(port, { method: "GET", path: "/version" })).toEqual(reply(200, version));
    expect([CONNECTION_LIMIT, server.maxConnections]).toEqual([8, 8]);
  }, 30_000);

  it("ends a connection whose client reads nothing, once nothing moves on it", async () => {
    const { port, server } = await serve({ idleTimeMs: 1_000 });
    // No request is made, so no answer is given and the keep-alive timer is never set.
    const closed = new Promise((done) =>
      server.once("connection", (socket) => {
        let waiting;
        // Before Node's own listener, which ends the connection: what still waits to be sent when the timer fires.
        socket.prependListener("timeout", () => (waiting = socket.writableLength));
        socket.once("close", () => done(waiting));
        // Far more than the system takes for a client that does not read.
        socket.write(Buffer.alloc(64 * 1024 * 1024));
      }),
    );
    const socket = open(port, "");
    // Also where the test fails or runs out of time.
    onTestFinished(() => void socket.destroy());
    socket.pause();
    // A number: the timer fired. Above 0: the client's not reading had stopped the sending.
    expect(await closed).toBeGreaterThan(0);
  }, 20_000);

  it("answers 503 while a run is under way, and the next request after it", async () => {
    const { run, started } = heldRun();
    const { port } = await serve({ run });
    let answered = false;
    const first = ask(port, { body: small() }).then((answer) => ((answered = true), answer));
    const finish = await started();
    expect(await ask(port, { body: small() })).toEqual(reply(503, { error: "busy" }));
    expect(await ask(port, { method: "GET", path: "/version" })).toEqual(reply(200, version));
    expect(answered).toBe(false);
    finish({ state: "checked", findings: [] });
    expect(await first).toEqual(reply(200, clean));
    const third = ask(port, { body: small() });
    (await started())({ state: "checked", findings: [] });
    expect(await third).toEqual(reply(200, clean));
  });

  it.each([
    ["411 to no length", head(""), 411, "length-required"],
    ["413 to a length over the limit", head(`Content-Length: ${BODY_LIMIT_BYTES + 1}\r\n`), 413, "too-large"],
  ])("answers %s also while a run is under way, not that it is busy", async (_label, sent, code, error) => {
    const { run, started } = heldRun();
    const { port } = await serve({ run });
    const first = ask(port, { body: small() });
    const finish = await started();
    expect(undated(await open(port, sent).answer)).toBe(wire(code, { error }));
    // The run was still on: a request with a length the service takes is told so.
    expect(undated(await open(port, head("Content-Length: 4\r\n")).answer)).toBe(wire(503, { error: "busy" }));
    finish({ state: "checked", findings: [] });
    expect(await first).toEqual(reply(200, clean));
  });

  const KEY = "made-up-key-0000";
  const UNSENT = "The answer could not be sent: the connection had closed.";

  const worker = (code) => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  const supervised = (limits) => (input) => superviseRun(input, limits);
  // A heap flag of the process replaces the limit of the worker, so this run has a
  // process of its own, with no flag. The worker keeps a fixed amount and then
  // ends: without the limit it would end without an answer.
  const withoutFlags = (heapMb, code) => () =>
    new Promise((done, failed) => {
      const supervisor = new URL("../../../packages/extensions/check/src/run-supervisor.mjs", import.meta.url).href;
      const script = `const { superviseRun } = await import(${JSON.stringify(supervisor)});
        console.log(JSON.stringify(await superviseRun({ files: [] }, { timeoutMs: 60000, heapMb: ${heapMb}, worker: new URL(${JSON.stringify(worker(code).href)}) })));`;
      execFile(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, NODE_OPTIONS: "" }, timeout: 80_000 }, (error, stdout) => (error ? failed(error) : done(JSON.parse(stdout))));
    });
  const EATS = "const kept = []; while (kept.length < 768) kept.push(new Array(131072).fill(kept.length));";

  it.each([
    ["its time is up", "stopped-after-20-seconds", supervised({ timeoutMs: 500, heapMb: 512, worker: worker("setInterval(() => {}, 1000)") }), "The check did not finish within 0.5 seconds."],
    ["the worker ends without an answer", "could-not-run", supervised({ timeoutMs: 20_000, heapMb: 512, worker: worker("process.exit(1)") }), "The check ended without an answer."],
    ["the worker fails", "could-not-run", supervised({ timeoutMs: 20_000, heapMb: 512, worker: worker("throw new Error('made-up')") }), "The check failed. made-up"],
    ["the worker goes over its heap limit", "could-not-run", withoutFlags(32, EATS), expect.stringMatching(/^The check ran out of memory\. /)],
  ])("gives a run whose %s no findings, and takes the next request", async (_label, state, first, reason) => {
    const results = [];
    const { port, logged } = await serve({
      run: async (input) => {
        const result = await (results.length === 0 ? first(input) : runExtensionCheck(input));
        results.push(result);
        return result;
      },
    });
    const answer = await ask(port, { body: small() });
    expect(results).toEqual([{ state, reason }]);
    expect(answer).toEqual(reply(200, { state, version, lists: NOT_RUN }));
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(logged).toEqual([`The run answered ${state}.`]);
  }, 90_000);

  it("keeps the run of a client that left, and takes the next request after it", async () => {
    const { run, started } = heldRun();
    const { port, logged, server } = await serve({ run });
    const arrived = new Promise((done) => server.once("request", (incoming) => done(incoming.socket)));
    const left = request({ host: LOOPBACK, port, method: "POST", path: "/check", agent: false });
    left.on("error", () => {});
    left.end(small());
    const socket = await arrived;
    const finish = await started();
    const gone = new Promise((done) => socket.once("close", done));
    left.destroy();
    await gone;
    expect(await ask(port, { body: small() })).toEqual(reply(503, { error: "busy" }));
    finish({ state: "checked", findings: [] });
    const next = ask(port, { body: small() });
    (await started())({ state: "checked", findings: [] });
    expect(await next).toEqual(reply(200, clean));
    expect(logged).toEqual([UNSENT]);
  });

  const FIRST = `${head("Content-Length: 4\r\n")}abcd`;
  it.each([
    ["ends its sending side after the body", (socket) => socket.end()],
    ["sends a CONNECT behind it", (socket) => socket.write("CONNECT localhost:443 HTTP/1.1\r\nHost: x\r\n\r\n")],
  ])("sends no answer to a client that %s during the run, and logs that", async (_label, then) => {
    const { run, started } = heldRun();
    const { port, logged } = await serve({ run });
    const socket = open(port, FIRST);
    const finish = await started();
    then(socket);
    expect(await socket.answer).toBe("");
    finish({ state: "checked", findings: [] });
    await vi.waitFor(() => expect(logged).toEqual([UNSENT]), { timeout: 20_000 });
  }, 30_000);

  // No claim that the first answer arrives: the service closes with the further
  // requests unread, and that can reset the connection.
  it("stops reading a connection that sends further requests during its run, runs only the first, closes it, and is free again", async () => {
    const held = heldRun();
    const given = [];
    const run = ({ bytes }) => (given.push(latin1(Buffer.from(bytes))), given.length === 1 ? held.run() : { state: "checked", findings: [] });
    const { port, server } = await serve({ run });
    let seen = 0;
    let accepted;
    server.prependListener("request", () => (seen += 1));
    server.once("connection", (socket) => (accepted = socket));
    // `open` listens for errors of the client's socket: a reset is allowed here.
    const socket = open(port, FIRST);
    onTestFinished(() => void socket.destroy());
    const finish = await held.started();
    // Each could start a run of its own.
    socket.write(FIRST.repeat(30_000));
    // Until the server has stopped reading, or has seen far more than it may.
    await vi.waitFor(() => expect(accepted.isPaused() || seen >= 10_000).toBe(true), { timeout: 30_000, interval: 50 });
    expect(seen).toBeGreaterThan(1);
    expect(seen).toBeLessThan(10_000);
    finish({ state: "checked", findings: [] });
    // Resolves once the connection has closed, which only the server has begun.
    await socket.answer;
    // Closed with the rest unread, not after serving it.
    expect(seen).toBeLessThan(10_000);
    expect(given).toEqual(["abcd"]);
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(given).toEqual(["abcd", latin1(small())]);
  }, 60_000);

  it("takes a request behind one that Node answers 417 itself", async () => {
    const { run, given } = recorded();
    const { port } = await serve({ run });
    const text = await open(port, `${head("Expect: other\r\nContent-Length: 0\r\n")}${FIRST}`).answer;
    // Two answers with a date each: Node's own, which keeps the connection, then the service's.
    const second = text.indexOf("HTTP/1.1 200");
    expect(undated(text.slice(0, second))).toBe("HTTP/1.1 417 Expectation Failed\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
    expect(undated(text.slice(second))).toBe(wire(200, clean));
    expect(given).toEqual(["abcd"]);
  });

  it("gives the run to a client that declares a body and sends none, ends it with 408, and is then free", async () => {
    const { run, given } = recorded();
    const { port, server } = await serve({ run, requestTimeMs: 10_000, checkEveryMs: 100 });
    const arrived = new Promise((done) => server.once("checkContinue", done));
    const socket = open(port, head("Expect: 100-continue\r\nContent-Length: 4\r\n"));
    await arrived;
    expect(await ask(port, { body: small() })).toEqual(reply(503, { error: "busy" }));
    expect(await socket.answer).toBe(`${CONTINUE}${own(408)}`);
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(given).toEqual([latin1(small())]);
  }, 40_000);

  it.each(["could-not-run", "stopped-after-20-seconds"])("answers %s without findings, and logs the state without the reason", async (state) => {
    const printed = printing();
    const { port, logged } = await serve({ run: async () => ({ state, reason: `The check failed. ${KEY}` }) });
    expect(await ask(port, { body: small() })).toEqual(reply(200, { state, version, lists: NOT_RUN }));
    // And as it stands on the connection, without the date.
    expect(undated(await open(port, `${head("Content-Length: 1\r\n")}a`).answer)).toBe(wire(200, { state, version, lists: NOT_RUN }));
    expect(logged).toEqual([`The run answered ${state}.`, `The run answered ${state}.`]);
    expect(printed()).toEqual([]);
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
    const printed = printing();
    let calls = 0;
    const { port, logged } = await serve({
      run: async () => {
        if (calls++ === 0) throw failure;
        return { state: "checked", findings: [] };
      },
    });
    expect(await ask(port, { body: small() })).toEqual(reply(500, { error: "failed" }));
    expect(await ask(port, { body: small() })).toEqual(reply(200, clean));
    expect(calls).toBe(2);
    expect(logged).toEqual([`The request failed: ${logs}`]);
    expect(printed()).toEqual([]);
  });
});

describe("the findings of an answer", () => {
  const finding = (severity, message) => ({ rule: "made-up.rule", severity, file: "a", message, fix: "f" });
  const answerTo = async (findings) => {
    const { port } = await serve({ run: async () => ({ state: "checked", findings }) });
    const answer = await ask(port, { body: Buffer.from("a") });
    expect(answer).toEqual(reply(200, answer.body));
    return answer;
  };
  const leftOut = (severity, number) => ({ rule: "check.findings-left-out", severity, file: "", message: `Findings left out of this answer: ${number}.`, fix: "Correct the listed findings and submit the package again." });

  it("are well-formed text", async () => {
    const answer = await answerTo([{ ...finding("error", "a\ud800b"), file: "c\udc00" }]);
    expect(answer.text).not.toMatch(/\\ud[89a-f]/i);
    expect(answer.body.findings).toEqual([{ ...finding("error", "a\ufffdb"), file: "c\ufffd" }]);
  });

  it("are all sent in their order up to 500", async () => {
    const findings = [finding("warning", "w"), ...Array.from({ length: 499 }, (_, at) => finding("error", `e${at}`))];
    expect((await answerTo(findings)).body.findings).toEqual(findings);
  });

  it.each([
    ["warning", 498],
    ["error", 501],
  ])("over 500 are the errors first and then the number left out, as %s", async (severity, errors) => {
    const warnings = ["w0", "w1", "w2"].map((message) => finding("warning", message));
    const faults = Array.from({ length: errors }, (_, at) => finding("error", `e${at}`));
    const ordered = [...faults, ...warnings];
    expect((await answerTo([...warnings, ...faults])).body.findings).toEqual([...ordered.slice(0, 499), leftOut(severity, ordered.length - 499)]);
  });

  it("leave out one that does not fit and list the ones behind it", async () => {
    const huge = finding("error", "x".repeat(ANSWER_FINDINGS_BYTES));
    const behind = [finding("error", "e"), finding("warning", "w")];
    expect((await answerTo([huge, ...behind])).body.findings).toEqual([...behind, leftOut("error", 1)]);
  });

  it.each(["error", "warning"])("name none as listed where the only %s does not fit", async (severity) => {
    const fix = "Run the extension check on the package to read them, correct them and submit it again.";
    expect((await answerTo([finding(severity, "x".repeat(ANSWER_FINDINGS_BYTES))])).body.findings).toEqual([{ ...leftOut(severity, 1), fix }]);
  });

  it("stay below 1 MiB", async () => {
    const long = "\u00e9".repeat(5000);
    const answer = await answerTo(Array.from({ length: 200 }, () => finding("error", long)));
    const sent = answer.body.findings;
    expect(Buffer.byteLength(answer.text)).toBeLessThan(1024 * 1024);
    const kept = sent.slice(0, -1);
    expect(kept).toEqual(Array(kept.length).fill(finding("error", long)));
    const size = (list) => list.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)) + 1, 0);
    expect(size(kept)).toBeLessThanOrEqual(ANSWER_FINDINGS_BYTES);
    expect(size([...kept, kept[0]])).toBeGreaterThan(ANSWER_FINDINGS_BYTES);
    // The finding with the number stands outside that count.
    expect(size(sent) - size(kept)).toBeLessThan(300);
    expect(sent.at(-1)).toEqual(leftOut("error", 200 - kept.length));
  });
});

describe("the function for the paths of the check", () => {
  it("puts / where the given separator stands between the parts", () => {
    expect(plainPath("src\\sub\\a.mjs", "\\")).toBe("src/sub/a.mjs");
    expect(plainPath("src/sub/a.mjs", "/")).toBe("src/sub/a.mjs");
  });
});

describe("the other requests", () => {
  it("answers the version of the check", async () => {
    const { port } = await serve();
    expect(await ask(port, { method: "GET", path: "/version" })).toEqual(reply(200, version));
  });

  it.each([["GET", "/check"], ["POST", "/version"], ["GET", "/"], ["POST", "/check/"], ["PUT", "/check"]])("answers %s %s as not found", async (method, path) => {
    const { port } = await serve();
    expect(await ask(port, { method, path })).toEqual(reply(404, { error: "not-found" }));
  });
});

describe("the service as a process", () => {
  it("listens, checks a package and ends with code 0 on SIGTERM", async () => {
    const child = spawn(process.execPath, [join(SERVICE, "server.mjs")], { env: { ...process.env, PORT: "0", HOST: LOOPBACK } });
    try {
      const port = await new Promise((done, failed) => {
        child.stdout.on("data", (data) => done(Number(/port (\d+)/.exec(String(data))?.[1])));
        child.on("exit", () => failed(new Error("the service ended")));
      });
      expect(await ask(port, { body: small() })).toEqual(reply(200, served));
      const ended = new Promise((done) => child.on("exit", (code, signal) => done([code, signal])));
      child.kill("SIGTERM");
      expect(await ended).toEqual([0, null]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("ends on SIGTERM without waiting for a request under way, which gets no answer", async () => {
    const child = spawn(process.execPath, [join(SERVICE, "server.mjs")], { env: { ...process.env, PORT: "0", HOST: LOOPBACK } });
    try {
      const port = await new Promise((done, failed) => {
        child.stdout.on("data", (data) => done(Number(/port (\d+)/.exec(String(data))?.[1])));
        child.on("exit", () => failed(new Error("the service ended")));
      });
      const socket = open(port, head("Expect: 100-continue\r\nContent-Length: 4\r\n"));
      // Asked for its body: the request has passed the checks and has the run.
      await new Promise((done) => socket.once("data", done));
      const ended = new Promise((done) => child.on("exit", (code, signal) => done([code, signal])));
      const begun = performance.now();
      child.kill("SIGTERM");
      expect(await ended).toEqual([0, null]);
      // Far below the time of the request, at which the connection would end by itself.
      expect(performance.now() - begun).toBeLessThan(5_000);
      expect(await socket.answer).toBe("HTTP/1.1 100 Continue\r\n\r\n");
    } finally {
      child.kill("SIGKILL");
    }
  }, 40_000);

  it("has the libraries of the check at the same versions, also in the lock file", () => {
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    const wanted = read(join(CHECK, "package.json")).dependencies;
    const lock = read(join(SERVICE, "package-lock.json"));
    // The service alone compares versions and names, for its list step.
    const root = read(join(ROOT, "package.json")).devDependencies;
    const own = Object.fromEntries(["semver", "validate-npm-package-name"].map((name) => [name, root[name]]));
    for (const at of Object.values(own)) expect(at).toMatch(/^\d+\.\d+\.\d+$/);
    const installed = { ...wanted, ...own };
    expect(read(join(SERVICE, "package.json")).dependencies).toEqual(installed);
    expect(lock.packages[""].dependencies).toEqual(installed);
    for (const [name, at] of Object.entries(installed)) expect(lock.packages[`node_modules/${name}`].version).toBe(at);
  });
});
