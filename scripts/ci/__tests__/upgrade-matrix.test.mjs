// Upgrade-matrix gate (upgrade-paths slice 1, cinatra#1420): unit tests over
// the pure core + the LIVE enforcement test. The live test IS the CI
// completeness gate: it runs schema + volume-completeness + pin-drift +
// floating-tag + fail-closed checks against THIS repo's docker-compose.yml and
// config/upgrade/upgrade-matrix.json inside the root Vitest suite, so a new
// stateful service (new named volume), a compose pin bump without a matrix
// update, or a reintroduced floating tag reds a required check.
//
// The injected-regression tests below prove the gate is not a no-op.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { collectProblems, parseCompose } from "../../check-upgrade-matrix.mjs";
import {
  MATRIX_REVISION,
  MATRIX_SCHEMA_MAJOR,
  REQUIRED_FAMILIES,
  assertMatrixRevision,
  loadUpgradeMatrix,
  resolveTransition,
} from "../../lib/upgrade-matrix.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const composeText = readFileSync(path.join(REPO_ROOT, "docker-compose.yml"), "utf8");
const matrix = JSON.parse(readFileSync(path.join(REPO_ROOT, "config/upgrade/upgrade-matrix.json"), "utf8"));
const schema = JSON.parse(readFileSync(path.join(REPO_ROOT, "config/upgrade/upgrade-matrix.schema.json"), "utf8"));

const clone = (o) => JSON.parse(JSON.stringify(o));

// Every compose file at the repository root. Each is read on its own, as YAML, so
// that each syntax compose accepts is seen: an inline list, a block list, a
// merge key. A profile written as one string is a list of one.
const composeFiles = readdirSync(REPO_ROOT)
  .filter((name) => /^(docker-)?compose(\.[\w.-]+)?\.ya?ml$/.test(name))
  .sort()
  .map((name) => ({ name, text: readFileSync(path.join(REPO_ROOT, name), "utf8") }));

// The services of one file, each with the profiles it declares in that file.
function composeServices({ name, text }) {
  const doc = parseYaml(text, { merge: true });
  // `include` and `extends` bring services or profiles in from elsewhere,
  // which this reading does not follow. Core uses neither.
  if (doc.include !== undefined) throw new Error(`${name}: include is not read`);
  return Object.fromEntries(
    Object.entries(doc.services ?? {}).map(([service, body]) => {
      if (body?.extends !== undefined) throw new Error(`${name}: ${service}: extends is not read`);
      return [service, [body?.profiles ?? []].flat().sort()];
    }),
  );
}

// What the other files add to the main one: a service of their own, or a
// profile the main file does not give that service. They never excuse the main
// file, which is asserted on its own.
function composeAdditions(main, others) {
  const additions = {};
  for (const file of others) {
    const added = Object.entries(composeServices(file)).filter(
      ([service, profiles]) =>
        !Object.hasOwn(main, service) || profiles.some((profile) => !main[service].includes(profile)),
    );
    if (added.length > 0) additions[file.name] = Object.fromEntries(added);
  }
  return additions;
}

// docker-compose.yml, the file a bare `docker compose up` reads. An empty list
// is a service that such a call starts.
const MAIN_SERVICES = {
  postgres: [],
  redis: [],
  verdaccio: [],
  "nango-db": [],
  "nango-server": [],
  neo4j: [],
  "kg-embedder": [],
  graphiti: [],
  wayflow: ["drupal", "wayflow", "wordpress"],
  "wordpress-db": ["wordpress"],
  wordpress: ["wordpress"],
  "drupal-db": ["drupal"],
  drupal: ["drupal"],
  "twenty-db": ["twenty"],
  "twenty-redis": ["twenty"],
  "twenty-server": ["twenty"],
  "twenty-worker": ["twenty"],
  "a2a-peer-helloworld": ["a2a-peers"],
  "a2a-peer-number-alice": ["a2a-peers"],
  "a2a-peer-number-bob": ["a2a-peers-disabled"],
  "a2a-peer-number-carol": ["a2a-peers"],
  "a2a-peer-dice-rest": ["a2a-peers"],
  "a2a-peer-signing": ["a2a-peers"],
  "a2a-peer-adk-reimbursement": ["a2a-peers"],
};

const ADDED_SERVICES = {
  "docker-compose.exec.yml": {
    "cinatra-exec-broker": ["exec"],
    "cinatra-exec-worker": ["exec"],
    "cinatra-exec-gateway": ["exec"],
  },
};

