// Upgrade-matrix gate (upgrade-paths slice 1, cinatra#1420): unit tests over
// the pure core + the LIVE enforcement test. The live test IS the CI
// completeness gate: it runs schema + volume-completeness + pin-drift +
// floating-tag + fail-closed checks against THIS repo's docker-compose.yml and
// config/upgrade/upgrade-matrix.json inside the root Vitest suite, so a new
// stateful service (new named volume), a compose pin bump without a matrix
// update, or a reintroduced floating tag reds a required check.
//
// The injected-regression tests below prove the gate is not a no-op.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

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

// The compose files of the application.
const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.dev.yml", "docker-compose.exec.yml"].map((file) =>
  readFileSync(path.join(REPO_ROOT, file), "utf8"),
);

// A name, an image or a profile as the file writes it. The compose files hold one
// form of a variable there: a whole value `${NAME:?message}`, which the person who
// starts compose has to give, so the file names nothing. The check does not read
// any other form. It refuses one by name, and whoever brings it adds its reading.
const fileValue = (value) => {
  const text = String(value ?? "");
  if (/^\$\{\w+:\?[^${}]*\}$/.test(text)) return "";
  if (text.includes("$")) throw new Error(`the check does not read this form of a variable: ${text}`);
  return text;
};

// A compose file as `scripts/dev-services.mjs` reads one: what a service takes
// from a shared part (`<<: *shared`) is its own.
const composeFile = (text) => parse(text, { merge: true }) ?? {};
const servicesOf = (text) => Object.values(composeFile(text).services ?? {});

// The profiles a compose file puts its services under. `parseCompose` keeps no
// profiles, so they are read from the file itself.
const composeProfiles = (text) => servicesOf(text).flatMap((service) => service?.profiles ?? []).map(fileValue);

// The lines of the setup that name a profile or wait for an app, without comments:
// a `#` at the start of a word, outside the quotes of its line, and what follows it.
const setupLines = (setup) =>
  setup
    .split("\n")
    .map((line) => line.replace(/"(?:\\.|[^"\\])*"|'[^']*'|\\.|(?:^|\s)#.*/g, (match) => (/^\s*#/.test(match) ? "" : match)).trim())
    .filter((line) => /--profile|COMPOSE_PROFILES|wait_for_app/.test(line));

