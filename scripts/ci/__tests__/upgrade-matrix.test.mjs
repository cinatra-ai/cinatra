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

// A value as compose reads it when no variable is set: `${X:-a}` and `${X-a}`
// give their default, `${X}` and `${X:?message}` give nothing, and `$${X}` is
// text. The inner variable of a default goes first.
const resolved = (value) => {
  const text = String(value ?? "");
  const next = text.replace(/(?<!\$)\$\{\w+(?:(:?[-?])([^{}]*))?\}/g, (_match, sign, rest) => (sign?.endsWith("-") ? rest : ""));
  return next === text ? text : resolved(next);
};

// A compose file as `scripts/dev-services.mjs` reads one: what a service takes
// from a shared part (`<<: *shared`) is its own.
const composeFile = (text) => parse(text, { merge: true }) ?? {};
const servicesOf = (text) => Object.values(composeFile(text).services ?? {});

// The profiles a compose file puts its services under. `parseCompose` keeps no
// profiles, so they are read from the file itself.
const composeProfiles = (text) => servicesOf(text).flatMap((service) => service?.profiles ?? []).map(resolved);

// A `$( )`, with up to two more pairs of brackets inside each other in it.
const SUBSTITUTION = "\\$\\((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*\\)";

// A block of text that `cat` prints, and a message that one of the output commands
// prints: its words in any quotes, and where they go if that is not the screen.
const PRINTED_BLOCK = /^[ \t]*cat(?:[ \t]*>&2)?[ \t]*<<-?[ \t]*(["']?)(\w+)\1(?:[ \t]*>&2)?[ \t]*\n[\s\S]*?^[ \t]*\2[ \t]*$/gm;
const MESSAGE = new RegExp(
  String.raw`(?<=(?:^|[;&|(){]|\b(?:then|do|else))(?:\s|>&2)*)(?<!\$\((?:[^()\n]|\([^()\n]*\))*)(?:info|warn|error|prompt|echo|printf)\b((?:[ \t]+|>&2|${SUBSTITUTION}|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\.|[^\s"'\\;&|<>()])*)([ \t]*1?>>?[ \t]*(?![&>]|"?\/dev\/)\S+|\|(?!\|))?`,
  "gm",
);

// What the lines of a shell script do: without its comments, with continued
// lines joined, and without the messages it prints. A command inside a message
// runs, so it stays; so does text that `$( )` hands back, or that goes to a file
// or to another command.
const shellCommands = (text) =>
  text
    .replace(PRINTED_BLOCK, "")
    .replace(/"(?:\\[\s\S]|[^"\\])*"|'[^']*'|(^|\s)#.*/gm, (match, before) => (before === undefined ? match : before))
    .replace(/\\\n/g, " ")
    .replace(MESSAGE, (match, words, elsewhere) =>
      elsewhere ? match : (words.match(new RegExp(SUBSTITUTION, "g")) ?? []).join(" "),
    );

// The words of a command, and what `printf` and `echo` make of them. `printf`
// repeats its text until every word has its place (`%s`). A line break or a tab
// can be written as `\n` or `\t`, and a comment in the text is none of its lines.
const WORD = `(?:${SUBSTITUTION}|"(?:${SUBSTITUTION}|\\\\[\\s\\S]|(?!${SUBSTITUTION})[^"\\\\])*"|'[^']*'|(?!${SUBSTITUTION})[^\\s"'\\\\;&|<>()])+`;
const PRINT = new RegExp(`(?<![\\w-])(printf|echo)((?:[ \\t]+${WORD})+)`, "g");
const printed = (command, rest) => {
  const words = rest.match(new RegExp(WORD, "g")).map((word) => word.replace(/"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'/g, (_match, double, single) => double ?? single));
  while (/^-[-neE]*$/.test(words[0] ?? "")) words.shift();
  let text = "";
  if (command === "echo") text = words.join(" ");
  else {
    const format = words.shift() ?? "";
    do text += format.replace(/%[sbq]/g, () => words.shift() ?? "");
    while (words.length > 0 && /%[sbq]/.test(format));
  }
  return text.replace(/\\[nrt]/g, "\n").replace(/(^|\s)#.*/gm, "$1");
};
const written = (commands) =>
  commands.replace(PRINT, (_match, command, rest) => `\n${printed(command, rest)}\n`).replace(/\\[nrt]/g, "\n");

// The names in a list of profiles, with the default of a variable among them.
const listed = (value) => value.replace(/\$\{\w+:?[-+=]/g, ",").split(/[^\w.-]+/).filter(Boolean);

// A list of profiles or an app that comes from `$( )`: every text that the
// commands in it can hand back is in the list.
const FROM_SUBSTITUTION = new RegExp(`((?:--profile[=\\s]+|\\bCOMPOSE_PROFILES\\+?=|\\bwait_for_app\\s+)[\\w.,:+=\${}"'-]*)(${SUBSTITUTION})`, "g");
const handedBack = (commands) => {
  const next = commands.replace(FROM_SUBSTITUTION, (_match, before, inside) =>
    `${before},${[...inside.matchAll(PRINT)].flatMap((m) => listed(printed(m[1], m[2]))).join(",")},`,
  );
  return next === commands ? commands : handedBack(next);
};

// The profiles a shell script starts and the apps it waits for, by whole name.
const startedAndAwaited = (text) => {
  const commands = handedBack(written(handedBack(shellCommands(text))));
  return [
    ...[...commands.matchAll(/--profile[=\s]+([\w.,:+=${}"'-]+)/g)].flatMap((m) => listed(m[1])),
    ...[...commands.matchAll(/(?<!#[ \t]+)\bCOMPOSE_PROFILES\+?=([\w.,:+=${}"'-]+)/g)].flatMap((m) => listed(m[1])),
    ...[...commands.matchAll(/\bwait_for_app\s+([\w.,:+=${}"'-]+)/g)].flatMap((m) => listed(m[1])).map((name) => name.toLowerCase()),
  ];
};

// The names and the images of a compose file, however they are written: the
// keys of the services and the volumes, and the names that they give themselves.
const composeNames = (text) => {
  const { services, volumes } = composeFile(text);
  const given = [...servicesOf(text).map((service) => service?.container_name), ...Object.values(volumes ?? {}).map((volume) => volume?.name)];
  return [...Object.keys(services ?? {}), ...Object.keys(volumes ?? {}), ...given.filter(Boolean).map(resolved)];
};
const composeImages = (text) => servicesOf(text).map((service) => resolved(service?.image));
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
    const text = 'services:\n  twenty-db: # demo\n    image: "twentycrm/twenty:v2"\n  api: { image: makeplane/x }\n  crm:\n    image: ${CRM_IMAGE:-twentycrm/twenty:v3}\nvolumes:\n  cinatra-twenty-db: {}\n  plane: # data\n';
    expect(composeNames(text)).toEqual(["twenty-db", "api", "crm", "cinatra-twenty-db", "plane"]);
    expect(demoImages(composeImages(text))).toEqual(["twentycrm/twenty:v2", "makeplane/x", "twentycrm/twenty:v3"]);
  });

  // `scripts/dev-services.mjs` reads the compose file of a connector in the same way.
  it.each([
    ["one shared part", "x-a: &a\n  profiles: [twenty]\n  image: twentycrm/twenty:v3\n  container_name: twenty-1\nservices:\n  app:\n    <<: *a\n"],
    ["a list of shared parts", "x-a: &a { profiles: [twenty], container_name: twenty-1 }\nx-b: &b { image: twentycrm/twenty:v3 }\nservices:\n  app:\n    <<: [*a, *b]\n"],
    ["a shared part of a shared part", "x-a: &a { profiles: [twenty], image: twentycrm/twenty:v3 }\nx-b: &b\n  <<: *a\n  container_name: twenty-1\nservices:\n  app:\n    <<: *b\n"],
    ["a shared list of services", "x-a: &a\n  app: { profiles: [twenty], image: twentycrm/twenty:v3, container_name: twenty-1 }\nservices:\n  <<: *a\n"],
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

  // The ways in which the compose files of this repository write a variable, and `${X-a}`.
  it.each([
    ["a default", "${DEMO:-twenty}", "twenty"],
    ["a default for an unset variable only", "${DEMO-twenty}", "twenty"],
    ["a default inside a text", "cinatra-${DEMO:-twenty}-1", "cinatra-twenty-1"],
    ["a default of a default", "${DEMO:-${OTHER:-twenty}}", "twenty"],
    ["an empty default", "${DEMO:-}", ""],
    ["no default", "${TWENTY}", ""],
    ["a required variable with its message", "${DEMO:?set the twenty profile}", ""],
    ["an escaped sign", "$${DEMO:-twenty}", "$${DEMO:-twenty}"],
  ])("a value is compared as compose reads it: %s", (_form, written, read) => {
    const text = `services:\n  a:\n    profiles: ["${written}"]\n    image: "${written}"\n    container_name: "${written}"\nvolumes:\n  b:\n    name: "${written}"\n`;
    expect(composeProfiles(text)).toEqual([read]);
    expect(composeImages(text)).toEqual([read]);
    expect(composeNames(text)).toEqual(["a", "b", read, read]);
  });

  it("the setup starts and awaits neither of them itself", () => {
    const setup = readFileSync(path.join(REPO_ROOT, "scripts", "setup.sh"), "utf8");
    expect(shellCommands(setup)).toMatch(/^\s*node .*scripts\/dev-services\.mjs/m);
    const names = startedAndAwaited(setup);
    expect(names).toEqual(expect.arrayContaining(["wordpress", "drupal"]));
    expect(names.filter((name) => ["plane", "twenty"].includes(name))).toEqual([]);
  });

  it("the profiles are read from the commands and the lists, by whole name", () => {
    expect(composeProfiles('services:\n  a:\n    profiles: ["x", "twenty"]\n  b:\n    profiles:\n      - plane\n  c: {}\n')).toEqual(["x", "twenty", "plane"]);
    expect(startedAndAwaited('# up --profile twenty\nup -d # --profile twenty\ninfo "no --profile twenty here"\n')).toEqual([]);
    expect(startedAndAwaited("up --profile twenty-other -d\n")).toEqual(["twenty-other"]);
    expect(startedAndAwaited('up \\\n  --profile a \\\n  --profile=twenty -d\nARGS="--profile plane"\n')).toEqual(["a", "twenty", "plane"]);
    expect(startedAndAwaited('COMPOSE_PROFILES=a,twenty up\nwait_for_app "Twenty" "http://localhost" 300\n')).toEqual(["a", "twenty", "twenty"]);
  });

  it.each([
    ["in single quotes", "echo 'Removed --profile twenty'\n"],
    ["in several parts", "printf '%s\\n' \"up --profile twenty\" 'or --profile plane' >&2\n"],
    ["behind its target", 'echo >&2 "Removed --profile twenty"\n>&2 echo "or --profile plane"\n'],
    ["without quotes", "echo removed --profile twenty\n"],
    ["after a condition", "if true; then warn 'no --profile twenty'; fi\n"],
    ["as a block of text", "cat <<'EOF'\nIt's up --profile twenty no more\nEOF\n"],
  ])("a message starts nothing: %s", (_form, message) => {
    expect(startedAndAwaited(`${message}up --profile a\n`)).toEqual(["a"]);
  });

  it.each([
    ["behind a message", "echo 'Up' && docker compose --profile twenty up\n"],
    ["inside a message", 'info "Started: $(docker compose --profile twenty up -d)"\n'],
    ["in text handed back", 'docker compose $([ "$DEMO" = 1 ] && echo "--profile twenty") up -d\n'],
    ["added to a list", 'COMPOSE_PROFILES="${COMPOSE_PROFILES:-},twenty" docker compose up\n'],
    ["added behind a condition", 'COMPOSE_PROFILES="${COMPOSE_PROFILES:+$COMPOSE_PROFILES,}twenty" docker compose up\n'],
    ["as the default of a list", 'export COMPOSE_PROFILES="${COMPOSE_PROFILES:-twenty}"\n'],
    ["in a line written to a file", "printf 'COMPOSE_PROFILES=twenty\\n' >> .env\n"],
    ["in a line given to another command", "echo 'COMPOSE_PROFILES=twenty' | tee -a .env\n"],
    ["in a block written to a file", "cat > .env <<'EOF'\nCOMPOSE_PROFILES=twenty\nEOF\n"],
    ["behind a written line break", "printf '\\nCOMPOSE_PROFILES=twenty\\n' >> .env\n"],
    ["behind a comment in the same text", "printf '\\n# The demo apps.\\nCOMPOSE_PROFILES=%s\\n' \"twenty\" >> .env\n"],
    ["behind a written tab", "printf '\\tCOMPOSE_PROFILES=%s\\n' twenty >> .env\n"],
    ["as the second value of a text", "printf 'A=%s\\nCOMPOSE_PROFILES=%s\\n' \"$A\" 'twenty' >> .env\n"],
    ["as a whole line that a text takes in", "printf '%s\\n' 'COMPOSE_PROFILES=twenty' >> .env\n"],
    ["in a line that replaces another", 'sed -i "s|^COMPOSE_PROFILES=.*|COMPOSE_PROFILES=twenty|" .env\n'],
    ["behind a quoted list", 'COMPOSE_PROFILES="$COMPOSE_PROFILES",twenty docker compose up\n'],
    ["as the default of a profile", 'docker compose --profile "${DEMO:-twenty}" up -d\n'],
    ["as the default of an unset profile", 'docker compose --profile "${DEMO-twenty}" up -d\n'],
    ["as one of two profiles handed back", 'docker compose --profile "$([ "$DEMO" = 1 ] && echo twenty || echo -n)" up -d\n'],
    ["as the other of two profiles handed back", 'docker compose --profile=$([ "$DEMO" = 1 ] && echo "" || printf "%s" twenty) up -d\n'],
    ["handed back behind another command", 'docker compose --profile "$([ "$(uname)" = Linux ] && echo twenty)" up -d\n'],
    ["handed back by an if", 'docker compose --profile "$(if [ "$DEMO" = 1 ]; then echo twenty; fi)" up -d\n'],
    ["handed back into a list", 'COMPOSE_PROFILES="$COMPOSE_PROFILES,$([ "$DEMO" = 1 ] && echo twenty)" docker compose up\n'],
    ["handed back as the app to wait for", 'wait_for_app "$([ "$DEMO" = 1 ] && echo Twenty)" "http://localhost" 300\n'],
    ["handed back as the default of a variable", 'docker compose --profile "$(echo "${DEMO:-twenty}")" up -d\n'],
    ["handed back as the default of an unset variable", 'docker compose --profile "$(echo "${DEMO-twenty}")" up -d\n'],
    ["handed back through another command", "docker compose --profile \"$(printf '%s' \"${DEMO:-twenty}\" | tr '[:upper:]' '[:lower:]')\" up -d\n"],
    ["handed back into a line that is written", "printf '\\nCOMPOSE_PROFILES=%s\\n' \"$([ \"$DEMO\" = 1 ] && echo twenty)\" >> .env\n"],
    ["handed back into a written line without quotes", "printf 'COMPOSE_PROFILES=%s\\n' $([ \"$DEMO\" = 1 ] && echo twenty) >> .env\n"],
    ["inside a message, behind another command", 'info "Started: $(docker compose -f $(ls compose.yml) --profile twenty up -d)"\n'],
    ["below a written comment", "printf '%s\\n' '# The demo apps.' 'COMPOSE_PROFILES=twenty' >> .env\n"],
  ])("a start next to a message is still read: %s", (_form, line) => {
    expect(startedAndAwaited(line).filter((name) => /^[a-z]+$/.test(name))).toEqual(["twenty"]);
  });

  it.each([
    ["written by printf", "printf '\\n# COMPOSE_PROFILES=twenty\\n' >> .env\n"],
    ["written by printf without a space", "printf '\\n#COMPOSE_PROFILES=%s\\n' twenty >> .env\n"],
    ["on the first line that is written", "printf '# COMPOSE_PROFILES=twenty\\nA=1\\n' >> .env\n"],
    ["behind a value", "printf 'A=1 # not COMPOSE_PROFILES=twenty\\n' >> .env\n"],
    ["written by echo", "echo '# COMPOSE_PROFILES=twenty' >> .env\n"],
    ["given to another command", "echo '# COMPOSE_PROFILES=twenty' | tee -a .env\n"],
    ["in a block written to a file", "cat > .env <<'EOF'\n# COMPOSE_PROFILES=twenty\nEOF\n"],
    ["that takes the place of a line", "sed -i 's|^COMPOSE_PROFILES=.*|# COMPOSE_PROFILES=twenty|' .env\n"],
  ])("a comment that is written to a file starts nothing: %s", (_form, line) => {
    expect(startedAndAwaited(line)).not.toContain("twenty");
  });

  it("a word that a condition only compares is no profile", () => {
    expect(startedAndAwaited('docker compose --profile "$([ "$DEMO" = twenty ] && echo a || echo b)" up\n')).toEqual(["a", "b"]);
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