describe("the services core brings up itself (cinatra#5374)", () => {
  const main = composeFiles.find((file) => file.name === "docker-compose.yml");
  const others = composeFiles.filter((file) => file !== main);

  it("are in the main compose file exactly these, each under these profiles", () => {
    expect(composeServices(main)).toEqual(MAIN_SERVICES);
    // Compose would read one of these names in place of docker-compose.yml.
    const before = ["compose.yaml", "compose.yml", "docker-compose.yaml"];
    expect(others.filter((file) => before.includes(file.name))).toEqual([]);
  });

  it("get only the execution plane added by the other compose files", () => {
    expect(composeAdditions(composeServices(main), others)).toEqual(ADDED_SERVICES);
  });

  it.each([
    ["a block list", "    profiles:\n      - plane\n"],
    ["an inline list", "    profiles: [plane]\n"],
    ["one string", "    profiles: plane\n"],
    ["a merge key", "    <<: { profiles: [plane] }\n"],
  ])("read a further service whose profile is written as %s", (_syntax, lines) => {
    const added = composeText.replace(/^services:\n/m, `services:\n  plane-web:\n    image: repo/web:v1\n${lines}`);
    expect(added).not.toBe(composeText);
    expect(composeServices({ name: "docker-compose.yml", text: added })["plane-web"]).toEqual(["plane"]);
  });
});

describe("upgrade-matrix LIVE gate (the CI completeness/pin-drift check of record)", () => {
  it("the committed matrix is schema-valid, complete against compose, pin-synced, and fail-closed", () => {
    const { errors, stats } = collectProblems({ composeText, matrix, schema });
    expect(errors).toEqual([]);
    expect(stats.revision).toBe(MATRIX_REVISION);
    expect(stats.caseExceptions).toBeGreaterThanOrEqual(1);
  });

  it("compose carries no floating :latest/:stable tag (the two frozen tags stay frozen)", () => {
    const { services } = parseCompose(composeText);
    const floating = Object.entries(services)
      .filter(([, s]) => s.image && /:(latest|stable)$/.test(s.image))
      .map(([name, s]) => `${name} -> ${s.image}`);
    expect(floating).toEqual([]);
  });

  it("every required family is covered", () => {
    const families = new Set(matrix.services.map((s) => s.family));
    for (const f of REQUIRED_FAMILIES) expect(families, `family ${f}`).toContain(f);
  });

  it("#1417's pre-baseline nango pg15 volume is a CASE-SCOPED exception, not a baseline widening", () => {
    const ex = matrix.caseExceptions.find((e) => e.case === "nango-15-to-17");
    expect(ex).toBeTruthy();
    expect(ex.issue).toBe("cinatra#1417");
    // ...and it is NOT also a supported general transition.
    const nango = matrix.services.find((s) => s.id === "nango-postgres");
    expect(nango.transitions.find((t) => t.from === "15" && t.to === "17")).toBeUndefined();
  });

  it("#1417's platform 17->18 is the supported BASELINE transition (0.1.9 ships 18)", () => {
    const pg = matrix.services.find((s) => s.id === "platform-postgres");
    const t = pg.transitions.find((x) => x.from === "17" && x.to === "18");
    expect(t?.supported).toBe(true);
    expect(t?.mechanism).toBe("logical-dump-restore");
  });
});