// The names and the images of a compose file, however they are written: the
// keys of the services and the volumes, and the names that they give themselves.
const composeNames = (text) => {
  const { services, volumes } = composeFile(text);
  const given = [...servicesOf(text).map((service) => service?.container_name), ...Object.values(volumes ?? {}).map((volume) => volume?.name)];
  return [...Object.keys(services ?? {}), ...Object.keys(volumes ?? {}), ...given.filter(Boolean).map(fileValue)];
};
const composeImages = (text) => servicesOf(text).map((service) => fileValue(service?.image));
const demoImages = (images) => images.filter((image) => /(^|\/)(makeplane|twentycrm)\//.test(image));

// The names Plane and Twenty had among core's services and volumes: they begin
// with the app's name. A name that only holds the word ("control-plane") is not theirs.
const demoNames = (names) => names.filter((name) => /^(cinatra-)?(plane|twenty)(-|$)/.test(name));

describe("Plane and Twenty are not among the services core brings up (cinatra#5374)", () => {
  it("no service of a compose file and no pin of the matrix runs one of their images", () => {
    const pins = loadUpgradeMatrix().services.flatMap((s) => [s.baselinePin, ...(s.coupledAppImages ?? [])]);
    const images = [...COMPOSE_FILES.flatMap(composeImages), ...pins.map((pin) => pin?.image ?? "")];
    expect(images).toEqual(expect.arrayContaining([expect.stringContaining("neo4j")]));
    expect(demoImages(images)).toEqual([]);
  });

  it("core names no service, volume or profile of theirs", () => {
    const names = COMPOSE_FILES.flatMap(composeNames);
    expect(names).toEqual(expect.arrayContaining(["postgres", "cinatra-postgres", "cinatra-wordpress-1", "cinatra-exec-broker"]));
    expect(demoNames(names)).toEqual([]);

    const profiles = COMPOSE_FILES.flatMap(composeProfiles);
    expect(profiles).toEqual(expect.arrayContaining(["a2a-peers", "wayflow"]));
    const named = [...profiles, ...loadUpgradeMatrix().services.map((s) => s.profile)];
    expect(named.filter((name) => ["plane", "twenty"].includes(name))).toEqual([]);
  });

  it("the names and the images are read in the ways listed here", () => {
    const text = 'services:\n  twenty-db: # demo\n    image: "twentycrm/twenty:v2"\n  api: { image: makeplane/x }\n  crm:\n    image: docker.io/twentycrm/twenty:v3\nvolumes:\n  cinatra-twenty-db: {}\n  plane: # data\n';
    expect(composeNames(text)).toEqual(["twenty-db", "api", "crm", "cinatra-twenty-db", "plane"]);
    expect(demoImages(composeImages(text))).toEqual(["twentycrm/twenty:v2", "makeplane/x", "docker.io/twentycrm/twenty:v3"]);
  });

  // `scripts/dev-services.mjs` reads the compose file of a connector in the same way.
  it.each([
    ["one shared part", "x-a: &a\n  profiles: [twenty]\n  image: twentycrm/twenty:v3\n  container_name: twenty-1\nservices:\n  app:\n    <<: *a\n"],
    ["a list of shared parts", "x-a: &a { profiles: [twenty], container_name: twenty-1 }\nx-b: &b { image: twentycrm/twenty:v3 }\nservices:\n  app:\n    <<: [*a, *b]\n"],
    ["a shared part of a shared part", "x-a: &a { profiles: [twenty], image: twentycrm/twenty:v3 }\nx-b: &b\n  <<: *a\n  container_name: twenty-1\nservices:\n  app:\n    <<: *b\n"],
  ])("what a service takes from a shared part is read as its own: %s", (_form, text) => {
    expect(composeProfiles(text)).toEqual(["twenty"]);
    expect(composeImages(text)).toEqual(["twentycrm/twenty:v3"]);
    expect(composeNames(text)).toEqual(["app", "twenty-1"]);
  });

  it("a value of the service itself goes before the shared one", () => {
    const text = "x-a: &a { profiles: [twenty], image: twentycrm/twenty:v3 }\nservices:\n  app:\n    <<: *a\n    profiles: [x]\n    image: neo4j:5\n";
    expect(composeProfiles(text)).toEqual(["x"]);
    expect(composeImages(text)).toEqual(["neo4j:5"]);
  });

  it("a value that has to be given at the start names nothing", () => {
    const text = 'services:\n  a:\n    image: ${DEMO_IMAGE:?set DEMO_IMAGE to the twenty image}\n';
    expect(composeImages(text)).toEqual([""]);
  });

  it.each(["${DEMO:-twenty}", "${DEMO-twenty}", "${DEMO:-${OTHER:-twenty}}", "${DEMO}", "$DEMO", "${DEMO?message}", "${DEMO:+twenty}", "$${DEMO}", "cinatra-${DEMO:?message}"])(
    "another form of a variable is refused by name: %s",
    (form) => {
      const refused = `the check does not read this form of a variable: ${form}`;
      expect(() => composeImages(`services:\n  a:\n    image: "${form}"\n`)).toThrow(refused);
      expect(() => composeProfiles(`services:\n  a:\n    image: a\n    profiles: ["${form}"]\n`)).toThrow(refused);
      expect(() => composeNames(`services:\n  a:\n    image: a\n    container_name: "${form}"\n`)).toThrow(refused);
      expect(() => composeNames(`services:\n  a:\n    image: a\nvolumes:\n  b:\n    name: "${form}"\n`)).toThrow(refused);
    },
  );

  // The lines are compared whole and nothing reads the shell in them: a changed or
  // a new line fails here, and somebody looks whether core starts a demo app again.
  it("the lines of the setup that name a profile or wait for an app are the ones listed here", () => {
    const setup = readFileSync(path.join(REPO_ROOT, "scripts", "setup.sh"), "utf8");
    expect(setupLines(setup)).toEqual([
      'COMPOSE_PROFILE_ARGS="--profile wayflow"',
      "docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile wayflow build wayflow \\",
      "--profile wordpress --profile drupal up -d",
      "wait_for_app() {",
      'wait_for_app "WordPress" "http://localhost:8080/wp-json/" 300',
      'wait_for_app "Drupal"    "http://localhost:8082/"         300',
    ]);
    // The services that the connectors declare are started by this script.
    expect(setup).toMatch(/^\s*node .*scripts\/dev-services\.mjs/m);
  });

  it("a comment of the setup is no such line, alone or behind a command", () => {
    expect(setupLines("# up --profile twenty\n  # wait_for_app\necho ready # wait_for_app is optional\n")).toEqual([]);
    expect(setupLines('  wait_for_app "App # 1" "http://localhost" 300 # the first\n')).toEqual(['wait_for_app "App # 1" "http://localhost" 300']);
    expect(setupLines("echo '# demo' && docker compose --profile twenty up -d\n")).toEqual(["echo '# demo' && docker compose --profile twenty up -d"]);
  });

  it("the profiles of a compose file are read from both forms of a list", () => {
    expect(composeProfiles('services:\n  a:\n    image: a\n    profiles: ["x", "twenty"]\n  b:\n    image: b\n    profiles:\n      - plane\n  c:\n    image: c\n')).toEqual(["x", "twenty", "plane"]);
  });

  it("their own names are refused, and a name that only holds the word is not", () => {
    const own = ["plane", "plane-db", "cinatra-plane-uploads", "twenty-server", "cinatra-twenty-db"];
    expect(demoNames(own)).toEqual(own);
    expect(demoNames(["control-plane", "cinatra-control-plane", "exec-plane-worker", "planet"])).toEqual([]);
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
      /image: postgres:18-alpine@sha256:[0-9a-fA-F]{64}\b/,
      "image: postgres:19-alpine",
    );
    expect(drifted).not.toBe(composeText); // the pin we expect to exist was found
    const { errors } = collectProblems({ composeText: drifted, matrix, schema });
    expect(errors.join("\n")).toMatch(/pin-drift: 'platform-postgres'/);
  });

  it("a reintroduced floating tag FAILS", () => {
    const floating = "services:\n  a:\n    image: repo/x:latest\n";
    const { errors } = collectProblems({ composeText: floating, matrix, schema });
    expect(errors.join("\n")).toMatch(/floating-tag: service 'a' still on a floating tag/);
  });

  it("a second service of a tracked image on another version FAILS (repo-level net)", () => {
    const drifted = composeText.replace("\nservices:\n", "\nservices:\n  second-db:\n    image: mariadb:12.3\n");
    expect(drifted).not.toBe(composeText);
    const { errors } = collectProblems({ composeText: drifted, matrix, schema });
    expect(errors.join("\n")).toMatch(/pin-drift: service 'second-db' image mariadb:12\.3/);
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
  // place passed the gate clean. That is the exact shape that let a demo Redis
  // run on the image's anonymous volume, which the fail-closed recreate preflight
  // cannot identify, blocking a fresh isolated install.
  it("a matrix-classified volume that its compose service does NOT mount FAILS (cinatra#2329)", () => {
    const unmounted = composeText.replace("    volumes:\n      - cinatra-redis:/data\n", "");
    expect(unmounted).not.toBe(composeText); // the hunk really was removed
    const { errors } = collectProblems({ composeText: unmounted, matrix, schema });
    expect(errors.join("\n")).toMatch(
      /matrix service 'platform-redis' claims volume 'cinatra-redis' but compose service 'redis' does not mount it/,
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
  it("resolves ${VAR:-default} image defaults (a tag taken from a variable)", () => {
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
