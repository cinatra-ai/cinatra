// Hosted-runner build swap shape (cinatra#3316): the two hosted, build-carrying
// verify workflows, and the refresh workflow that redraws the goldens of one of
// them with the same build, must provision the SAME 16G swapfile under /mnt that
// the image build already provisions, not a 4G file on the root disk.
//
// Measured cause (pull request 3386s sampler, run 34558946726): during
// "Build app (production)" mem_available_mb sat between 122 and 400 for six
// minutes with mem_used_mb up to 15850 — the 4G root-disk swapfile is not
// enough headroom, and the runner is reclaimed mid-build ("The runner has
// received a shutdown signal"). The hosted runners /mnt temp volume has the
// room the root disk lacks.
//
// Read from the real workflow files. Scoped to EXACTLY these three workflows:
// build-image.yml carries same-named steps with a deliberately different,
// disk-aware shape, and e2e-app-suites.yml is out of this changes scope. The
// part at the end of this file reads the compressed swap in memory (zswap,
// cinatra#6011): the shared action and every hosted job that builds the app.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  fileURLToPath(import.meta.url),
  "..",
  "..",
  "..",
  "..",
);

const WORKFLOWS = [
  "dashboard-live-verify.yml",
  "design-visual-verify.yml",
  "design-baselines-refresh.yml",
];

/** A workflow's text with its job steps at six spaces (the refresh workflow writes them at four). */
function verifyWorkflow(file) {
  const text = fs.readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", file),
    "utf8",
  );
  return /^ {4}- name: /m.test(text) ? text.replace(/^(?= {4})/gm, "  ") : text;
}

const STEP_NAME = "Add CI build swap";

/** Every step whose name starts with STEP_NAME, as raw YAML text. */
function swapSteps(workflowText) {
  const lines = workflowText.split("\n");
  const stepStart = /^ {6}- name: (.+)$/;
  const steps = [];
  let current = null;
  for (const line of lines) {
    const m = stepStart.exec(line);
    if (m) {
      if (current) steps.push(current);
      current = m[1].startsWith(STEP_NAME) ? { name: m[1], body: [line] } : null;
      continue;
    }
    if (current) current.body.push(line);
  }
  if (current) steps.push(current);
  return steps.map((s) => ({ name: s.name, text: s.body.join("\n") }));
}

describe("hosted build swap: 16G under /mnt in every hosted verify workflow", () => {
  for (const file of WORKFLOWS) {
    describe(file, () => {
      const text = verifyWorkflow(file);
      const steps = swapSteps(text);

      it("has exactly one CI build swap step", () => {
        expect(steps.map((s) => s.name)).toEqual([
          "Add CI build swap (default-runner only)",
        ]);
      });

      it("adds the swap before the build", () => {
        const swap = text.indexOf(`      - name: ${STEP_NAME}`);
        expect(swap).toBeGreaterThan(-1);
        expect(text.indexOf("hosted-build-memory-cap.sh run", swap)).toBeGreaterThan(swap);
        expect(text.slice(0, swap)).not.toContain("hosted-build-memory-cap.sh run");
      });

      it("allocates a 16G swapfile under /mnt, never on the root disk", () => {
        for (const step of steps) {
          expect(step.text).toMatch(/SWAPFILE=\/mnt\/[A-Za-z0-9._-]+/);
          expect(step.text).toContain("fallocate -l 16G");
          expect(step.text).not.toContain("/swapfile-ci-build");
          expect(step.text).not.toContain("fallocate -l 4G");
        }
      });

      it("keeps the fallocate-then-dd fallback, sized to the same 16G", () => {
        for (const step of steps) {
          expect(step.text).toMatch(
            /sudo rm -f "\$SWAPFILE"; sudo dd if=\/dev\/zero of="\$SWAPFILE" bs=1M count=16384/,
          );
          expect(step.text).not.toContain("count=4096");
        }
      });

      it("keeps the chmod/mkswap/swapon chain and the swapon/free report", () => {
        for (const step of steps) {
          expect(step.text).toContain("sudo chmod 600 \"\$SWAPFILE\"");
          expect(step.text).toContain("sudo mkswap \"\$SWAPFILE\"");
          expect(step.text).toContain("sudo swapon \"\$SWAPFILE\"");
          expect(step.text).toContain("swapon --show || true; free -h || true");
        }
      });

      it("keeps the default-runner-only guard and the never-fail warning road", () => {
        for (const step of steps) {
          expect(step.text).toContain("runner.environment == \x27github-hosted\x27");
          expect(step.text).toContain("set -uxo pipefail");
          expect(step.text).toMatch(
            /echo "::warning::CI build swap setup failed/,
          );
        }
      });
    });
  }

  it("the workflows carry byte-identical swap run blocks", () => {
    const blocks = WORKFLOWS.map((file) => {
      const step = swapSteps(verifyWorkflow(file))[0];
      return step?.text.slice(step.text.indexOf("        run: |")).trimEnd();
    });
    expect(blocks).toEqual(WORKFLOWS.map(() => blocks[0]));
  });
});

