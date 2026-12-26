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

test("retries other Docker errors and reports the exit status", (t) => {
  for (const error of [
    'Error response from daemon: error from registry: failed to resolve reference "docker.io/library/redis:8": failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 429 Too Many Requests',
    fault,
    "error from registry: You have reached your unauthenticated pull rate limit.",
    "Error response from daemon: error from registry: You have reached your pull rate limit.",
    "unknown failure",
    "denied:latest: connection reset by peer",
    'failed to resolve reference "docker.io/denied/redis:unauthorized": unexpected EOF',
    "Get https://registry.example/v2/unauthorized/manifests/denied: EOF",
    "bad digest for denied/http:502 sha256:aa502429bb",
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
    assert.match(r.output, /try 1 failed \(exit 1\)/);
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
    'Error response from daemon: Head "https://ghcr.io/v2/x/y/manifests/latest": unauthorized',
    'Error response from daemon: Head "https://ghcr.io/v2/x/y/manifests/latest": denied',
    'Error response from daemon: error from registry: failed to resolve reference "docker.io/library/redis:nope": docker.io/library/redis:nope: not found',
    "unexpected status from HEAD request to https://ghcr.io/v2/x/y/manifests/latest: 401 Unauthorized",
    "unexpected status from HEAD request to https://ghcr.io/v2/x/y/manifests/latest: 403 Forbidden",
    "unauthorized: authentication required",
    "authentication required",
    "manifest unknown",
    "x509: certificate signed by unknown authority",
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

test("a cached image is skipped and the next image still gets checked", (t) => {
  const r = fixture(t)({ MODE: "recover" }, "cached", "db");
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.calls, ["image inspect cached", "image inspect db", "pull db", "pull db"]);
});

test("an immediate SIGKILL or early exit 124 is retried and reported by status", (t) => {
  for (const [MODE, code] of [["kill", 137], ["early", 124]]) {
    const r = fixture(t)({ MODE }, "db");
    assert.equal(r.status, 1, r.output);
    assert.ok(r.output.includes(`(exit ${code})`), r.output);
    assert.doesNotMatch(r.output, /timeout after/);
    assert.deepEqual(r.calls, ["image inspect db", ...Array(4).fill("pull db")]);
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

function commands(file, source, functions) {
  const top = [];
  let body = top;
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const where = `${file}:${i + 1}`;
    let line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    while (line.endsWith("\\")) line = line.slice(0, -1) + lines[++i].trim();
    const def = line.match(/^([\w-]+)\(\)\s*\{(.*)/);
    if (def) {
      body = [];
      functions.set(def[1], body);
      line = def[2].trim();
      if (line.endsWith("}")) {
        body.push({ line: line.slice(0, -1), where });
        body = top;
        continue;
      }
    }
    if (lines[i] === "}") body = top;
    else if (line) body.push({ line, where });
  }
  return top;
}

function words(line) {
  return (line.match(/(?:[^"'\s]+|"[^"]*"|'[^']*')+/g) ?? [])
    .map(word => word.replace(/["']/g, ""));
}

function expand(word, env) {
  return word.replace(/\$\$|\$\{(\w+)\}|\$(\w+)/g, (token, braced, plain) =>
    token === "$$" ? "<pid>" : env.get(braced ?? plain) ?? token);
}

function resolved(word, env, where) {
  const value = expand(word ?? "", env);
  assert.ok(value && !value.includes("$"), `${where}: unresolved image expression ${word} (${value})`);
  return value;
}

function bases(context, args, where) {
  const path = resolve(arms, "../../..", context, "Dockerfile");
  const stages = new Set(["scratch"]);
  const images = [];
  for (const [i, line] of readFileSync(path, "utf8").split("\n").entries()) {
    const arg = line.match(/^\s*ARG\s+(\w+)=(\S+)/i);
    if (arg && !args.has(arg[1])) args.set(arg[1], arg[2]);
    const from = line.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    if (!from) continue;
    const image = resolved(from[1], args, `${path}:${i + 1}`);
    if (!stages.has(image)) images.push(image);
    if (from[2]) stages.add(from[2]);
  }
  assert.ok(images.length, `${where}: no base in ${path}`);
  return images;
}

function checkImages(file, source, overrides = []) {
  const functions = new Map();
  const top = file.startsWith("../") ? [] : commands("lib.sh", library, functions);
  top.push(...commands(file, source, functions));
  const ready = new Set();

  function walk(lines, env) {
    for (let i = 0; i < lines.length; i++) {
      const { line, where } = lines[i];
      const image = word => resolved(word, env, where);
      const requireImage = ref => assert.ok(ready.has(ref), `${file} (${where}): missing earlier pull for ${ref}`);

      const guard = line.match(/^if \[ -z "\$(\w+)" \]; then$/);
      if (guard && overrides.includes(guard[1])) {
        while (lines[i]?.line !== "fi") {
          assert.ok(++i < lines.length, where);
        }
        continue;
      }
      const loop = line.match(/^for (\w+) in (.+); do$/);
      if (loop && !loop[2].includes("$(")) {
        const end = lines.findIndex((row, j) => j > i && row.line === "done");
        assert.ok(end > i, where);
        for (const value of words(loop[2])) {
          env.set(loop[1], expand(value, env));
          walk(lines.slice(i + 1, end), env);
        }
        i = end;
        continue;
      }

      const fields = words(line.split(";")[0]);
      if (fields[0] === "local") fields.shift();
      while (/^\w+=/.test(fields[0])) {
        const [, name, value] = fields.shift().match(/^(\w+)=(.*)$/);
        const fallback = value.match(/^\$\{(\w+):-\$\(base_image ([\w-]+)\)\}$/);
        if (fallback) {
          const [, variable, dir] = fallback;
          assert.ok(functions.has("base_image") && env.has(variable), `${where}: unresolved ${value}`);
          const base = bases("docker/" + dir, new Map(), where)[0];
          env.set(name, overrides.includes(variable) ? image("$" + variable) : base);
        } else if (value.startsWith("${" + name + ":-")) {
          // Independently overridable tags can have the same default.
          env.set(name, `<${name}>`);
        } else {
          env.set(name, expand(value, env));
        }
      }

      const command = /(?:^|\$\(|[;&|])\s*(?:\w+="[^"]*"\s+)*([\w-]+)(?=\s|[);|&]|$)/g;
      for (const match of line.matchAll(command)) {
        const name = match[1];
        if (!functions.has(name) && name !== "bash" && name !== "docker") continue;
        const rest = line.slice(match.index + match[0].length).split(/[);|&]/)[0];
        const args = words(rest);
        if (functions.has(name)) {
          const local = new Map(env);
          for (const key of local.keys()) if (/^\d+$/.test(key)) local.delete(key);
          args.forEach((arg, j) => local.set(String(j + 1), expand(arg, env)));
          walk(functions.get(name), local);
        } else if (name === "bash" && args[0]?.endsWith("/pull-images.sh")) {
          for (const arg of args.slice(1)) ready.add(image(arg));
        } else if (name === "docker" && args[0] === "run") {
          args.shift();
          while (args.length) {
            if (["-d", "--rm", "$@", "${key_env[@]}", "${GENERATED_ENV_ARGS[@]}"].includes(args[0])) args.shift();
            else if (["-v", "-p", "-e", "--name", "--network"].includes(args[0])) args.splice(0, 2);
            else break;
          }
          requireImage(image(args[0]));
        } else if (name === "docker" && args[0] === "build") {
          const buildArgs = new Map();
          let tag;
          let context;
          for (let j = 1; j < args.length; j++) {
            if (args[j] === "--build-arg") {
              const [key, value] = args[++j].split("=");
              buildArgs.set(key, expand(value, env));
            } else if (args[j] === "-t") tag = image(args[++j]);
            else {
              context = image(args[j].replace(/^\$\{REPO_ROOT\}\//, ""));
              break;
            }
          }
          assert.ok(context, `${where}: missing build context`);
          for (const base of bases(context, buildArgs, where)) requireImage(base);
          if (tag) ready.add(tag);
        }
      }
    }
  }
  walk(top, new Map());
}

test("a nested library use needs its own earlier pull", () => {
  const source = [
    'check_volume() { digest="$(wa_volume_digest "$1")"; }',
    'prepare() { check_volume "$1"; }',
    'bash ../lib/pull-images.sh redis',
    'prepare "$VOL1"',
    'bash ../lib/pull-images.sh alpine',
  ].join("\n");
  assert.throws(() => checkImages("nested.sh", source), /lib\.sh:\d+.*alpine/);
});

test("loop and function arguments must resolve at every use", () => {
  const source = [
    'boot() { local tag="$1"; docker run "redis:${tag}"; }',
    'bash ../lib/pull-images.sh redis:7',
    'for tag in 7 8; do',
    '  boot "$tag"',
    'done',
  ].join("\n");
  assert.throws(() => checkImages("loop.sh", source), /loop\.sh:1.*redis:8/);
  assert.throws(() => checkImages("unknown.sh", 'docker run "$UNKNOWN"'), /unknown\.sh:1.*UNKNOWN/);
});

test("every arm and boot script pulls each image before running or building with it", () => {
  const scripts = readdirSync(arms).filter(file => file.endsWith(".sh") && file !== "lib.sh");
  for (const file of [...scripts, "../prod-boot-e2e.sh"]) {
    const source = readFileSync(join(arms, file), "utf8");
    checkImages(file, source);
    if (file === "graphiti.sh") {
      checkImages(file, source, ["GRAPHITI_IMAGE"]);
      checkImages(file, source, ["KG_EMBEDDER_IMAGE"]);
      checkImages(file, source, ["GRAPHITI_IMAGE", "KG_EMBEDDER_IMAGE"]);
    }
  }
});
