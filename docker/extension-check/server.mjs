// The shared extension check as an HTTP service (cinatra#3828).
//
//   POST /check    the body is one package tarball, with its length declared. The
//                  answer is { state, version, lists, findings, hints }; without
//                  `findings` and `hints` when the state is not "checked". `notRead` lists
//                  the places ({ file, line }) whose loading was not read, and
//                  `notReadLeftOut` counts those over the limit of the list. `lists` says what the list of
//                  known-bad packages was compared with:
//                  { state: "checked", day, notCompared } it was, with the day of
//                    the list; `notCompared` counts the files and packages that
//                    could not be compared;
//                  { state: "not-run" } it was not: no list is given, or the run
//                    ended before;
//                  { state: "unreadable" } a list is given and cannot be read; the
//                    state of the answer is then "could-not-run".
//   GET  /version  { number, digest } of the check.
//
// Beside the common check, a step of the service finds an import of a library or
// file that the package does not contain (imports.mjs). It needs a writable
// temporary folder.
//
// `hints` are for the person who approves an extension (hints.mjs): at most 100 and at most
// 100,000 bytes, of them at most 20 links of a README, with `hintsLeftOut` for the number of
// the others. Without `hints` they could not be read.
//
// One run at a time: while one is read or checked, a second POST /check with an
// acceptable length is answered 503. The run has its own limits (run-check.mjs). A request that does not
// arrive in time is ended by Node's request and header timeouts. Each answer of
// the service closes the connection, and of the requests of one connection only
// the first that reaches the service is taken.
//
// Node drops no header here (no limit on their number; the one on their bytes
// stays), and a client that sent "Expect: 100-continue" is asked for its body
// only once the request has passed every check made before the body.
//
// What a connection can keep is bounded, and so is their number: one above the
// limit is closed with no answer. One on which nothing moves is ended.
//
// The list is the file named by KNOWN_BAD_LIST (known-bad.mjs). The service
// reads it, again when it changes, and fetches nothing.
//
// The check is read from packages/extensions/check, two folders up: an image
// keeps both folders at their places in the repository and installs the lock
// file of this folder at their common root, where both find the libraries.
//
// Logged: the port at the start, the state of a run that could not check, an answer
// of a run that could not be sent, the state of hints that could not be read, why a list cannot
// be read (the place and rule, or the class of the error), how many files and packages the list
// could not be compared with, and for a failed request the class of the error and its code. No message of an error: it can quote a file of
// a package, and that file can hold a key.

import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { rulesVersion } from "../../packages/extensions/check/src/version.mjs";
import { checkWithHints } from "./hints.mjs";
import { knownList } from "./known-bad.mjs";
import { ListFormError } from "./list-form.mjs";

export const BODY_LIMIT_BYTES = 16 * 1024 * 1024;
export const REQUEST_TIME_LIMIT_MS = 30_000;
// How often Node looks for requests over their time.
export const TIMEOUT_CHECK_MS = 1_000;
// The one caller needs a few at once: a run, the version, and requests told "busy".
export const CONNECTION_LIMIT = 8;
// Longer than a run, during which nothing moves on its connection.
export const IDLE_TIME_LIMIT_MS = 60_000;
// The caller reads less than 1 MiB and lists 500 findings.
export const ANSWER_FINDINGS_LIMIT = 500;
export const ANSWER_FINDINGS_BYTES = 900_000;
export const ANSWER_HINTS_LIMIT = 100;
// Beside the findings, the answer stays below what the caller reads.
export const ANSWER_HINTS_BYTES = 100_000;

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

/**
 * All findings, or, over a limit, the errors first, each that still fits, and how many are left
 * out. `unbuilt` counts the errors that a step left out already.
 */
function bounded(findings, limit, unbuilt = 0) {
  const all = findings.map(sendable);
  const size = (finding) => Buffer.byteLength(JSON.stringify(finding)) + 1;
  if (!unbuilt && all.length <= ANSWER_FINDINGS_LIMIT && all.reduce((sum, finding) => sum + size(finding), 0) <= limit) return all;
  const ordered = all.sort((a, b) => (b.severity === "error") - (a.severity === "error"));
  const kept = [];
  let bytes = 0;
  for (const finding of ordered) {
    if (kept.length === ANSWER_FINDINGS_LIMIT - 1) break;
    // One that does not fit is left out; a smaller one behind it can still fit.
    if (bytes + size(finding) > limit) continue;
    bytes += size(finding);
    kept.push(finding);
  }
  const errors = (list) => list.filter((finding) => finding.severity === "error").length;
  return [...kept, {
    rule: "check.findings-left-out",
    severity: unbuilt || errors(ordered) > errors(kept) ? "error" : "warning",
    file: "",
    message: `Findings left out of this answer: ${ordered.length - kept.length + unbuilt}.`,
    fix: kept.length
      ? "Correct the listed findings and submit the package again."
      : "Run the extension check on the package to read them, correct them and submit it again.",
  }];
}

