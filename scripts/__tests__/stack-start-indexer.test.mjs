// The whole-stack start leaves the knowledge-graph indexer to `npm run kg:up` (cinatra#5114).
//
// A compose `up` over the whole file recreates a running indexer with the keyless
// values of docker-compose.yml, and the `kg:up` that follows keeps it while no
// application runs. The recipes run here as they stand, with stand-ins for
// `docker`, `node` and `npm` that only record what they were given.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVICES = ["postgres", "redis", "neo4j", "kg-embedder", "graphiti", "wayflow"];

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "stack-start-"));
  const standIn = (name, body) => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  };
  standIn(
    "docker",
    `echo "docker $*" >> calls\ncase "$*" in *"config --services") [ -n "$NO_LIST" ] && exit 1; printf '%s\\n' ${SERVICES.join(" ")} ;; esac`,
  );
  standIn("node", "exit 0");
  standIn("pnpm", "exit 0");
  standIn("npm", 'echo "npm $*" >> calls');
  writeFileSync(path.join(dir, ".env.local"), "");
  copyFileSync(path.join(root, "Makefile"), path.join(dir, "Makefile"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const entries = {
  services: ["bash", ["-c", pkg.scripts.services]],
  "make dev": ["make", ["-s", "dev"]],
};
function run([command, args], env = {}) {
  const result = spawnSync(command, args, {
    cwd: dir,
    env: { PATH: `${dir}:/usr/bin:/bin`, ...env },
    encoding: "utf8",
  });
  let calls = [];
  try {
    calls = readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
  } catch {
    // No stand-in was called.
  }
  return { status: result.status, calls };
}
const ups = (calls) => calls.filter((call) => / up -d( |$)/.test(call));

describe.each(Object.keys(entries))("%s", (name) => {
  it("neither names nor starts the indexer before kg:up", () => {
    const { status, calls } = run(entries[name]);
    expect(status).toBe(0);
    const kgUp = calls.findIndex((call) => call.startsWith("npm ") && call.endsWith("kg:up"));
    expect(kgUp).toBeGreaterThan(0);
    const before = ups(calls.slice(0, kgUp));
    expect(before).toHaveLength(1);
    // Every service of the stack is named, the indexer alone is not.
    expect(before[0].split(" up -d ")[1]?.split(" ")).toEqual(SERVICES.filter((service) => service !== "graphiti"));
  });

  it("starts nothing when the services cannot be listed", () => {
    const { calls } = run(entries[name], { NO_LIST: "1" });
    expect(ups(calls)).toEqual([]);
  });
});

it("setup.sh leaves the indexer out of each of its whole-stack starts", () => {
  const starts = readFileSync(path.join(root, "scripts/setup.sh"), "utf8")
    .replace(/\\\n\s*/g, "")
    .split("\n")
    .filter((line) => /^\s*docker compose .* up -d\b/.test(line));
  expect(starts).toHaveLength(2);
  // The services are named: the read list without the indexer, and the demo ones.
  expect(starts[0]).toMatch(/ up -d \$\(echo "\$STACK_SERVICES" \| grep -vx graphiti\)$/);
  expect(starts[1]).toMatch(/ up -d wordpress-db wordpress drupal-db drupal wayflow$/);
});
