// THE DESIGN SERVER'S PORT BELONGS TO ONE RUNNER, NEVER TO THE WHOLE BOX
// (cinatra#3416).
//
// design-visual-verify boots a standalone PRODUCTION server and then drives it
// for half an hour: the browser navigates it, and the conformance suite
// provisions its run-namespaced fixture rows through that server's own seed
// route under a per-run minted capability. Both halves address the server by
// PORT and by nothing else.
//
// While the port was a single literal shared by every run of the workflow, a
// self-hosted BOX carrying several runners handed that one port around between
// concurrent jobs: each job's "free the design port" step killed whatever held
// it — by design a stale server of an earlier job on the same runner, in
// practice the LIVE server of a job running beside it — and then bound its own.
// The robbed job kept testing, now against a stranger's server: a different
// ephemeral Postgres (so its seeded rows read as ZERO) and a different minted
// capability (so its next seed POST is refused by the fence, which answers a
// bare 404 to every refusal). Measured on 2026-09-13 on one such box: the job
// of one pull request launched its server as pid 1061078 at 19:50:57, and at
// 20:01:12
// the job of another pull request on a sibling runner printed exactly
// "3101/tcp: 1061078" as it freed the port — the robbed suite then failed
// toHaveCount(2) with 0 cards and its retry's seed POST answered 404.
//
// A port derived from the RUNNER is not taken that way: a runner runs one job
// at a time, so a job running BESIDE this one addresses a different port. The
// derivation alone still does not make the listener this job's — a box can
// also carry development processes, and two runner names can reduce to one
// number — so the port-freeing step identifies the holder (a listening socket,
// a `node ... server.js` command line, this runner's own work root) and fails
// loudly instead of killing anything it cannot claim. Both halves are pinned
// below.
//
// Dependency-free by construction (this repo carries no YAML parser): the
// scanner below reads the file as indented text, like its sibling
// design-select-workflow.test.mjs and the workflow-shape guards under
// scripts/audit/__tests__.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { REPO_ROOT } from "../design-select.mjs";

const WORKFLOW = ".github/workflows/design-visual-verify.yml";
const LINES = readFileSync(join(REPO_ROOT, WORKFLOW), "utf8").split("\n");

const JOBS_LINE = LINES.findIndex((line) => line === "jobs:");
const JOB_HEADER = /^ {2}([A-Za-z0-9_-]+):\s*$/;

/** A whole-line YAML comment. The scanner is blind to these on purpose: prose
 *  about a port is not a port, and a commented-out step binds nothing. */
const isComment = (line) => /^\s*#/.test(line);

/** One job's own block, from its header to the next job header, comments out. */
function jobBlock(id) {
  const start = LINES.findIndex(
    (line, index) => index > JOBS_LINE && JOB_HEADER.exec(line)?.[1] === id,
  );
  if (start === -1) return null;
  let end = start + 1;
  while (end < LINES.length && !JOB_HEADER.test(LINES[end])) end += 1;
  return LINES.slice(start, end)
    .filter((line) => !isComment(line))
    .join("\n");
}

const PIXEL_DIFF = jobBlock("pixel-diff");