describe("compressed swap in memory before every hosted app build (cinatra#6011)", () => {
  const ACTION = ".github/actions/compressed-swap/action.yml";
  const USES = "uses: ./.github/actions/compressed-swap";
  // Read tolerantly: on a tree without the action the tests below fail by
  // assertion, not the whole file at load.
  const actionPath = path.join(REPO_ROOT, ACTION);
  const action = fs.existsSync(actionPath) ? fs.readFileSync(actionPath, "utf8") : "";
  const READING =
    "grep -HE '^(pswpin|pswpout|zswpin|zswpout|zswpwb|some|full) ' /proc/vmstat /proc/pressure/memory /proc/pressure/io || true";
  const HOSTED = "runner.environment == 'github-hosted'";

  /** The run block of one step of the action, dedented. */
  function actionRun(name) {
    expect(action, `${ACTION} exists`).not.toBe("");
    const start = action.indexOf(`    - name: ${name}\n`);
    expect(start).toBeGreaterThan(-1);
    const rest = action.slice(start + 1);
    const end = rest.search(/\n {4}(- name:|#)/);
    const step = end === -1 ? rest : rest.slice(0, end);
    const run = step.slice(step.indexOf("      run: |\n") + "      run: |\n".length);
    return { step, script: run.replace(/^ {8}/gm, "") };
  }

  /** Runs the switch block as the step does (bash -e), with sudo and the sysfs folder replaced. */
  function runBlock(dir, sudo) {
    const script = actionRun("Switch zswap on").script.replace("/sys/module/zswap/parameters", dir);
    return spawnSync("bash", ["-eo", "pipefail", "-c", `${sudo}\n${script}`], { encoding: "utf8" });
  }
  function params() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zswap-"));
    const off = { enabled: "N", compressor: "lzo", max_pool_percent: "20", shrinker_enabled: "Y" };
    for (const [name, value] of Object.entries(off)) fs.writeFileSync(path.join(dir, name), `${value}\n`);
    return dir;
  }
  const read = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8").trim();

  it("switches zswap on", () => {
    const dir = params();
    const result = runBlock(dir, 'sudo() { [ "$1" = modprobe ] || "$@"; }');
    expect(result.status).toBe(0);
    expect(read(dir, "enabled")).toBe("Y");
    expect(read(dir, "compressor")).toBe("zstd");
    expect(read(dir, "max_pool_percent")).toBe("35");
    expect(read(dir, "shrinker_enabled")).toBe("N");
  });

  it("fails nothing when a write is refused or the kernel has no zswap", () => {
    const dir = params();
    expect(runBlock(dir, "sudo() { return 1; }").status).toBe(0);
    expect(read(dir, "enabled")).toBe("N");
    const absent = runBlock(path.join(dir, "absent"), "sudo() { return 1; }");
    expect(absent.status).toBe(0);
    expect(absent.stdout).toContain("zswap is not in this kernel");
  });

  it("switches only before the build, prints in both phases, and only on a hosted runner", () => {
    expect(actionRun("Switch zswap on").step).toContain(
      `if: \${{ inputs.phase == 'before' && ${HOSTED} }}`,
    );
    const print = actionRun("Print swap and pressure");
    expect(print.step).toContain(`if: \${{ ${HOSTED} }}`);
    expect(print.script).toContain(READING);
  });

  // Every job that runs a production app build on a GitHub-hosted runner, and
  // the step that runs the build. The build of the image jobs runs inside
  // buildkit, in the named step.
  const BUILDS = [
    ["build-image.yml", "e2e-rbac", "Build app (production)"],
    ["build-image.yml", "image", "Build image (load for prod-boot e2e)"],
    ["build-image.yml", "publish-nonrelease-image", "Push image"],
    ["build-image.yml", "presence-degraded-build", "Build against the shrunk maps"],
    ["e2e-app-suites.yml", "render-smoke-e2e", "Build app (production)"],
    ["e2e-app-suites.yml", "notifications-e2e", "Build app (production)"],
    ["e2e-app-suites.yml", "extensions-upload-e2e", "Build app (production)"],
    ["dashboard-live-verify.yml", "smoke", "Build app (production)"],
  ];
  const workflow = (file) => fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", file), "utf8");

  /** One job's steps, in order, as raw text. */
  function jobSteps(file, job) {
    const text = workflow(file);
    const start = text.indexOf(`\n  ${job}:\n`);
    expect(start).toBeGreaterThan(-1);
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
    const body = next === -1 ? rest : rest.slice(0, next + 1);
    return body.split(/\n(?= {6}- name: )/).slice(1);
  }

  it.each(BUILDS)("%s %s: zswap after its swap step, readings after its build", (file, job, build) => {
    const steps = jobSteps(file, job);
    const index = (prefix) => steps.findIndex((step) => step.startsWith(`      - name: ${prefix}`));
    const swap = steps.findIndex((step) => /^ {6}- name: Add (CI|publish) build swap/.test(step));
    const before = index("Compressed swap in memory before the build");
    const built = index(build);
    const after = index("Swap and pressure after the build");
    expect(swap).toBeGreaterThan(-1);
    expect([swap < before, before < built, built < after]).toEqual([true, true, true]);
    expect(steps[before]).toContain(USES);
    expect(steps[before]).toContain(HOSTED);
    expect(steps[before]).not.toContain("phase:");
    expect(steps[after]).toContain(USES);
    expect(steps[after]).toContain("phase: after");
    expect(steps[after]).toContain("if: ${{ always() && ");
    expect(steps[after]).toContain(`${HOSTED} }}`);
  });

  it("keeps the zswap settings in the action alone", () => {
    for (const file of fs.readdirSync(path.join(REPO_ROOT, ".github", "workflows"))) {
      if (!/\.ya?ml$/.test(file)) continue;
      expect(workflow(file), file).not.toContain("/sys/module/zswap/parameters");
    }
    expect(action.split("/sys/module/zswap/parameters")).toHaveLength(2);
  });
});
