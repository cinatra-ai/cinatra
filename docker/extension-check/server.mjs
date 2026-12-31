// The shared extension check as an HTTP service (cinatra#3828).
//
//   POST /check    the body is one package tarball. The answer is
//                  { state, version, findings }; without `findings` when the
//                  state is not "checked".
//   GET  /version  { number, digest } of the check.
//
// One run at a time: a second POST /check is answered 503 while one is read or
// checked. The run has its own time and memory limits (run-check.mjs).
//
// An answer of the service given before the body has been read to its end closes
// the connection: what the client still sends is not kept.
//
// The check is read from packages/extensions/check, two folders up: an image
// keeps both folders at their places in the repository and installs the lock
// file of this folder at their common root, where both find the libraries.
//
// Logged: the port at the start, the state of a run that could not check, and for a failed request the
// class of the error and its code. No message of an error: it can quote a file of
// a package, and that file can hold a key.

import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { runExtensionCheck } from "../../packages/extensions/check/src/run-check.mjs";
import { rulesVersion } from "../../packages/extensions/check/src/version.mjs";

export const BODY_LIMIT_BYTES = 16 * 1024 * 1024;
export const BODY_TIME_LIMIT_MS = 30_000;
// The caller reads less than 1 MiB and lists 500 findings.
export const ANSWER_FINDINGS_LIMIT = 500;
export const ANSWER_FINDINGS_BYTES = 900_000;

const CHECK = fileURLToPath(new URL("../../packages/extensions/check/", import.meta.url));

/** A path of this platform in the form the check takes: "/" between the parts. */
export const plainPath = (path, separator = sep) => path.split(separator).join("/");

function versionOfCheck() {
  const sources = readdirSync(join(CHECK, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => plainPath(relative(CHECK, join(entry.parentPath, entry.name))));
  return rulesVersion(["package.json", ...sources].map((path) => ({ path, bytes: readFileSync(join(CHECK, path)) })));
}

// Only what cannot carry text of a package: a built-in class name, and a code of
// Node, of the system or of zlib, which are capitals and "_".
const ERROR_NAMES = new Set(["Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError"]);
const ERROR_CODE = /^(ERR_[A-Z_]{1,60}|E[A-Z]{1,20}|Z_[A-Z_]{1,20})$/;
const errorClass = (error) => {
  const name = ERROR_NAMES.has(error?.name) ? error.name : "Error";
  return typeof error?.code === "string" && ERROR_CODE.test(error.code) ? `${name} ${error.code}` : name;
};

// The caller needs `file` as a text, and its JSON reader refuses half a character pair.
const sendable = (finding) =>
  Object.fromEntries(Object.entries({ file: "", ...finding }).map(([key, value]) => [key, typeof value === "string" ? value.toWellFormed() : value]));

/** All findings, or, over a limit, the errors first, each that still fits, and how many are left out. */
function bounded(findings) {
  const all = findings.map(sendable);
  const size = (finding) => Buffer.byteLength(JSON.stringify(finding)) + 1;
  if (all.length <= ANSWER_FINDINGS_LIMIT && all.reduce((sum, finding) => sum + size(finding), 0) <= ANSWER_FINDINGS_BYTES) return all;
  const ordered = all.sort((a, b) => (b.severity === "error") - (a.severity === "error"));
  const kept = [];
  let bytes = 0;
  for (const finding of ordered) {
    if (kept.length === ANSWER_FINDINGS_LIMIT - 1) break;
    // One that does not fit is left out; a smaller one behind it can still fit.
    if (bytes + size(finding) > ANSWER_FINDINGS_BYTES) continue;
    bytes += size(finding);
    kept.push(finding);
  }
  const errors = (list) => list.filter((finding) => finding.severity === "error").length;
  return [...kept, {
    rule: "check.findings-left-out",
    severity: errors(ordered) > errors(kept) ? "error" : "warning",
    file: "",
    message: `Findings left out of this answer: ${ordered.length - kept.length}.`,
    fix: kept.length
      ? "Correct the listed findings and submit the package again."
      : "Run the extension check on the package to read them, correct them and submit it again.",
  }];
}

let held = 0;
/** The bytes of request bodies that are kept while they are read. For a test. */
export const heldBodyBytes = () => held;

/**
 * `{ bytes }` of the whole body, or `{ status }`: too large, too slow or broken off.
 * Each part is copied into `storage`, whose size is the limit, so that what is kept
 * does not grow with the number of parts. With the result the listeners are off.
 */
function readBody(request, storage, timeMs) {
  return new Promise((resolve) => {
    let length = 0;
    const done = (result) => {
      clearTimeout(timer);
      request.off("data", take).off("end", end).off("close", close);
      held -= length;
      resolve(result);
    };
    const end = () => done({ bytes: storage.subarray(0, length) });
    const close = () => done({ status: 400 });
    const take = (chunk) => {
      if (length + chunk.length > storage.length) return done({ status: 413 });
      length += chunk.copy(storage, length);
      held += chunk.length;
    };
    const timer = setTimeout(done, timeMs, { status: 408 });
    request.on("data", take);
    request.on("end", end);
    request.on("close", close);
  });
}

/** The server, not yet listening. A test gives `run`, `bodyTimeMs` or `log`. */
export function createCheckServer({ run = runExtensionCheck, bodyTimeMs = BODY_TIME_LIMIT_MS, log = console.error } = {}) {
  const version = versionOfCheck();
  let busy = false;
  // For one body at a time; a run copies what it is given when it is called.
  const storage = Buffer.allocUnsafe(BODY_LIMIT_BYTES);
  const server = createServer(async (request, response) => {
    const send = (status, body, headers) => {
      const text = JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
      response.end(text);
    };
    // For an answer with a body still unread: Node ends the connection behind it.
    const sendAndClose = (status, body) => send(status, body, { connection: "close" });
    if (request.url === "/version" && (request.method === "GET" || request.method === "HEAD")) return sendAndClose(200, version);
    if (request.url !== "/check" || request.method !== "POST") return sendAndClose(404, { error: "not-found" });
    if (busy) return sendAndClose(503, { error: "busy" });
    busy = true;
    try {
      const { bytes, status } = await readBody(request, storage, bodyTimeMs);
      if (status === 408) return sendAndClose(408, { error: "too-slow" });
      if (status === 413) return sendAndClose(413, { error: "too-large" });
      // The client is gone; this answer reaches no one.
      if (status) return send(status, { error: "broken-off" });
      const result = await run({ bytes });
      if (result.state !== "checked") log(`The run answered ${result.state}.`);
      send(200, { state: result.state, version, ...(result.state === "checked" ? { findings: bounded(result.findings) } : {}) });
    } catch (error) {
      log(`The request failed: ${errorClass(error)}`);
      send(500, { error: "failed" });
    } finally {
      busy = false;
    }
  });
  // Node hands a CONNECT request to this event only, with the socket and no
  // listener for its errors.
  server.on("connect", (request, socket) => {
    const text = JSON.stringify({ error: "not-found" });
    socket.on("error", () => {});
    socket.end(`HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\ncontent-length: ${text.length}\r\nconnection: close\r\n\r\n${text}`, () => socket.destroy());
  });
  return server;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createCheckServer();
  server.listen(Number(process.env.PORT ?? 8080), process.env.HOST, () => console.log(`The extension check listens on port ${server.address().port}.`));
  // As the first process of a container, Node ends on a signal only when told to.
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
}