describe("injected regressions (proves the gate is not a no-op)", () => {
  it("a NEW named volume in compose without a matrix classification FAILS", () => {
    const mutated = composeText + "\n";
    const withVolume = mutated.replace(/^volumes:\s*$/m, "volumes:\n  cinatra-new-unclassified-store:");
    const { errors } = collectProblems({ composeText: withVolume, matrix, schema });
    expect(errors.join("\n")).toMatch(/completeness: compose volume 'cinatra-new-unclassified-store' has no matrix service/);
  });

  it("a compose pin bump without a matrix update FAILS (pin drift)", () => {
    const drifted = composeText.replace(
      "image: postgres:18-alpine@sha256:d3e1620b530c944afa6e887d22eb899824da68e19c52024bf98f5220c88a65b2",
      "image: postgres:19-alpine",
    );
    expect(drifted).not.toBe(composeText); // the pin we expect to exist was found
    const { errors } = collectProblems({ composeText: drifted, matrix, schema });
    expect(errors.join("\n")).toMatch(/pin-drift: 'platform-postgres'/);
  });

  it("a reintroduced floating tag FAILS", () => {
    const refloated = composeText.replace(
      /image: neo4j:2026[^\n]+/,
      "image: neo4j:latest",
    );
    expect(refloated).not.toBe(composeText);
    const { errors } = collectProblems({ composeText: refloated, matrix, schema });
    expect(errors.join("\n")).toMatch(/floating-tag: service 'neo4j' still on a floating tag/);
  });

  it("twenty-worker drifting off twenty-server's pinned image FAILS (repo-level net)", () => {
    const drifted = composeText.replace(
      "  twenty-worker:\n    image: twentycrm/twenty:${TWENTY_TAG:-v2.7.3}", // the pinned release tag
      "  twenty-worker:\n    image: twentycrm/twenty:v3.0.0", // a drifted release tag
    );
    expect(drifted).not.toBe(composeText);
    const { errors } = collectProblems({ composeText: drifted, matrix, schema });
    expect(errors.join("\n")).toMatch(/pin-drift: service 'twenty-worker' image twentycrm\/twenty:v3\.0\.0/);
  });

  it("nango-server (migrates nango-db at boot) drifting FAILS (tracked as a coupled app image)", () => {
    const drifted = composeText.replace(
      /image: nangohq\/nango-server:hosted@sha256:[0-9a-f]{64}/,
      "image: nangohq/nango-server:v999",
    );
    expect(drifted).not.toBe(composeText);
    const { errors } = collectProblems({ composeText: drifted, matrix, schema });
    const joined = errors.join("\n");
    expect(joined).toMatch(/coupledAppImage not found .* nangohq\/nango-server/);
    expect(joined).toMatch(/pin-drift: service 'nango-server' image nangohq\/nango-server:v999/);
  });

  it("a pin whose image-embedded digest disagrees with its sibling `digest` field FAILS (4c consistency — cinatra#1863)", () => {
    // The Renovate customManager (renovate.json) rewrites BOTH the image-embedded
    // digest and the sibling `digest` field in lockstep. This guards the invariant
    // so a manual edit that desyncs them fails loud (pin-drift #4 compares only image).
    const m = clone(matrix);
    m.services.find((s) => s.id === "platform-redis").baselinePin.digest = `sha256:${"b".repeat(64)}`;
    const { errors } = collectProblems({ composeText, matrix: m, schema });
    expect(errors.join("\n")).toMatch(/pin-digest-consistency: 'platform-redis'/);
  });

  it("a coupledAppImage whose sibling `digest` desyncs from its image digest FAILS (4c consistency)", () => {
    const m = clone(matrix);
    m.services.find((s) => s.id === "nango-postgres").coupledAppImages[0].digest = `sha256:${"c".repeat(64)}`;
    const { errors } = collectProblems({ composeText, matrix: m, schema });
    expect(errors.join("\n")).toMatch(/pin-digest-consistency: 'nango-postgres'/);
  });

  it("a stale matrix volume (removed from compose) FAILS", () => {
    const m = clone(matrix);
    m.services.push({ ...clone(m.services[0]), id: "ghost", composeService: "postgres", volume: "ghost-volume" });
    const { errors } = collectProblems({ composeText, matrix: m, schema });
    expect(errors.join("\n")).toMatch(/completeness: matrix volume 'ghost-volume' is not a top-level compose volume/);
  });

  // cinatra#2329: the two checks above compare NAME SETS (top-level volumes vs
  // matrix volumes) and never look at the service body — so dropping a service's
  // `volumes:` mount while leaving the top-level declaration and matrix entry in
  // place passed the gate clean. That is the exact shape that let `twenty-redis`
  // run on the image's anonymous volume, which the fail-closed recreate preflight
  // cannot identify, blocking a fresh isolated install.
  it("a matrix-classified volume that its compose service does NOT mount FAILS (cinatra#2329)", () => {
    const unmounted = composeText.replace("    volumes:\n      - cinatra-twenty-redis:/data\n", "");
    expect(unmounted).not.toBe(composeText); // the hunk really was removed
    const { errors } = collectProblems({ composeText: unmounted, matrix, schema });
    expect(errors.join("\n")).toMatch(
      /matrix service 'twenty-redis' claims volume 'cinatra-twenty-redis' but compose service 'twenty-redis' does not mount it/,
    );
  });

  it("every matrix-classified volume IS mounted by its compose service today (no pre-existing offenders)", () => {
    const { errors } = collectProblems({ composeText, matrix, schema });
    expect(errors.filter((e) => /does not mount it/.test(e))).toEqual([]);
  });

  it("a schema violation FAILS (unknown family)", () => {
    const m = clone(matrix);
    m.services[0].family = "mongodb";
    const { errors } = collectProblems({ composeText, matrix: m, schema });
    expect(errors.join("\n")).toMatch(/schema: .*family/);
  });

  it("flipping the fail-closed default FAILS", () => {
    const m = clone(matrix);
    m.failClosed.default = "best-effort";
    const { errors } = collectProblems({ composeText, matrix: m, schema });
    expect(errors.join("\n")).toMatch(/fail-closed: failClosed.default must be "unsupported"/);
  });

  it("a case exception that duplicates a supported general transition FAILS (baseline-widening ambiguity)", () => {
    const m = clone(matrix);
    m.caseExceptions.push({
      case: "dup-platform-17-to-18",
      service: "platform-postgres",
      from: "17",
      to: "18",
      issue: "cinatra#0",
      notes: "duplicate of the baseline transition",
    });
    const { errors } = collectProblems({ composeText, matrix: m, schema });
    expect(errors.join("\n")).toMatch(/case-exception: 'dup-platform-17-to-18' duplicates supported general transition/);
  });

  it("a case exception referencing an unknown service FAILS", () => {
    const m = clone(matrix);
    m.caseExceptions.push({ case: "x", service: "nope", from: "1", to: "2", issue: "cinatra#0", notes: "n" });
    const { errors } = collectProblems({ composeText, matrix: m, schema });
    expect(errors.join("\n")).toMatch(/case-exception: 'x' references unknown service 'nope'/);
  });
});

