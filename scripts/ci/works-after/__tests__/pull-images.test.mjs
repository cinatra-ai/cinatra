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

for (const error of [
  "HTTP 503", "502 Bad Gateway", "HTTP/1.1 429", "toomanyrequests",
  "i/o timeout", "connection reset by peer", "unexpected EOF", "TLS handshake failure",
]) {
  test(`retries ${error}`, (t) => {
    const r = fixture(t)({ MODE: "recover", FAULT: error }, "db");
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.calls, ["image inspect db", "pull db", "pull db"]);
  });
}

test("persistent registry failure reports the reason after four tries", (t) => {
  const r = fixture(t)({}, "db");
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ["image inspect db", ...Array(4).fill("pull db")]);
  assert.ok(r.output.includes(fault));
});

for (const error of [
  "not found", "denied", "manifest unknown", "unauthorized",
  "denied: HTTP 503", fault + "\nmanifest unknown",
  "invalid reference format", "bad digest sha256:aa502429bb",
]) {
  test(`fails immediately on ${error}`, (t) => {
    const r = fixture(t)({ FAULT: error }, "db");
    assert.equal(r.status, 1);
    assert.deepEqual(r.calls, ["image inspect db", "pull db"]);
    assert.ok(r.output.includes(error));
  });
}

test("a cached image is skipped and the next image still gets checked", (t) => {
  const r = fixture(t)({ MODE: "recover" }, "cached", "db");
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.calls, ["image inspect cached", "image inspect db", "pull db", "pull db"]);
});

test("timeout cuts off a hung pull and retries", (t) => {
  if (spawnSync("timeout", ["--version"]).error?.code === "ENOENT") {
    return t.skip("timeout unavailable");
  }
  const r = fixture(t)({ MODE: "hang", PULL_IMAGES_TIMEOUT: "0.5" }, "db");
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /timeout/i);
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

test("every arm and boot script running or building images calls pull-images", () => {
  const scripts = readdirSync(arms).filter((file) => file.endsWith(".sh") && file !== "lib.sh");
  for (const file of [...scripts, "../prod-boot-e2e.sh"]) {
    const source = readFileSync(join(arms, file), "utf8").replace(/^\s*#.*$/gm, "");
    if (/\bdocker\s+(run|build)\b/.test(source)) {
      assert.match(source, /^\s*bash\s+[^\n]*\/pull-images\.sh["']?\s/m, file);
    }
  }
});