describe("the design server's port belongs to one runner, never to the whole box", () => {
  it("has a pixel-diff job to read", () => {
    expect(PIXEL_DIFF).toBeTypeOf("string");
  });

  it("pins no single literal port that every runner of every run would share", () => {
    expect(PIXEL_DIFF).not.toMatch(/^\s*E2E_DESIGN_PORT:\s*"?\d+"?\s*$/m);
  });

  it("derives the port from the runner that is about to bind it", () => {
    expect(PIXEL_DIFF).toContain("RUNNER_NAME");
    expect(PIXEL_DIFF).toMatch(/echo "E2E_DESIGN_PORT=/);
  });

  it("lets every base URL handed to the build follow that derived port", () => {
    // A base URL baked at a literal port survives into the CLIENT bundle, so a
    // robbed job's browser would keep addressing the stranger that now holds it.
    expect(PIXEL_DIFF).not.toContain("http://localhost:3101");
    for (const name of [
      "BETTER_AUTH_URL",
      "NEXT_PUBLIC_BETTER_AUTH_URL",
      "NEXT_PUBLIC_APP_URL",
      "NEXT_PUBLIC_SITE_URL",
    ]) {
      expect(PIXEL_DIFF).toMatch(
        new RegExp(`echo "${name}=http://localhost:\\$\\{port\\}"`),
      );
    }
  });

  it("derives it before the build that bakes those URLs in", () => {
    const derivation = PIXEL_DIFF.indexOf("E2E_DESIGN_PORT=");
    const build = PIXEL_DIFF.indexOf("run: bash scripts/ci/design-build-host-lock.sh");
    expect(derivation).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(-1);
    expect(derivation).toBeLessThan(build);
  });

  it("still binds the server and the readiness probe to that one port", () => {
    expect(PIXEL_DIFF).toContain('PORT="$E2E_DESIGN_PORT"');
    expect(PIXEL_DIFF).toContain('"http://localhost:${E2E_DESIGN_PORT}/design-fixtures/conformance"');
  });
});

// THE DERIVATION IS RUN, NOT ONLY READ.
//
// Every assertion above is textual, and text can be satisfied without isolating
// anything: a step that kept the RUNNER_NAME mention and the $GITHUB_ENV export
// but wrote a constant `port=3101` would pass all of them and would reproduce
// the very defect. So the shipped step's own script is extracted from the
// workflow and EXECUTED for the runner names this organisation actually
// registers, and the ports it hands out are read back out of $GITHUB_ENV.

/** The `run:` script of the step whose name matches, dedented to column 0. */
function stepScript(block, nameMatcher) {
  const lines = block.split("\n");
  const head = lines.findIndex((line) => nameMatcher.test(line));
  if (head === -1) return null;
  const runAt = lines.findIndex(
    (line, index) => index > head && /^ {8}run: \|\s*$/.test(line),
  );
  if (runAt === -1) return null;
  const body = [];
  for (let index = runAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    if (!/^ {10}/.test(line)) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

/** Runs the shipped derivation as that runner and returns what it exported. */
function deriveAs(script, runnerName) {
  const dir = mkdtempSync(join(tmpdir(), "design-port-"));
  const envFile = join(dir, "github-env");
  writeFileSync(envFile, "");
  execFileSync("bash", ["-c", script], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      RUNNER_NAME: runnerName,
      GITHUB_ENV: envFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exported = new Map();
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) exported.set(line.slice(0, at), line.slice(at + 1));
  }
  return exported;
}

// The runners this organisation registers, read from the live org runner list
// on 2026-12-27: box3, box5 and box7, six runners on each — a box's own six are
// exactly the population that must not share a port.
const REGISTERED = [3, 5, 7].flatMap((box) =>
  Array.from({ length: 6 }, (_, i) => `box${box}-runner-${i + 1}`),
);

describe("the derivation, executed", () => {
  const script = () => {
    const found = stepScript(PIXEL_DIFF ?? "", /- name: .*[Dd]eriv.*port/);
    expect(found, "the derivation step's run: script").toBeTypeOf("string");
    return found;
  };

  it("gives every registered runner a port of its own", () => {
    const run = script();
    const ports = REGISTERED.map((name) =>
      Number(deriveAs(run, name).get("E2E_DESIGN_PORT")),
    );
    for (const port of ports) {
      expect(Number.isInteger(port)).toBe(true);
      expect(port).toBeGreaterThanOrEqual(3101);
      expect(port).toBeLessThanOrEqual(3999);
    }
    expect(new Set(ports).size).toBe(REGISTERED.length);
  });

  it("points all four base URLs at the port it just derived", () => {
    const run = script();
    const exported = deriveAs(run, REGISTERED[0]);
    const port = exported.get("E2E_DESIGN_PORT");
    expect(port).toMatch(/^\d+$/);
    for (const name of [
      "BETTER_AUTH_URL",
      "NEXT_PUBLIC_BETTER_AUTH_URL",
      "NEXT_PUBLIC_APP_URL",
      "NEXT_PUBLIC_SITE_URL",
    ]) {
      expect(exported.get(name)).toBe(`http://localhost:${port}`);
    }
  });

  it("survives a nameless runner and a name whose digits are zero-padded", () => {
    const run = script();
    for (const name of ["", "runner-000008", "no-digits-at-all"]) {
      const port = Number(deriveAs(run, name).get("E2E_DESIGN_PORT"));
      expect(Number.isInteger(port), `runner name ${JSON.stringify(name)}`).toBe(
        true,
      );
      expect(port).toBeGreaterThanOrEqual(3101);
      expect(port).toBeLessThanOrEqual(4000);
      expect(port).not.toBe(3659);
    }
  });
});

describe("the port-freeing step kills only a holder it can claim", () => {
  it("looks at listening sockets and identifies the process before killing", () => {
    const free = stepScript(PIXEL_DIFF ?? "", /- name: .*[Ff]ree.*port/);
    expect(free).toBeTypeOf("string");
    // A listening socket, not any connected client of that port.
    expect(free).toContain("-sTCP:LISTEN");
    // The holder is identified: the design server's own command line, and the
    // runner's own work root when the runner exposes it.
    expect(free).toContain("server.js");
    expect(free).toContain("RUNNER_WORKSPACE");
  });

  it("refuses — loudly — to free a port held by anything else", () => {
    const free = stepScript(PIXEL_DIFF ?? "", /- name: .*[Ff]ree.*port/);
    expect(free).toBeTypeOf("string");
    expect(free).toMatch(/::error::/);
    expect(free).toMatch(/exit 1/);
    // The refusal must come BEFORE the first kill, or it is decoration. The
    // kill is matched as its actual invocation, not as the word in prose.
    const firstKill = free.search(/\bkill (?:-9 )?"\$\{pid\}"/);
    expect(firstKill).toBeGreaterThan(-1);
    expect(free.indexOf("exit 1")).toBeLessThan(firstKill);
  });
});

// THE EXTENSIONS UPLOAD JOB (cinatra#5327) takes this workflow's port
// derivation and nothing that inspects or stops another process. Its server
// listens on the loopback interface only; a port that is already in use fails
// the job with the port number and nothing else; and the job stops only the
// server it started, by its recorded pid while that pid keeps its recorded
// start time.
const UPLOAD_WORKFLOW = ".github/workflows/e2e-app-suites.yml";
const UPLOAD_LINES = readFileSync(join(REPO_ROOT, UPLOAD_WORKFLOW), "utf8").split("\n");

function uploadJobBlock(id) {
  const jobsLine = UPLOAD_LINES.findIndex((line) => line === "jobs:");
  const start = UPLOAD_LINES.findIndex(
    (line, index) => index > jobsLine && JOB_HEADER.exec(line)?.[1] === id,
  );
  if (start === -1) return null;
  let end = start + 1;
  while (end < UPLOAD_LINES.length && !JOB_HEADER.test(UPLOAD_LINES[end])) end += 1;
  return UPLOAD_LINES.slice(start, end)
    .filter((line) => !isComment(line))
    .join("\n");
}

const UPLOAD = uploadJobBlock("extensions-upload-e2e") ?? "";

function uploadStep(nameMatcher) {
  const found = stepScript(UPLOAD, nameMatcher);
  expect(found, `the step matching ${nameMatcher}`).toBeTypeOf("string");
  return found;
}

/**
 * Runs a step script with bash and returns its exit status and EVERYTHING it
 * printed: standard output and standard error together, so a test that
 * compares `output` for equality also sees what went to either stream.
 */
function runStep(script, env) {
  const result = spawnSync("/bin/bash", ["-c", script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// https://fetch.spec.whatwg.org/#port-blocking
const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77,
  79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135,
  137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
  1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080,
]);

it.each([
  ["E2E_DESIGN_PORT", PIXEL_DIFF],
  ["E2E_PORT", UPLOAD],
])("%s preserves distinct ports and avoids browser blocks", (key, block) => {
  const script = stepScript(block, /- name: Derive this runner's .* port/);
  expect(script).toBeTypeOf("string");
  const names = [
    ...REGISTERED,
    "GitHub Actions 1000177661",
    ...Array.from({ length: 899 }, (_, i) => `runner-${String(i).padStart(6, "0")}`),
  ];
  const dir = mkdtempSync(join(tmpdir(), "runner-ports-"));
  const envFile = join(dir, "github-env");
  const result = runStep(
    `set -e
     while IFS= read -r RUNNER_NAME; do
       (
         ${script}
       )
     done <<< "$NAMES"`,
    { NAMES: names.join("\n"), GITHUB_ENV: envFile, RUNNER_TEMP: dir },
  );
  expect(result.status, result.output).toBe(0);
  const ports = readFileSync(envFile, "utf8").split("\n")
    .filter((line) => line.startsWith(`${key}=`))
    .map((line) => Number(line.slice(key.length + 1)));
  expect(ports).toHaveLength(names.length);
  names.forEach((name, i) => {
    const digits = name.replace(/\D/g, "").slice(-6);
    const original = 3101 + (Number(digits) % 899);
    expect(BAD_PORTS.has(ports[i]), name).toBe(false);
    expect(ports[i], name).toBe(original === 3659 ? 4000 : original);
  });
  expect(new Set(ports.slice(0, REGISTERED.length)).size).toBe(REGISTERED.length);
  expect(new Set(ports.slice(-899)).size).toBe(899);
}, 60_000);

describe("the extensions upload job's server is reachable from this runner only", () => {
  it("binds the standalone server to the loopback interface", () => {
    const start = uploadStep(/- name: Start production server/);
    expect(start).toContain('PORT="$E2E_PORT" HOSTNAME=127.0.0.1 node server.js');
  });

  it("names no other interface and no other host for the server anywhere in the job", () => {
    expect(UPLOAD).not.toContain("0.0.0.0");
    expect(UPLOAD).not.toContain("http://localhost");
    for (const name of [
      "E2E_BASE_URL",
      "BETTER_AUTH_URL",
      "NEXT_PUBLIC_BETTER_AUTH_URL",
      "NEXT_PUBLIC_APP_URL",
      "NEXT_PUBLIC_SITE_URL",
    ]) {
      expect(UPLOAD).toContain(`echo "${name}=http://127.0.0.1:\${port}"`);
    }
    expect(UPLOAD).toContain('"http://127.0.0.1:${E2E_PORT}/api/auth/get-session"');
  });
});

describe("the extensions upload job fails on a busy port and reads no other process", () => {
  it("carries no step that inspects or stops a holder of the port", () => {
    for (const word of ["lsof", "fuser", "/proc/", "cmdline", "RUNNER_WORKSPACE"]) {
      expect(UPLOAD, word).not.toContain(word);
    }
  });

  it("fails on a port that answers, naming the port and nothing else", async () => {
    const busy = uploadStep(/- name: Fail if the derived port/);
    const holder = createServer();
    await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const { port } = holder.address();
    let result;
    try {
      result = runStep(busy, { E2E_PORT: String(port) });
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
    expect(result.status, result.output).toBe(1);
    expect(result.output).toBe(
      `::error::port ${port} is already in use on this runner; this job does not start beside it.\n`,
    );
  });

  it("passes on a port nothing answers on", async () => {
    const busy = uploadStep(/- name: Fail if the derived port/);
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const result = runStep(busy, { E2E_PORT: String(port) });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toBe(`port ${port} is free\n`);
  });
});

describe("the extensions upload job stops only the server it started", () => {
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The step compares what `ps` prints, unchanged but for the trailing
  // newline a command substitution drops, so this reads it the same way.
  const startedAt = (pid) =>
    execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).replace(
      /\n+$/,
      "",
    );
  // A process that is NOT this test's child, as the server is not the stop
  // step's child: the shell that starts it exits at once, so it is reaped by
  // the system and never lingers as this process's zombie.
  const detachedSleep = () =>
    Number(
      execFileSync("/bin/bash", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], {
        encoding: "utf8",
      }).trim(),
    );

  it("stops the recorded pid while it keeps its recorded start time", () => {
    const stop = uploadStep(/- name: Stop the production server/);
    const pid = detachedSleep();
    const result = runStep(stop, {
      UPLOAD_SERVER_PID: String(pid),
      UPLOAD_SERVER_START: startedAt(pid),
    });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toBe(`stopped production server PID ${pid}\n`);
    expect(alive(pid)).toBe(false);
  });

  it("leaves a process alone whose start time is not the recorded one", () => {
    const stop = uploadStep(/- name: Stop the production server/);
    const pid = detachedSleep();
    try {
      const result = runStep(stop, {
        UPLOAD_SERVER_PID: String(pid),
        UPLOAD_SERVER_START: "Thu Jan  1 00:00:00 1970",
      });
      expect(result.status, result.output).toBe(0);
      expect(result.output).toBe(
        `the production server (PID ${pid}) has already exited — nothing to stop\n`,
      );
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });

  it("stops nothing when no server was recorded", () => {
    const stop = uploadStep(/- name: Stop the production server/);
    const result = runStep(stop, {});
    expect(result.status, result.output).toBe(0);
    expect(result.output).toBe("no production server recorded — nothing to stop\n");
  });
});