describe("resolveTransition — the shared fail-closed consumption contract", () => {
  const live = loadUpgradeMatrix(path.join(REPO_ROOT, "config/upgrade/upgrade-matrix.json"));

  it("platform 17->18 resolves supported via the general baseline transition", () => {
    const r = resolveTransition(live, "platform-postgres", "17", "18");
    expect(r).toMatchObject({ supported: true, source: "transition", mechanism: "logical-dump-restore" });
  });

  it("nango 15->17 resolves supported via the CASE EXCEPTION (pre-baseline #1417 case)", () => {
    const r = resolveTransition(live, "nango-postgres", "15", "17");
    expect(r).toMatchObject({ supported: true, source: "case-exception", mechanism: "logical-dump-restore" });
  });

  it("nango 16->17 (not enumerated) fails CLOSED to unsupported", () => {
    const r = resolveTransition(live, "nango-postgres", "16", "17");
    expect(r).toMatchObject({ supported: false, source: "default", reason: "unsupported" });
  });

  it("platform 18->19 is EXPLICITLY unsupported (prerelease target)", () => {
    const r = resolveTransition(live, "platform-postgres", "18", "19");
    expect(r).toMatchObject({ supported: false, source: "transition", reason: "explicitly-unsupported" });
  });

  it("mariadb 11.4->12.0 skipping 11.8 is EXPLICITLY unsupported (sequential-only)", () => {
    const r = resolveTransition(live, "wordpress-mariadb", "11.4", "12.0");
    expect(r).toMatchObject({ supported: false, source: "transition" });
  });

  it("an unknown service fails CLOSED", () => {
    const r = resolveTransition(live, "mystery-store", "1", "2");
    expect(r.supported).toBe(false);
    expect(r.reason).toMatch(/^unknown-service:/);
  });
});

describe("assertMatrixRevision — fail-closed consumer/matrix skew guard", () => {
  it("accepts the revision + schema major this tree is built against", () => {
    expect(() => assertMatrixRevision(matrix)).not.toThrow();
    expect(MATRIX_SCHEMA_MAJOR).toBe(Number(String(matrix.schemaVersion).split(".")[0]));
  });

  it("throws on a revision skew", () => {
    const m = clone(matrix);
    m.revision = MATRIX_REVISION + 1;
    expect(() => assertMatrixRevision(m)).toThrow(/consumer\/matrix skew/);
  });

  it("throws on a schemaVersion MAJOR mismatch (unparseable contract)", () => {
    const m = clone(matrix);
    m.schemaVersion = `${MATRIX_SCHEMA_MAJOR + 1}.0.0`;
    expect(() => assertMatrixRevision(m)).toThrow(/unparseable contract/);
  });
});

describe("parseCompose", () => {
  it("resolves ${VAR:-default} image defaults (the TWENTY_TAG knob)", () => {
    const { services } = parseCompose("services:\n  a:\n    image: repo/x:${TAG:-v1.2.3@sha256:aa}\n");
    expect(services.a.image).toBe("repo/x:v1.2.3@sha256:aa"); // the resolved release tag
  });

  it("strips a trailing YAML comment from an image value (compose parity)", () => {
    const { services } = parseCompose("services:\n  a:\n    image: repo/x:v1.2.3@sha256:aa # immutable release tag\n");
    expect(services.a.image).toBe("repo/x:v1.2.3@sha256:aa"); // the resolved release tag
  });

  it("collects named volume mounts and top-level volumes", () => {
    const { services, topVolumes } = parseCompose(
      "services:\n  a:\n    image: x:1\n    volumes:\n      - data-vol:/var/lib/x\n      - ./bind:/etc/x\nvolumes:\n  data-vol:\n",
    );
    expect([...services.a.volumes]).toContain("data-vol");
    expect([...topVolumes]).toEqual(["data-vol"]);
  });
});
