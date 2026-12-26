import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const arms = resolve(import.meta.dirname, "..");
const helper = resolve(arms, "../lib/pull-images.sh");
const fault = "docker: unknown: failed to copy: httpReadSeeker: failed open: unexpected status from GET request to https://registry-1.docker.io/v2/library/mariadb/blobs/sha256:f51416fee940: 502";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pull-images-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash
echo "$*" >> "$RUNNER_TEMP/calls"
if [[ $1 == image && $2 == inspect ]]; then
  [[ $3 == cached ]]
  exit $?
fi
[[ $1 == pull ]] || exit 2
if [[ $MODE == kill ]]; then kill -KILL "$$"; fi
if [[ $MODE == early ]]; then echo "$FAULT" >&2; exit 124; fi
if [[ $MODE != fail ]]; then
  if [[ -f $RUNNER_TEMP/attempted ]]; then exit 0; fi
  touch "$RUNNER_TEMP/attempted"
  if [[ $MODE == hang ]]; then exec sleep 4; fi
fi
echo "$FAULT" >&2
exit 1
`, { mode: 0o755 });

  return function run(overrides = {}, ...refs) {
    const result = spawnSync("bash", [helper, ...refs], {
      encoding: "utf8",
      timeout: 3500,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        PULL_IMAGES_PAUSES: "0 0 0",
        PULL_IMAGES_TIMEOUT: "2",
        PULL_IMAGES_BUDGET: "10",
        FAULT: fault,
        MODE: "fail",
        ...overrides,
      },
    });
    assert.ifError(result.error);
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls: readFileSync(log, "utf8").trim().split("\n"),
    };
  };
}

test("a real registry 502 recovers on the second pull", (t) => {
  const r = fixture(t)({ MODE: "recover" }, "mariadb");
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.calls, ["image inspect mariadb", "pull mariadb", "pull mariadb"]);
  assert.ok(r.output.includes(fault));
});

test("retries transient Docker errors", (t) => {
  for (const error of [
    'Error response from daemon: error from registry: failed to resolve reference "docker.io/library/redis:8": failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 429 Too Many Requests',
    fault,
    'Get "https://registry-1.docker.io/v2/": remote error: tls: handshake failure',
    'Get "https://registry-1.docker.io/v2/": remote error: tls: internal error',
    "failed to copy: local error: tls: bad record MAC",
    'Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timeout',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": context deadline exceeded',
    "dial tcp 192.0.2.1:443: i/o timeout",
    "read tcp 192.0.2.2:5000->192.0.2.1:443: read: connection reset by peer",
    "write tcp 192.0.2.2:5000->192.0.2.1:443: write: broken pipe",
    'failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://registry-1.docker.io/v2/x": EOF',
    "failed to register layer: unexpected EOF",
    "failed to copy: stream error: stream ID 5; INTERNAL_ERROR; received from peer",
    "http2: server sent GOAWAY and closed the connection",
    "toomanyrequests: You have reached your unauthenticated pull rate limit.",
    "received unexpected HTTP status: 503 Service Unavailable",
    "unexpected status code https://registry-1.docker.io/v2/library/redis/manifests/8: 500 Internal Server Error",
  ]) {
    const r = fixture(t)({ MODE: "recover", FAULT: error }, "db");
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.calls, ["image inspect db", "pull db", "pull db"]);
  }
});

test("persistent registry failure reports the reason after four tries", (t) => {
  const r = fixture(t)({}, "db");
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ["image inspect db", ...Array(4).fill("pull db")]);
  assert.ok(r.output.includes(fault));
});

test("permanent Docker errors take precedence over transient errors", (t) => {
  for (const error of [
    "Error response from daemon: manifest for redis:nope not found: manifest unknown: manifest unknown",
    "Error response from daemon: pull access denied for x, repository does not exist or may require 'docker login': denied: requested access to the resource is denied",
    "failed to register layer: write /var/lib/docker/x: no space left on device",
    "unauthorized: authentication required",
    "no matching manifest for linux/arm64/v8 in the manifest list entries",
    "tls: failed to verify certificate: x509: certificate signed by unknown authority",
    "invalid reference format",
  ]) {
    for (const FAULT of [error, fault + "\n" + error]) {
      const r = fixture(t)({ FAULT }, "db");
      assert.equal(r.status, 1, r.output);
      assert.deepEqual(r.calls, ["image inspect db", "pull db"], r.output);
      assert.ok(r.output.includes(error));
    }
  }
});

test("image names, tags and digests do not signal transient errors", (t) => {
  const r = fixture(t)({ FAULT: "bad digest for timeout/http:502 sha256:aa502429bb" }, "db");
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ["image inspect db", "pull db"]);
});

test("a cached image is skipped and the next image still gets checked", (t) => {
  const r = fixture(t)({ MODE: "recover" }, "cached", "db");
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.calls, ["image inspect cached", "image inspect db", "pull db", "pull db"]);
});

test("an immediate SIGKILL or early exit 124 fails after one pull", (t) => {
  for (const [MODE, code] of [["kill", 137], ["early", 124]]) {
    const r = fixture(t)({ MODE }, "db");
    assert.equal(r.status, 1, r.output);
    assert.ok(r.output.includes(`unrecognised error (exit ${code})`), r.output);
    assert.deepEqual(r.calls, ["image inspect db", "pull db"]);
  }
});

test("timeout cuts off a hung pull and retries", (t) => {
  if (spawnSync("timeout", ["--version"]).error?.code === "ENOENT") {
    return t.skip("timeout unavailable");
  }
  const r = fixture(t)({ MODE: "hang", PULL_IMAGES_TIMEOUT: "1" }, "db");
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /timeout after 1s/);
  assert.deepEqual(r.calls, ["image inspect db", "pull db", "pull db"]);
});

test("an exhausted job budget also stops the next invocation", (t) => {
  const run = fixture(t);
  const env = { PULL_IMAGES_BUDGET: "1", PULL_IMAGES_PAUSES: "1 1 1" };
  const first = run(env, "db");
  assert.equal(first.status, 1);
  assert.match(first.output, /budget exhausted/i);
  assert.deepEqual(first.calls, ["image inspect db", "pull db"]);
  const second = run(env, "other");
  assert.equal(second.status, 1);
  assert.match(second.output, /budget exhausted/i);
  assert.deepEqual(second.calls.filter((line) => line.startsWith("pull ")), ["pull db"]);
});

const library = readFileSync(join(arms, "lib.sh"), "utf8");

function beforeImageUse(source) {
  const bodies = new Map();
  // These scripts use one-line functions or a closing brace in column one.
  const definition = /^([\w-]+)\(\)\s*\{(.*\}[ \t]*$|[\s\S]*?^\})/gm;
  const top = source.replace(/^[ \t]*#.*$/gm, "")
    .replace(definition, (_, name, body) => {
      bodies.set(name, body);
      return "";
    });

  const commands = ["docker\\s+(?:run|build)"];
  for (;;) {
    const use = new RegExp("(^|\\$\\(|[;&|])\\s*(?:" + commands.join("|") + ")\\b", "m");
    const callers = [...bodies].filter(([, body]) => use.test(body));
    if (!callers.length) {
      const first = top.search(use);
      return first === -1 ? null : top.slice(0, first);
    }
    for (const [name] of callers) {
      commands.push(name);
      bodies.delete(name);
    }
  }
}

test("a nested call into lib.sh uses images at the top-level call site", () => {
  const source = [
    library,
    'check_volume() { digest="$(wa_volume_digest "$1")"; }',
    'prepare() { check_volume "$1"; }',
    'echo ready',
    'prepare "$VOL1"',
    'bash ../lib/pull-images.sh alpine',
  ].join("\n");
  assert.ok(beforeImageUse(source)?.trimEnd().endsWith("echo ready"));
});

test("every arm and boot script pulls images before running or building them", () => {
  const scripts = readdirSync(arms).filter((file) => file.endsWith(".sh") && file !== "lib.sh");
  for (const file of [...scripts, "../prod-boot-e2e.sh"]) {
    const source = readFileSync(join(arms, file), "utf8");
    const before = beforeImageUse(scripts.includes(file) ? library + "\n" + source : source);
    if (before !== null) {
      assert.match(before, /^\s*bash\s+[^\n]*\/pull-images\.sh["']?\s/m, file);
    }
  }
});