/** The hints of a run in their order, up to the two limits, and how many are left out; nothing where there are none to read. */
function boundedHints(hints) {
  if (hints === undefined) return {};
  // The two brackets of the list, and one comma fewer than there are hints.
  let bytes = 1;
  const kept = [];
  for (const hint of hints) {
    // Left out by the thread that read the hints, and counted with the others.
    if (hint === 0) continue;
    bytes += Buffer.byteLength(JSON.stringify(hint)) + 1;
    if (kept.length === ANSWER_HINTS_LIMIT || bytes > ANSWER_HINTS_BYTES) break;
    kept.push(hint);
  }
  return kept.length === hints.length ? { hints } : { hints: kept, hintsLeftOut: hints.length - kept.length };
}

/** The server, not yet listening. A test gives `run`, `log`, `listPath` or the times. */
export function createCheckServer({ run = checkWithHints, log = console.error, listPath = process.env.KNOWN_BAD_LIST, requestTimeMs = REQUEST_TIME_LIMIT_MS, checkEveryMs = TIMEOUT_CHECK_MS, idleTimeMs = IDLE_TIME_LIMIT_MS } = {}) {
  const version = versionOfCheck();
  let busy = false;
  const times = { requestTimeout: requestTimeMs, headersTimeout: requestTimeMs, connectionsCheckingInterval: checkEveryMs };
  const taken = new WeakSet();
  // `asks`: the client sends its body only when told to.
  const answer = async (request, response, asks) => {
    const send = (status, body) => {
      const text = JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "close" });
      response.end(text);
    };
    // The first answer closes the connection, so this one is never sent. It is made all
    // the same: Node keeps each request until then, and stops reading the connection
    // only when answers wait.
    if (taken.has(request.socket)) return send(503, { error: "busy" });
    taken.add(request.socket);
    if (request.url === "/version" && request.method === "GET") return send(200, version);
    if (request.url !== "/check" || request.method !== "POST") return send(404, { error: "not-found" });
    // Node has refused a length that is no number, and ends the body at this one.
    const length = request.headers["content-length"];
    if (length === undefined) return send(411, { error: "length-required" });
    // One value: the limit bounds the very number that is allocated below.
    const size = Number(length);
    if (size > BODY_LIMIT_BYTES) return send(413, { error: "too-large" });
    if (busy) return send(503, { error: "busy" });
    busy = true;
    try {
      const body = Buffer.alloc(size);
      if (asks) response.writeContinue();
      let at = 0;
      // Throws where the request ends early: the client left, or its time was up.
      for await (const part of request) at += part.copy(body, at);
      let list;
      if (listPath) {
        try {
          list = knownList(listPath);
        } catch (error) {
          // Never a package without findings where the list could not be looked at.
          // Of a list that is not in its form, the place and the rule are logged, never its text.
          log(`The list cannot be read: ${error instanceof ListFormError ? error.message : errorClass(error)}`);
          return send(200, { state: "could-not-run", version, lists: { state: "unreadable" } });
        }
      }
      const result = await run({ bytes: body }, { list });
      if (result.state !== "checked") log(`The run answered ${result.state}.`);
      const lists = result.lists ?? { state: "not-run" };
      if (lists.notCompared > 0) log(`The list could not be compared with ${lists.notCompared} files or packages.`);
      // So where the client ended its side: Node then ends the connection by itself.
      if (!request.socket.writable) log("The answer could not be sent: the connection had closed.");
      const checked = () => {
        const { notRead, notReadLeftOut } = result;
        // The places that are not read take their part of the bytes of the findings.
        const limit = ANSWER_FINDINGS_BYTES - (notRead ? Buffer.byteLength(JSON.stringify(notRead)) : 0);
        return { findings: bounded(result.findings, limit, result.findingsLeftOut), ...boundedHints(result.hints), notRead, notReadLeftOut };
      };
      send(200, { state: result.state, version, lists, ...(result.state === "checked" ? checked() : {}) });
    } catch (error) {
      // A request that was torn down before it arrived whole has no one left to answer.
      if (request.destroyed && !request.complete) return;
      log(`The request failed: ${errorClass(error)}`);
      send(500, { error: "failed" });
    } finally {
      busy = false;
    }
  };
  const server = createServer(times, (request, response) => answer(request, response, false));
  // With no listener here, Node asks for the body before the service has seen the request.
  server.on("checkContinue", (request, response) => answer(request, response, true));
  // Else Node refuses a request of more than 1,000 headers, or drops the ones behind.
  server.maxHeadersCount = 0;
  server.maxConnections = CONNECTION_LIMIT;
  // Else a client that reads nothing keeps its connection, and its place, for ever.
  server.timeout = idleTimeMs;
  return server;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createCheckServer();
  server.listen(Number(process.env.PORT ?? 8080), process.env.HOST, () => console.log(`The extension check listens on port ${server.address().port}.`));
  // As the first process of a container, Node ends on a signal only when told to.
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
}
