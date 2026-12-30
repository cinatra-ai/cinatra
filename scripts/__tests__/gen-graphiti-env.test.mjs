/**
 * cinatra#2582 — the key the app has actually reaches the indexer's container,
 * and NEVER a disk.
 *
 * THE FIRST DEFECT. The compose service used to receive
 * `LLM__PROVIDERS__OPENAI__API_KEY: ${OPENAI_API_KEY:-}`, which interpolates
 * from the SHELL env. The app's OpenAI key lives in the app database, so that
 * resolved to the empty string on every normal install: the indexer logged "No
 * LLM client configured", and because extraction runs BEFORE the graph write,
 * every episode was accepted and dropped. Nothing said so.
 *
 * THE SECOND DEFECT, which the first fix created. The generator resolved the
 * key and WROTE IT IN CLEAR to `docker/graphiti/.graphiti.env` for `env_file:`
 * to read. A decrypted credential then lived in the checkout with a lifetime
 * nobody managed: it survived `docker compose down`, `make clean`, a branch
 * switch and a lane teardown, and being gitignored it was invisible to every
 * gate. These tests are what stop that road being taken again.
 *
 * So the assertion that matters has MOVED, not weakened. It used to be "the
 * resolved key lands in the file the container reads". It is now BOTH halves of
 * a stronger claim: the key lands in the ENVIRONMENT of the compose command
 * that creates the container, AND no file anywhere carries it. Nothing about
 * the writer or the exec decision is mocked — the real code runs, against a
 * temp directory and an injected runner that records what it was handed.
 *
 * Also pinned: a keyless run WARNS instead of silently handing over "", a run
 * that cannot ASK does not recreate a container that may be running on a good
 * key (the cold-bring-up case, moved from the file to the container), the
 * generator refuses to write anything key-shaped or anything at all under
 * `docker/`, and it deletes a pre-existing plaintext file and says that it did.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAlias, isCollection, isMap, isPair, isSeq, parse, parseDocument } from "yaml";

import {
  GRAPHITI_ALL_KEY_NAMES,
  GRAPHITI_ANTHROPIC_KEY_NAME,
  GRAPHITI_GENERATED_NAMES,
  GRAPHITI_KEY_NAMES,
  GRAPHITI_NO_LLM_SENTINEL,
  HOSTED_LLM_API_URL,
  LOCAL_EMBEDDER_API_URL,
  LOCAL_EMBEDDER_DIMENSIONS,
  LOCAL_EMBEDDER_MODEL,
  LOCAL_EMBEDDER_PLACEHOLDER_KEY,
  assertNoKeyShapedValue,
  assertNoMaterializedKey,
  assertWritablePath,
  indexerStartCommand,
  buildGraphitiEnv,
  carriesMaterializedKey,
  composeChildEnv,
  composeVariableName,
  composeOverrideText,
  parseArgs,
  parseDotenv,
  serializeDotenv,
  sweepLegacyEnvFiles,
  generateGraphitiEnv,
} from "../gen-graphiti-env.mjs";
import { containsKeyShapedValue } from "../lib/key-shaped-values.mjs";

/** The checkout root, for the tests that read the real tree. */
const CHECKOUT_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");

// Obviously fake, and shaped like nothing real.
const FAKE_KEY = "sk-fake-not-a-real-key-2582";
// Obviously fake, and shaped like nothing real. Distinct from FAKE_KEY so a test
// can prove the Anthropic credential never lands on an OpenAI-shaped variable.
const FAKE_ANTHROPIC_KEY = "sk-ant-fake-not-a-real-key-2591";

let dir;
/** The sweep target: a stand-in for docker/graphiti/, inside the temp tree. */
let sweepDir;
/** A path OUTSIDE any docker/ directory, for the opt-in template writer. */
let templatePath;
const logs = [];
const warns = [];

/** Records every exec the generator asks for, WITHOUT running one. What it was
 *  handed is the whole assertion, so this captures the argv and the env. */
let runs;
const recordRun = (command, args, env, input) => {
  runs.push({ command, args, env, input });
  return 0;
};

const sink = {
  log: (msg) => logs.push(String(msg)),
  warn: (msg) => warns.push(String(msg)),
};

/** The generator, driven with the temp fixture wired in. */
const generate = (options) =>
  generateGraphitiEnv({ sweepDir, run: recordRun, baseEnv: {}, ...sink, ...options });

/** The provider settings a child environment holds for the container, by the
 *  container's own names: what stands under the names the generated file reads. */
const settingsIn = (childEnv) =>
  Object.fromEntries(
    GRAPHITI_GENERATED_NAMES.filter((name) => composeVariableName(name) in childEnv).map((name) => [
      name,
      childEnv[composeVariableName(name)],
    ]),
  );

/** The file the generator writes to compose's standard input. */
const GENERATOR_FILE = "-";

/** The two commands the generator builds, by the script that asks for each. */
const BUILT = {
  "kg:up": [
    "development",
    ["docker", "compose", "-f", "docker-compose.yml", "-f", "docker-compose.dev.yml", "-f", "-", "up", "-d", "graphiti"],
  ],
  "kg:up:prod": ["production", ["docker", "compose", "-f", "docker-compose.yml", "-f", "-", "up", "-d", "graphiti"]],
};

/** The text of a compose file of the checkout. */
const composeText = (file) => readFileSync(path.join(CHECKOUT_ROOT, file), "utf8");

/** The file names compose reads, `compose.yaml` and its override included. */
const COMPOSE_FILE = /^(docker-)?compose[^/]*\.ya?ml$/;

/** A `$` that compose fills in; `$$` is a written dollar. */
const VARIABLE = /(?<!\$)(\$\$)*\$(?!\$)/;

/** The settings of the graphiti service that these tests read. */
const READ_SETTINGS = ["environment", "env_file", "volumes", "command", "entrypoint", "extends", "configs", "secrets"];

/** The tags of compose (`!reset`, `!override`) on the way to those settings and
 *  in them, through aliases and merge keys. A tag anywhere else changes none. */
function tagsOnReadSettings(document) {
  const found = [];
  const look = (written) => {
    const node = isAlias(written) ? written.resolve(document) : written;
    if (node?.tag && !node.tag.startsWith("tag:yaml.org,2002:")) found.push(`the tag ${node.tag}`);
    return node;
  };
  const within = (node) => {
    const seen = look(node);
    if (isCollection(seen)) for (const item of seen.items) within(isPair(item) ? item.value : item);
  };
  /** The values a mapping gives `name`, its own and merged ones. */
  const under = (node, name) => {
    const map = look(node);
    if (!isMap(map)) return [];
    return map.items.flatMap(({ key, value }) => {
      const written = key?.value?.description ?? key?.value;
      if (written === name) return [value];
      if (written !== "<<") return [];
      const source = look(value);
      return (isSeq(source) ? source.items : [value]).flatMap((merged) => under(merged, name));
    });
  };
  const services = under(document.contents, "services").flatMap((node) => under(node, "graphiti"));
  for (const service of services) {
    look(service);
    for (const name of READ_SETTINGS) under(service, name).forEach(within);
  }
  return found;
}

/** A compose file as compose reads it: comments, anchors, aliases and merge keys
 *  resolved. A parse error is a problem, and so is a tag the parser does not
 *  resolve where these tests read. A whole number is kept apart from `384.0`. */
function readCompose(text) {
  const document = parseDocument(text, { merge: true, intAsBigInt: true });
  return {
    problems: [...document.errors.map((error) => error.message), ...tagsOnReadSettings(document)],
    file: document.toJS({ maxAliasCount: -1 }) ?? {},
  };
}

/** `environment:` in its map or list form, as pairs. null is an entry without a
 *  value, which compose fills from the shell. */
function environmentOf(service) {
  const written = service.environment ?? {};
  if (Array.isArray(written)) {
    return written.map((entry) => {
      const [name, ...value] = entry.split("=");
      return [name, value.length ? value.join("=") : null];
    });
  }
  return Object.entries(written).map(([name, value]) => [name, typeof value === "bigint" ? String(value) : value]);
}

/** Nested settings use double underscores between path segments. */
function settingNames(section) {
  return Object.entries(section).flatMap(([key, value]) => {
    const name = key.toUpperCase();
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? settingNames(value).map((child) => `${name}__${child}`)
      : [name];
  });
}

const { llm, embedder } = parse(composeText("docker/graphiti/config.yaml"), { merge: true });
const providerSections = { llm, embedder };
const PROVIDER_PREFIXES = Object.keys(providerSections).map((section) => `${section.toUpperCase()}__`);

/** Every provider setting: what the generated file writes, and what our
 *  configuration names in its two provider sections. */
let providerNames;
function isProviderSetting(name) {
  providerNames ??= new Set([
    ...environmentOf(readCompose(composeOverrideText()).file.services.graphiti).map(([written]) => written),
    ...settingNames(providerSections),
  ]);
  return providerNames.has(name) || PROVIDER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** A volume in its short or long form. */
function mountOf(volume) {
  if (typeof volume !== "string") {
    return { source: volume.source, target: volume.target, readOnly: volume.read_only === true };
  }
  // A colon inside `${…}` separates nothing.
  const [source, target, mode = ""] = volume.match(/(?:\$\{[^}]*\}|[^:])+/g) ?? [];
  return { source, target: target ?? source, readOnly: mode.split(",").includes("ro") };
}

/** The graphiti service of these files as compose merges them: provider settings
 *  by name and mounts by target, a later file winning. */
function graphiti(...texts) {
  const services = texts.map((text) => {
    const { problems, file } = readCompose(text);
    expect(problems).toEqual([]);
    return file.services?.graphiti ?? {};
  });
  const settings = services.flatMap(environmentOf).filter(([name]) => isProviderSetting(name));
  const mounts = services.flatMap((service) => (service.volumes ?? []).map(mountOf));
  return {
    settings: Object.fromEntries(settings),
    mounts: Object.fromEntries(mounts.map((mount) => [mount.target, mount])),
    command: services.reduce((command, service) => service.command ?? command, undefined),
    environment: Object.fromEntries(services.flatMap(environmentOf)),
  };
}

function commandWords(command) {
  if (Array.isArray(command)) return command;
  const words = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (!quote && /\s/.test(char)) {
      if (started) words.push(word);
      word = "";
      started = false;
      continue;
    }
    started = true;
    if (char === quote) {
      quote = "";
    } else if (!quote && (char === "'" || char === '"')) {
      quote = char;
    } else if (char === "\\" && quote !== "'") {
      if (++i === command.length) throw new Error("Missing escaped character");
      word += command[i];
    } else {
      word += char;
    }
  }
  if (quote) throw new Error("Unclosed quote");
  if (started) words.push(word);
  return words;
}

/** The words of a volume, a command or an entrypoint, in any of their forms. */
const wordsOf = (written) =>
  (typeof written === "object" && written !== null ? Object.values(written) : [written]).filter(
    (word) => typeof word === "string",
  );

/** Where the server is told to read our configuration. */
const CONFIGURATION = "/app/mcp/config/cinatra.yaml";

/** Whether a mount target with a variable can be the configuration's place: with
 *  the default of each variable, or with any value where it has no plain one. */
function canCoverConfiguration(target) {
  if (!VARIABLE.test(target)) return false;
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = target.split(/(\$\{[^{}]*\}|\$[A-Za-z_]\w*)/);
  // What is left of a nested variable.
  if (parts.some((part, i) => i % 2 === 0 && VARIABLE.test(part))) return true;
  const pattern = parts.map((part, i) => {
    if (i % 2 === 0) return literal(part);
    const preset = part.match(/^\$\{\w+:?-(.*)\}$/);
    return preset ? literal(preset[1]) : ".*";
  });
  return new RegExp(`^${pattern.join("")}$`).test(CONFIGURATION);
}

const ENV_FILE = /\.env(\.|$)/;

/** What one compose file, for itself, could let into the indexer. */
function providerFaults(text) {
  const { problems, file } = readCompose(text);
  const service = file.services?.graphiti ?? {};
  const faults = [...problems];
  if (file.include !== undefined) faults.push("include");
  for (const key of ["env_file", "extends"]) if (service[key] !== undefined) faults.push(key);
  if ([service.command, service.entrypoint].flatMap(wordsOf).some((word) => VARIABLE.test(word))) {
    faults.push("a variable in the command");
  }
  // An env file carries keys, mounted as well as read; a variable can name one
  // as the source. The place of a fixed source matters only where it can cover our
  // configuration.
  for (const volume of service.volumes ?? []) {
    const { source = "", target = "" } = mountOf(volume);
    if (canCoverConfiguration(target)) faults.push("a variable that can cover the configuration");
    if (VARIABLE.test(source)) faults.push("a variable as the source of a mount");
    if (ENV_FILE.test(path.basename(source))) faults.push("a mount of an env file");
  }
  // A config or secret is a file in the container too.
  for (const kind of ["configs", "secrets"]) {
    for (const entry of service[kind] ?? []) {
      const defined = file[kind]?.[entry.source ?? entry] ?? {};
      if (defined.environment !== undefined || ENV_FILE.test(path.basename(defined.file ?? ""))) {
        faults.push(`${kind} from an env file or the shell`);
      }
    }
  }
  for (const [name, value] of environmentOf(service)) {
    if (!isProviderSetting(name)) continue;
    if (value === null) faults.push(`${name} is taken from the shell`);
    else if (wordsOf([name, value]).some((word) => VARIABLE.test(word))) faults.push(`${name} reads a variable`);
  }
  return faults;
}

/** What the container gets under the generated names from these file texts when
 *  compose holds `variables`. `:?` refuses a variable that is not set. Another
 *  provider setting may stand in a file; `providerFaults` refuses it a variable. */
function containerSettings(texts, variables = {}) {
  const fill = (text) =>
    text.replace(/\$\{([A-Za-z0-9_]+)(?::([-?])([^}]*))?\}/g, (_, variable, operator, rest) => {
      if (variables[variable]) return variables[variable];
      if (operator === "?") throw new Error(`compose refuses: ${variable} is not set`);
      return rest ?? "";
    });
  // An entry without a value that no variable fills is not set at all.
  return Object.fromEntries(
    Object.entries(graphiti(...texts).settings).flatMap(([name, text]) => {
      if (!GRAPHITI_GENERATED_NAMES.includes(name)) return [];
      if (text === null) return name in variables ? [[name, variables[name]]] : [];
      return [[name, typeof text === "string" ? fill(text) : text]];
    }),
  );
}

/** What the container of the last recorded exec gets: the files of its command,
 *  `-` being what was written to its standard input, read with its environment.
 *  Every generated setting has to come from that input, the last file. */
function received() {
  const { args, env, input } = runs.at(-1);
  const files = args.flatMap((arg, i) => (arg === "-f" ? [args[i + 1]] : []));
  expect(files.at(-1), "the last file of the command").toBe(GENERATOR_FILE);
  expect(input, "the standard input of the command").toBeDefined();
  const supplied = Object.keys(graphiti(input).settings);
  expect(
    GRAPHITI_GENERATED_NAMES.filter((name) => !supplied.includes(name)),
    "settings the standard input does not supply",
  ).toEqual([]);
  return containerSettings(
    files.map((file) => (file === GENERATOR_FILE ? input : composeText(file))),
    env,
  );
}

/** What every start but the generator's gives the container: the keyless arm,
 *  and the sentinel in the two key settings that arm does not emit. */
const KEYLESS = {
  OPENAI_API_KEY: GRAPHITI_NO_LLM_SENTINEL,
  [GRAPHITI_ANTHROPIC_KEY_NAME]: GRAPHITI_NO_LLM_SENTINEL,
  ...buildGraphitiEnv(null).env,
};

/** Every file under the temp tree, as `path -> contents`. The "no file carries
 *  the key" assertion is over the WHOLE tree, not a path we remembered to look
 *  at: a writer that moved its output would otherwise pass. */
function treeContents(root = dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[path.relative(root, full)] = readFileSync(full, "utf8");
    }
  };
  walk(root);
  return out;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "graphiti-env-"));
  sweepDir = path.join(dir, "graphiti");
  templatePath = path.join(dir, "inspect", ".graphiti.env");
  mkdirSync(sweepDir, { recursive: true });
  logs.length = 0;
  warns.length = 0;
  runs = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("buildGraphitiEnv (pure)", () => {
  it("carries ONE resolved key under both names extraction reads", () => {
    const { env, hasKey } = buildGraphitiEnv(FAKE_KEY);
    expect(hasKey).toBe(true);
    for (const name of GRAPHITI_KEY_NAMES) expect(env[name]).toBe(FAKE_KEY);
    // config.yaml defaults the LLM base URL to the no-egress local address.
    expect(env.LLM__PROVIDERS__OPENAI__API_URL).toBe(HOSTED_LLM_API_URL);
    // The ONLY values in the file are the resolved key plus non-secret
    // selection metadata — never a second credential.
    const secretish = Object.entries(env).filter(([, v]) => v === FAKE_KEY).map(([k]) => k);
    expect(secretish.sort()).toEqual([...GRAPHITI_KEY_NAMES].sort());
  });

  // An indexer without a key already writes vectors, and one stored vector of
  // another width makes Neo4j refuse every search. So the embedder must not
  // depend on the key: it may be added, exchanged or removed at any time.
  it("names the same embedder and width for no key, an Anthropic key and an OpenAI key", () => {
    const embedderOf = ({ env, embedder }) => ({
      embedder,
      settings: Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("EMBEDDER__"))),
    });
    const local = {
      embedder: "local",
      settings: {
        EMBEDDER__PROVIDER: "openai",
        EMBEDDER__MODEL: LOCAL_EMBEDDER_MODEL,
        EMBEDDER__DIMENSIONS: LOCAL_EMBEDDER_DIMENSIONS,
        EMBEDDER__PROVIDERS__OPENAI__API_URL: LOCAL_EMBEDDER_API_URL,
        EMBEDDER__PROVIDERS__OPENAI__API_KEY: LOCAL_EMBEDDER_PLACEHOLDER_KEY,
      },
    };
    expect(embedderOf(buildGraphitiEnv(""))).toEqual(local);
    expect(embedderOf(buildGraphitiEnv(FAKE_ANTHROPIC_KEY, "anthropic"))).toEqual(local);
    expect(embedderOf(buildGraphitiEnv(FAKE_KEY, "openai"))).toEqual(local);
  });

  // cinatra#2591 deliverable 2 — MULTI-PROVIDER EXTRACTION.
  it("runs extraction on ANTHROPIC and ranks on the LOCAL floor", () => {
    const { env, hasKey, embedder } = buildGraphitiEnv(FAKE_ANTHROPIC_KEY, "anthropic");
    expect(hasKey).toBe(true);
    expect(env.LLM__PROVIDER).toBe("anthropic");
    expect(env[GRAPHITI_ANTHROPIC_KEY_NAME]).toBe(FAKE_ANTHROPIC_KEY);

    // Anthropic publishes NO embeddings API, so an Anthropic install MUST rank
    // on the local floor — that is the whole reason the floor exists. If this
    // ever reads "openai" with a hosted URL, the install needs a second vendor
    // and the deliverable is broken.
    expect(embedder).toBe("local");
    expect(env.EMBEDDER__PROVIDERS__OPENAI__API_URL).toBe(LOCAL_EMBEDDER_API_URL);
    expect(env.EMBEDDER__DIMENSIONS).toBe(LOCAL_EMBEDDER_DIMENSIONS);
  });

  it("never writes the Anthropic key onto an OpenAI-shaped variable", () => {
    const { env } = buildGraphitiEnv(FAKE_ANTHROPIC_KEY, "anthropic");
    // graphiti_core reads the bare OPENAI_API_KEY at init and the embedder's
    // OpenAI-shaped client reads the other two. On this arm they all address the
    // LOCAL floor, so the Anthropic credential must appear on EXACTLY one
    // variable — anything else would put it on a wire it has no business on.
    for (const name of GRAPHITI_KEY_NAMES) {
      expect(env[name]).not.toBe(FAKE_ANTHROPIC_KEY);
    }
    expect(env.OPENAI_API_KEY).toBe(LOCAL_EMBEDDER_PLACEHOLDER_KEY);
    const carrying = Object.entries(env)
      .filter(([, v]) => v === FAKE_ANTHROPIC_KEY)
      .map(([k]) => k);
    expect(carrying).toEqual([GRAPHITI_ANTHROPIC_KEY_NAME]);
  });

  it("keeps an Anthropic file readable as KEYED by the cold-start guard", () => {
    // The clobber guard scans for a materialized credential. An Anthropic file
    // carries none of the three OpenAI names, so a guard that scanned only those
    // would call it keyless and rewrite a real key away on a cold bring-up.
    //
    // Written out by hand rather than round-tripped through buildGraphitiEnv, so
    // this asserts the GUARD and not the writer: the file below is what an
    // Anthropic install materializes, and the pre-#2591 guard reads it as empty.
    const anthropicFile = [
      `${GRAPHITI_ANTHROPIC_KEY_NAME}=${FAKE_ANTHROPIC_KEY}`,
      `OPENAI_API_KEY=${LOCAL_EMBEDDER_PLACEHOLDER_KEY}`,
      `EMBEDDER__PROVIDERS__OPENAI__API_KEY=${LOCAL_EMBEDDER_PLACEHOLDER_KEY}`,
    ].join("\n");
    expect(carriesMaterializedKey(anthropicFile)).toBe(true);
  });

  it("writes NO credential for a blank key — and still boots the indexer", () => {
    // Never an empty VALUE: `KEY=` is exactly the silent behaviour this
    // generator exists to end, and it is what the old compose interpolation did.
    //
    // But "no key" can no longer mean "no file content" (cinatra#2591). Measured
    // against the replacement server: `llm.provider = openai` with a null key
    // makes CrossEncoderFactory construct AsyncOpenAI(api_key=None), which
    // raises and takes the whole server down at startup. A keyless install must
    // not have a crash-looping indexer, so the file carries a NAMED SENTINEL for
    // the LLM key and points the embedder at the local floor.
    for (const blank of [null, undefined, "", "   "]) {
      const { env, hasKey, embedder } = buildGraphitiEnv(blank);
      expect(hasKey).toBe(false);
      expect(embedder).toBe("local");
      // No real credential, and no empty value either.
      expect(env.LLM__PROVIDERS__OPENAI__API_KEY).toBe(GRAPHITI_NO_LLM_SENTINEL);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(Object.values(env).every((v) => typeof v === "string" && v.trim() !== "")).toBe(true);
      // The embedder is the LOCAL service, with the width its baked model emits.
      expect(env.EMBEDDER__PROVIDERS__OPENAI__API_URL).toBe(LOCAL_EMBEDDER_API_URL);
      expect(env.EMBEDDER__PROVIDERS__OPENAI__API_KEY).toBe(LOCAL_EMBEDDER_PLACEHOLDER_KEY);
      expect(env.EMBEDDER__DIMENSIONS).toBe(LOCAL_EMBEDDER_DIMENSIONS);
    }
  });

  it("does not let the sentinel or the local placeholder read as a materialized key", () => {
    // The cold-start guard asks "is a key already materialized?" to decide
    // preserve-vs-rewrite. If either non-credential answered yes, a keyless file
    // would be preserved forever and a key the operator later configured would
    // never reach the container.
    expect(carriesMaterializedKey(serializeDotenv(buildGraphitiEnv(null).env))).toBe(false);
    expect(carriesMaterializedKey(serializeDotenv(buildGraphitiEnv(FAKE_KEY).env))).toBe(true);
  });

  it("trims surrounding whitespace so a stray newline cannot break auth", () => {
    expect(buildGraphitiEnv(` ${FAKE_KEY}\n`).env.OPENAI_API_KEY).toBe(FAKE_KEY);
  });

  it("REFUSES a key with an embedded control character rather than writing it", () => {
    // dotenv is line-oriented: an embedded newline truncates the credential or
    // injects an extra container variable. Refusing degrades to the honest
    // keyless state instead of writing half a key.
    for (const hostile of [
      `sk-fake\nINJECTED=1`,
      `sk-fake\rmore`,
      `sk-fake\u0007tail`,
    ]) {
      const built = buildGraphitiEnv(hostile);
      expect(built.hasKey).toBe(false);
      expect(built.rejected).toBe("control-character");
      // Degrades to the SAME keyless shape as "no key at all": the boot sentinel
      // and the local embedder, and no fragment of the hostile value anywhere.
      expect(built.env.LLM__PROVIDERS__OPENAI__API_KEY).toBe(GRAPHITI_NO_LLM_SENTINEL);
      expect(Object.values(built.env).join("\n")).not.toContain("INJECTED");
      expect(Object.values(built.env).join("\n")).not.toContain("sk-fake");
    }
  });

  it("round-trips through the dotenv serializer the compose parser reads", () => {
    const { env } = buildGraphitiEnv(FAKE_KEY);
    expect(parseDotenv(serializeDotenv(env))).toMatchObject(env);
  });

  it("never emits an EMPTY value on any line, keyed or keyless", () => {
    // The invariant that actually matters: `KEY=` (empty) is what silently
    // disabled extraction. Every line the generator writes has a value.
    for (const built of [buildGraphitiEnv(null), buildGraphitiEnv(FAKE_KEY)]) {
      expect(serializeDotenv(built.env)).not.toMatch(/^[A-Z0-9_]+=\s*$/m);
    }
  });
});

describe("the generated names are the whole set", () => {
  // GRAPHITI_GENERATED_NAMES is what docker-compose.yml declares and what the
  // child environment SCRUBS before setting its own. A variable added to an arm
  // and not to this list would be declared nowhere and scrubbed from nothing —
  // it would silently keep whatever the invoking shell happened to export.
  it("is exactly the union of every arm's variables", () => {
    const union = new Set([
      ...Object.keys(buildGraphitiEnv("").env),
      ...Object.keys(buildGraphitiEnv(FAKE_KEY).env),
      ...Object.keys(buildGraphitiEnv(FAKE_ANTHROPIC_KEY, "anthropic").env),
    ]);
    expect([...GRAPHITI_GENERATED_NAMES].sort()).toEqual([...union].sort());
  });

  it("covers every variable that can carry a credential", () => {
    for (const name of GRAPHITI_ALL_KEY_NAMES) {
      expect(GRAPHITI_GENERATED_NAMES, name).toContain(name);
    }
  });
});

describe("the child environment handed to compose", () => {
  it("carries the resolved key under both names extraction reads", () => {
    const { env } = buildGraphitiEnv(FAKE_KEY);
    const child = composeChildEnv(env, { PATH: "/usr/bin" });
    for (const name of GRAPHITI_KEY_NAMES) expect(settingsIn(child)[name]).toBe(FAKE_KEY);
    // The rest of the invoking environment travels through untouched: this is
    // the environment `docker compose` itself runs in, and it needs PATH,
    // COMPOSE_PROJECT_NAME and the port plan the shared scoping step exported.
    expect(child.PATH).toBe("/usr/bin");
  });

  it("SCRUBS an inherited value on every generated name", () => {
    const inherited = Object.fromEntries(
      GRAPHITI_GENERATED_NAMES.map((name) => [composeVariableName(name), `inherited-${name}`]),
    );
    const { env } = buildGraphitiEnv(null);
    const child = composeChildEnv(env, { ...inherited, PATH: "/x" });
    // Every name is set, so none is left for the project's `.env` file.
    expect(settingsIn(child)).toEqual({
      ...env,
      OPENAI_API_KEY: GRAPHITI_NO_LLM_SENTINEL,
      [GRAPHITI_ANTHROPIC_KEY_NAME]: GRAPHITI_NO_LLM_SENTINEL,
    });
    expect(child.PATH).toBe("/x");
  });
});

describe("the materialization seam", () => {
  it("hands the resolved key to the compose command and writes NO file", async () => {
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: FAKE_KEY,
        reason: "resolved from the app's stored OpenAI provider configuration",
      }),
    });

    expect(result).toMatchObject({ state: "configured", ran: true, wrote: false, status: 0 });
    // The key reached the container's environment, under every name the image
    // reads — the claim the old file-write test made, now made about the road
    // the container actually gets its configuration from.
    expect(runs).toHaveLength(1);
    expect(received()).toEqual({ ...KEYLESS, ...buildGraphitiEnv(FAKE_KEY).env });
    // …and NOTHING on disk carries it. Asserted over the whole temp tree.
    expect(treeContents()).toEqual({});
    expect(logs.join("\n")).toContain("knowledge-graph provider key CONFIGURED");
  });

  it("never puts the key in an ARGV", async () => {
    // An argv is world-readable in `ps` for the life of the process; an
    // environment is not. `-e NAME` (not `-e NAME=value`) is the same rule the
    // works-after proof tier follows.
    await generate({
      start: "production",
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
    });
    expect(JSON.stringify(runs[0].args)).not.toContain(FAKE_KEY);
    expect(runs[0].command).not.toContain(FAKE_KEY);
  });

  it("never writes the key into a log line", async () => {
    await generate({
      start: "production",
      resolveKey: async () => ({ key: FAKE_KEY, reason: "resolved from the stored config" }),
    });
    expect([...logs, ...warns].join("\n")).not.toContain(FAKE_KEY);
  });

  it("propagates the compose command's exit status", async () => {
    // This script stands in for `docker compose` inside an `&&` chain, so a
    // failed bring-up has to stop that chain rather than reporting success.
    const result = await generate({
      start: "production",
      run: () => 17,
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
    });
    expect(result.status).toBe(17);
  });

  it("WARNS an honest keyless state instead of handing over empty values", async () => {
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: null,
        reason: "no OpenAI provider key is configured in the app and OPENAI_API_KEY is unset",
      }),
    });

    expect(result).toMatchObject({ state: "absent", embedder: "local", ran: true });
    // No credential reached the container: the bare OPENAI_API_KEY that
    // graphiti_core reads and the LLM slot both hold the named sentinel.
    expect(received().OPENAI_API_KEY).toBe(GRAPHITI_NO_LLM_SENTINEL);
    expect(received().LLM__PROVIDERS__OPENAI__API_KEY).toBe(GRAPHITI_NO_LLM_SENTINEL);

    const warning = warns.join("\n");
    expect(warning).toContain("EXTRACTION is OFF");
    // Says what actually happens, so an operator is not left guessing why the
    // graph has no entities — INCLUDING what still works, which since
    // cinatra#2591 is recall over their own rows on the local embedder.
    expect(warning).toContain("dropped");
    expect(warning).toContain("deterministic anchor nodes");
    expect(warning).toContain("LOCAL embedder");
  });

  it("does NOT recreate the container when it could not ASK", async () => {
    // The cold-bring-up case, moved from the file to the container: the stored
    // key is unreadable on this pass, and the container may well be running on
    // a good one. Recreating it here would silently turn indexing off on a
    // working install, so nothing is recreated and the reason is said out loud.
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: null,
        reason: "the app's provider-key resolver was not reachable (Error)",
        storedReadFailed: true,
      }),
    });

    expect(result.ran).toBe(false);
    expect(runs).toEqual([]);
    expect(warns.join("\n")).toContain("NOT recreating");
  });

  it("applies the environment FALLBACK during an outage, and SAYS it is one", async () => {
    // The database is unreachable but OPENAI_API_KEY is set. That is the
    // first-bring-up signature the legacy fallback exists to serve — there is no
    // database yet — and holding back would leave every fresh install with an
    // env key running a keyless indexer.
    //
    // In the file era this case PRESERVED, to avoid writing a possibly stale key
    // over a known-good stored one. Nothing persists now: the swap is bounded by
    // the one command the operator asked for, and the next successful run
    // replaces it. So the verdict changes and the run SAYS what it did, which is
    // what makes it safe to change.
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: "sk-fake-stale-env-2582",
        source: "environment",
        reason: "resolved from OPENAI_API_KEY in the environment (legacy path)",
        storedReadFailed: true,
      }),
    });

    expect(result.ran).toBe(true);
    expect(received().OPENAI_API_KEY).toBe("sk-fake-stale-env-2582");
    const warning = warns.join("\n");
    expect(warning).toContain("ENVIRONMENT fallback");
    expect(warning).toContain("could not be read");
    expect(warning).not.toContain("sk-fake-stale-env-2582");
  });

  it("holds back when it could not ask AND has nothing to offer", async () => {
    // The other half of the same rule, kept whole: with no key to put in its
    // place, recreating would start the container keyless and turn extraction
    // off on an install that may be running perfectly well.
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: null,
        reason: "the app's provider-key resolver was not reachable (Error)",
        storedReadFailed: true,
      }),
    });
    expect(result.ran).toBe(false);
    expect(warns.join("\n")).toContain("no key to put in its place");
  });

  it("DOES use the fallback when the configuration read fine and held no key", async () => {
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: "sk-fake-env-2582",
        source: "environment",
        reason: "resolved from OPENAI_API_KEY in the environment (legacy path)",
        storedReadFailed: false,
      }),
    });

    expect(result.ran).toBe(true);
    expect(received().OPENAI_API_KEY).toBe("sk-fake-env-2582");
  });

  it("DOES clear the key from the container when the operator removed it", async () => {
    // "Read fine, and there is no key" is a disconnect or a rotation, not a
    // cold start. Not recreating there would leave a revoked credential running
    // in the indexer container forever.
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: null,
        reason: "no OpenAI provider key is configured in the app and OPENAI_API_KEY is unset",
        storedReadFailed: false,
      }),
    });

    expect(result).toMatchObject({ state: "absent", ran: true });
    expect(received().OPENAI_API_KEY).toBe(GRAPHITI_NO_LLM_SENTINEL);
    expect(received().LLM__PROVIDERS__OPENAI__API_KEY).toBe(GRAPHITI_NO_LLM_SENTINEL);
  });

  it("hands over a ROTATED key rather than a stale one", async () => {
    await generate({
      start: "production",
      resolveKey: async () => ({ key: "sk-fake-old-2582", reason: "stored config" }),
    });
    await generate({
      start: "production",
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
    });
    expect(received().OPENAI_API_KEY).toBe(FAKE_KEY);
  });

  it("refuses a control-character key WITHOUT recreating the container", async () => {
    const result = await generate({
      start: "production",
      resolveKey: async () => ({
        key: "sk-fake\nINJECTED=1",
        reason: "stored config",
        storedReadFailed: false,
      }),
    });

    expect(result.ran).toBe(false);
    expect(runs).toEqual([]);
    const warning = warns.join("\n");
    expect(warning).toContain("REFUSED");
    expect(warning).not.toContain("INJECTED");
  });

  it("runs nothing at all when no start was asked for", async () => {
    const result = await generate({
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
    });
    expect(result).toMatchObject({ state: "configured", ran: false, wrote: false });
    expect(runs).toEqual([]);
    expect(treeContents()).toEqual({});
  });
});

describe("nothing key-shaped is ever written", () => {
  it("REFUSES to write a template that carries a key", async () => {
    // The opt-in `--write-env` road exists for inspection, and it can only ever
    // produce a secret-free file: a keyed arm serializes the credential, so the
    // content guard refuses the write outright rather than trimming it.
    await expect(
      generate({
        writeEnvPath: templatePath,
        resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
      }),
    ).rejects.toThrow(/REFUSED to write/);
    expect(existsSync(templatePath)).toBe(false);
  });

  it("DOES write the keyless wiring, which carries no credential", async () => {
    const result = await generate({
      writeEnvPath: templatePath,
      resolveKey: async () => ({ key: null, reason: "no key" }),
    });
    expect(result.wrote).toBe(true);
    const written = parseDotenv(readFileSync(templatePath, "utf8"));
    expect(written.LLM__PROVIDERS__OPENAI__API_KEY).toBe(GRAPHITI_NO_LLM_SENTINEL);
    expect(carriesMaterializedKey(readFileSync(templatePath, "utf8"))).toBe(false);
    // Owner-only even so: it describes an install.
    expect(statSync(templatePath).mode & 0o777).toBe(0o600);
  });

  it("REFUSES any path under docker/, secret-free content included", () => {
    // Structural, and stricter than the content check on purpose: docker/ is
    // read by compose and outlives every container, branch and checkout.
    expect(() => assertWritablePath("docker/graphiti/.graphiti.env")).toThrow(/REFUSED to write/);
    expect(() => assertWritablePath("docker/anything.env")).toThrow(/REFUSED to write/);
    expect(() => assertWritablePath(path.join(tmpdir(), "somewhere.env"))).not.toThrow();
  });

  it("REFUSES an OPAQUE credential that matches no known key shape", async () => {
    // The shapes cannot see every credential: an Azure-hosted deployment, a
    // gateway or a self-hosted vendor issues values with no `sk-` prefix at all.
    // A template judged only by shape would write such a value out in clear and
    // call itself secret-free, so the variable SEMANTICS decide as well.
    const OPAQUE = "kg-converge-opaque-provider-value";
    expect(containsKeyShapedValue(OPAQUE)).toBe(false);
    await expect(
      generate({
        writeEnvPath: templatePath,
        resolveKey: async () => ({ key: OPAQUE, reason: "stored config" }),
      }),
    ).rejects.toThrow(/REFUSED to write/);
    expect(existsSync(templatePath)).toBe(false);
    // …and the refusal names the variable, never the value.
    let message = "";
    try {
      assertNoMaterializedKey(`OPENAI_API_KEY=${OPAQUE}\n`, "the template");
    } catch (err) {
      message = String(err.message);
    }
    expect(message).toContain("OPENAI_API_KEY");
    expect(message).not.toContain(OPAQUE);
  });

  it("REFUSES a path that lands under docker/ through a SYMLINKED parent", () => {
    // The guard is physical, not lexical: `path.resolve` alone reads a
    // symlinked parent as the path the caller typed, which would let a write
    // land in the subtree the gate owns while passing the check.
    const link = path.join(dir, "looks-innocent");
    symlinkSync(path.join(CHECKOUT_ROOT, "docker", "graphiti"), link, "dir");
    expect(() => assertWritablePath(path.join(link, ".graphiti.env"))).toThrow(/REFUSED to write/);
  });

  it("names the SHAPE and the LINE it refused, never the value", () => {
    let message = "";
    try {
      assertNoKeyShapedValue(`# header\nOPENAI_API_KEY=${FAKE_KEY}\n`, "the template");
    } catch (err) {
      message = String(err.message);
    }
    expect(message).toContain("line 2");
    expect(message).toContain("openai-api-key");
    expect(message).not.toContain(FAKE_KEY);
  });
});

describe("the old plaintext file is swept away", () => {
  const legacyPath = () => path.join(sweepDir, ".graphiti.env");

  it("DELETES a pre-existing file that carries a key, and says so LOUDLY", async () => {
    writeFileSync(
      legacyPath(),
      [...GRAPHITI_KEY_NAMES, "EMBEDDER__PROVIDERS__OPENAI__API_KEY"].map((name) => `${name}=${FAKE_KEY}`).join("\n"),
      { mode: 0o600 },
    );

    const result = await generate({
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
    });

    expect(existsSync(legacyPath())).toBe(false);
    expect(result.sweptKeyBearing).toEqual([legacyPath()]);
    const warning = warns.join("\n");
    expect(warning).toContain("REMOVED");
    expect(warning).toContain("in CLEAR");
    // The operator is told what to DO about it — the file is gone, the key was
    // still at rest on this disk.
    expect(warning).toContain("rotate it");
    expect(warning).not.toContain(FAKE_KEY);
  });

  it("DELETES an Anthropic file too — the credential is on its own variable", async () => {
    writeFileSync(legacyPath(), `${GRAPHITI_ANTHROPIC_KEY_NAME}=${FAKE_ANTHROPIC_KEY}\n`);
    const result = await generate({ resolveKey: async () => ({ key: null, reason: "no key" }) });
    expect(existsSync(legacyPath())).toBe(false);
    expect(result.sweptKeyBearing).toEqual([legacyPath()]);
  });

  it("DELETES a stranded `.tmp-<pid>` sibling of an interrupted write", async () => {
    const stranded = path.join(sweepDir, ".graphiti.env.tmp-424242");
    writeFileSync(stranded, `OPENAI_API_KEY=${FAKE_KEY}\n`);
    const result = await generate({ resolveKey: async () => ({ key: null, reason: "no key" }) });
    expect(existsSync(stranded)).toBe(false);
    expect(result.sweptKeyBearing).toEqual([stranded]);
  });

  it("removes a keyless leftover QUIETLY — there is nothing to act on", async () => {
    writeFileSync(legacyPath(), serializeDotenv(buildGraphitiEnv(null).env));
    const result = await generate({ resolveKey: async () => ({ key: null, reason: "no key" }) });
    expect(existsSync(legacyPath())).toBe(false);
    expect(result.swept).toEqual([legacyPath()]);
    expect(result.sweptKeyBearing).toEqual([]);
    expect(warns.join("\n")).not.toContain("REMOVED");
    expect(logs.join("\n")).toContain("leftover from the old road");
  });

  it("leaves every other file in the directory alone", async () => {
    writeFileSync(path.join(sweepDir, "config.yaml"), "llm:\n  provider: openai\n");
    writeFileSync(path.join(sweepDir, "Dockerfile"), "FROM python:3.13-slim\n");
    await generate({ resolveKey: async () => ({ key: null, reason: "no key" }) });
    expect(readdirSync(sweepDir).sort()).toEqual(["Dockerfile", "config.yaml"]);
  });

  it("is a no-op on a checkout that never took the old road", () => {
    const empty = path.join(dir, "never-generated");
    const result = sweepLegacyEnvFiles({ dir: empty, ...sink });
    expect(result).toEqual({ removed: [], keyBearing: [] });
    expect([...logs, ...warns]).toEqual([]);
  });
});

describe("the command line", () => {
  it.each(["development", "production"])("takes `--start %s`, alone or beside --write-env", (start) => {
    expect(parseArgs(["--start", start])).toEqual({ writeEnvPath: null, start });
    expect(parseArgs(["--write-env", "/tmp/x.env", "--start", start])).toEqual({
      writeEnvPath: "/tmp/x.env",
      start,
    });
  });

  it("reports the state and starts nothing when given nothing", () => {
    expect(parseArgs([])).toEqual({ writeEnvPath: null, start: null });
    expect(() => parseArgs(["--write-env"])).toThrow(/needs a path/);
  });

  it.each(
    [
      ["--"],
      ["--", "docker", "compose", "up", "-d", "graphiti"],
      ["up"],
      ["--start"],
      ["--start", "staging"],
      ["--start", "toString"],
      ["--start=production"],
      ["--start", "production", "--start", "development"],
      ["--write-env", "/tmp/x", "--write-env", "/tmp/y"],
      ["--write-env", "/tmp/x", "--start", "production", "--write-env", "/tmp/x"],
      ["--start", "production", "--force-recreate"],
      ["--write-en", "/tmp/x"],
    ].map((argv) => [argv.join(" "), argv]),
  )("refuses `%s` with a sentence", (_, argv) => {
    expect(() => parseArgs(argv)).toThrow(/unknown option or value at .*\. Usage: /);
  });

  it.each(
    [[], [""], ["  "], ["--"], ["--", "docker"], ["--start", "production"], ["-x"]].map((rest) => [
      JSON.stringify(rest),
      rest,
    ]),
  )("takes no path for --write-env from %s", (_, rest) => {
    expect(() => parseArgs(["--write-env", ...rest])).toThrow(/--write-env needs a path/);
  });
});

describe("carriesMaterializedKey (pure)", () => {
  it("is true only when the text really carries a key", () => {
    expect(carriesMaterializedKey(serializeDotenv(buildGraphitiEnv(FAKE_KEY).env))).toBe(true);
    expect(carriesMaterializedKey(serializeDotenv(buildGraphitiEnv(null).env))).toBe(false);
    expect(carriesMaterializedKey("OPENAI_API_KEY=\n")).toBe(false);
    expect(carriesMaterializedKey("OPENAI_API_KEY=   \n")).toBe(false);
    expect(carriesMaterializedKey(undefined)).toBe(false);
  });
});

describe("docker-compose.yml declares exactly what the generator hands over", () => {
  // THE TWO HALVES MUST AGREE, and nothing else makes them. A variable the
  // generator sets but the service does not declare is silently dropped by
  // compose and the container never sees it; a variable the service declares
  // but the generator never sets would stay on its default for good. Both
  // failures are invisible at run time — the
  // indexer just behaves as if it were configured differently — so the
  // agreement is asserted here instead of being trusted.
  /** A value for every name a shell or a `.env` file could hold. */
  const strayValues = () =>
    Object.fromEntries(
      GRAPHITI_GENERATED_NAMES.flatMap((name) => [
        [name, "stray"],
        [composeVariableName(name), "stray"],
      ]),
    );

  it("writes every generated name with its keyless value", () => {
    expect(Object.keys(KEYLESS).sort()).toEqual([...GRAPHITI_GENERATED_NAMES].sort());
    expect(graphiti(composeText("docker-compose.yml")).settings).toMatchObject(KEYLESS);
  });

  it.each(Object.entries(BUILT))("takes no provider setting from a shell or a `.env` file on an ordinary start (`%s`)", (_, [start]) => {
    // The file list of the command, without the generator's file. `CINATRA_KG_…`
    // included: a value kept in `.env` gives the indexer nothing.
    const words = indexerStartCommand(start);
    const files = words.flatMap((word, i) => (word === "-f" ? [words[i + 1]] : []));
    const texts = files.filter((file) => file !== GENERATOR_FILE).map(composeText);
    expect(containerSettings(texts, strayValues())).toEqual(KEYLESS);
  });

  // Each file for itself, before any merge: a variable of ANY name would be a
  // road for a key, and its default could pass for the keyless value.
  it.each(readdirSync(CHECKOUT_ROOT).filter((name) => COMPOSE_FILE.test(name)))(
    "lets no variable into the indexer through %s",
    (file) => {
      expect(providerFaults(composeText(file))).toEqual([]);
    },
  );

  it.each(["compose.yaml", "compose.override.yml", "docker-compose.yml", "docker-compose.dev.yaml"])(
    "checks a file called %s",
    (name) => {
      expect(COMPOSE_FILE.test(name)).toBe(true);
    },
  );

  const service = (...lines) => ["services:", "  graphiti:", ...lines].join("\n");

  it("builds setting names from nested fields", () => {
    expect(settingNames({ section: { option: 1, providers: { local: { max_retries: 3 } } } })).toEqual([
      "SECTION__OPTION",
      "SECTION__PROVIDERS__LOCAL__MAX_RETRIES",
    ]);
  });

  const expectedNames = new Set([...GRAPHITI_GENERATED_NAMES, ...settingNames(providerSections)]);
  it.each([...expectedNames])("checks the provider setting %s", (name) => {
    const text = service("    environment:", `      - ${name}`);
    expect(graphiti(text).settings).toEqual({ [name]: null });
    expect(providerFaults(text)).toEqual([`${name} is taken from the shell`]);
  });

  it.each([
    ["LLM__PROVIDERS__GEMINI__API_KEY", "${GEMINI_API_KEY:-}"],
    ["LLM__PROVIDERS__GROQ__MODEL", "${GROQ_MODEL:-}"],
    ["EMBEDDER__PROVIDERS__VOYAGE__API_KEY", "${VOYAGE_API_KEY:-}"],
  ])("checks nested provider setting %s", (name, value) => {
    const text = service("    environment:", `      ${name}: ${value}`);
    expect.soft(providerFaults(text)).toEqual([`${name} reads a variable`]);
    expect.soft(graphiti(text).settings).toEqual({ [name]: value });
  });

  it.each([
    ["short", ["      - ./a.yaml:${PLACE:-/x}/a.yaml:ro"]],
    ["long", ["      - type: bind", "        source: ./a.yaml", "        target: ${PLACE:-/x}", "        read_only: true"]],
    ["no default, another name", ["      - ./a.yaml:${PLACE}/a.yaml:ro"]],
  ])("allows a variable place for a fixed file (%s)", (_, volume) => {
    expect(providerFaults(service("    volumes:", ...volume))).toEqual([]);
  });

  it.each([
    "./a.yaml:${PLACE:-/app/mcp/config/cinatra.yaml}:ro",
    "./a.yaml:${PLACE-/app/mcp/config}/cinatra.yaml",
    "./a.yaml:/app/mcp/config/cinatra.yaml${END:-}",
    "./a.yaml:${PLACE}",
    "./a.yaml:$PLACE/cinatra.yaml",
    "./a.yaml:${PLACE:-${OTHER}}",
  ])("finds a variable that can cover the configuration (%s)", (volume) => {
    expect(providerFaults(service("    volumes:", `      - ${volume}`))).toEqual([
      "a variable that can cover the configuration",
    ]);
  });

  it("allows a semaphore limit from the environment", () => {
    const text = service("    environment:", "      SEMAPHORE_LIMIT: ${LIMIT:-10}");
    expect(providerFaults(text)).toEqual([]);
    expect(graphiti(text).settings).toEqual({});
  });

  it("keeps ordinary entries out of provider settings", () => {
    const text = service("    environment:", "      LOG_LEVEL: info");
    expect(graphiti(text).environment).toEqual({ LOG_LEVEL: "info" });
    expect(graphiti(text).settings).toEqual({});
  });

  it("allows ordinary entries from the environment", () => {
    expect(providerFaults(service("    environment: [LOG_LEVEL]"))).toEqual([]);
    expect(providerFaults(service("    environment:", "      LOG_LEVEL: ${LEVEL:-info}"))).toEqual([]);
  });

  it.each([
    ["--config /a", "/a"],
    ['--config "/a"', "/a"],
    ["--config '/a'", "/a"],
    ['--config "/a b"', "/a b"],
    ["--config /a\\ b", "/a b"],
    ["--config '/a\\b'", "/a\\b"],
    ['--config "/a\\"b"', '/a"b'],
    [["--config", "/a b"], "/a b"],
  ])("reads the path in %j", (command, target) => {
    expect(commandWords(command)).toEqual(["--config", target]);
  });

  const merged = (entry) => ["x-env: &env", `  ${entry}`, service("    environment:", "      <<: *env")].join("\n");
  it.each([
    ["an entry without a value", service("    environment:", "      OPENAI_API_KEY:")],
    ["a list entry without a value", service("    environment:", "      - OPENAI_API_KEY")],
    ["another variable", service("    environment:", "      - OPENAI_API_KEY=$OTHER_KEY")],
    ["a variable behind a comment", service("  # note", "    environment:", "      OPENAI_API_KEY: ${OTHER_KEY:-x}")],
    ["a variable behind a merge key", merged("OPENAI_API_KEY: ${OTHER_KEY:-x}")],
    ["a command with a variable", service('    command: ["sh", "-c", "K=${OTHER_KEY} run"]')],
    ["an entrypoint with a variable", service("    entrypoint: run ${OTHER_KEY}")],
    ["env_file", service("    env_file: .env")],
    ["extends", service("    extends: base")],
    ["include", "include:\n  - other.yml"],
    ["a mount of the old key file", service("    volumes:", "      - ./docker/graphiti/.graphiti.env:/x")],
    ["a mount of the project's env file", service("    volumes:", "      - ./.env.local:/app/mcp/.env")],
    ["a variable as a mount", service("    volumes:", "      - ${OTHER_MOUNT}")],
    ["a variable as the source of a mount", service("    volumes:", "      - ${OTHER_PATH:-./a}:/x:ro")],
    ["a variable in the source of a mount", service("    volumes:", "      - ./${OTHER_FILE}:/x")],
    ["a tag of compose", service("    environment: !reset []")],
  ])("finds %s", (_, text) => {
    expect(providerFaults(text)).not.toEqual([]);
  });

  const other = (...lines) => ["services:", "  neo4j:", ...lines, "  graphiti:", "    image: x"].join("\n");
  it.each([
    ["a tag on the service", "services:\n  graphiti: !reset null"],
    ["a tag on the services", "services: !override\n  graphiti:\n    image: x"],
    ["a tag on the environment", service("    environment: !override", "      LLM__PROVIDER: openai")],
    ["a tag on one value", service("    environment:", "      LLM__PROVIDER: !reset null")],
    ["a tag on a list entry", service("    volumes:", "      - !reset /a:/b")],
    ["a tag on env_file", service("    env_file: !reset []")],
    ["a tag on the command", service("    command: !reset []")],
    ["a tag on the entrypoint", service("    entrypoint: !reset []")],
    ["a tag behind an alias", ["x-v: &v !reset []", service("    volumes: *v")].join("\n")],
    ["a tag behind a merge key", ["x-s: &s", "  volumes: !reset []", service("    <<: *s")].join("\n")],
    ["a tag behind merged lists", ["x-s: &s", "  command: !reset []", service("    <<: [*s]")].join("\n")],
    ["a parse error elsewhere in the file", other("    image: a", "    image: b")],
    ["a secret from the shell", [service("    secrets:", "      - k"), "secrets:", "  k:", "    environment: KEY"].join("\n")],
    ["a config from an env file", [service("    configs:", "      - source: k"), "configs:", "  k:", "    file: ./.env"].join("\n")],
    ["a command word with a variable", service("    command:", "      - run", "      - ${OTHER_KEY}")],
    ["a long mount of an env file", service("    volumes:", "      - type: bind", "        source: ./.env", "        target: /x")],
    ["a long mount with a variable source", service("    volumes:", "      - type: bind", "        source: ${OTHER_PATH}", "        target: /x")],
  ])("finds %s as well", (_, text) => {
    expect(providerFaults(text)).not.toEqual([]);
  });

  it.each([
    ["a tag on another service", other("    ports: !reset []")],
    ["a tag on the indexer's ports", service("    ports: !reset []")],
    ["a merged tag that is not read", ["x-s: &s", "  ports: !reset []", service("    <<: *s")].join("\n")],
    ["many aliases", ["x-a: &a x", service(`    labels: [${Array(150).fill("*a").join(", ")}]`)].join("\n")],
    ["a number as a setting", service("    environment:", "      EMBEDDER__DIMENSIONS: 384")],
  ])("does not fail on %s", (_, text) => {
    expect(providerFaults(text)).toEqual([]);
  });

  it("does not fail on what gives the indexer nothing from outside", () => {
    const text = service(
      "    restart: unless-stopped",
      "    environment:",
      "      DATABASE__PROVIDERS__NEO4J__PASSWORD: ${NEO4J_PASSWORD:-x}",
      '    command: ["sh", "-c", "echo $$HOME"]  # not ${OTHER_KEY}',
    );
    expect(providerFaults(text)).toEqual([]);
  });

  // red-first-expect: composeOverrideText is not a function
  it("reads the generator's names, all of them and no others, in the generator's file", async () => {
    // Imported here, so that this test names what is missing in an older generator.
    const { composeOverrideText } = await import("../gen-graphiti-env.mjs");
    expect(graphiti(composeOverrideText()).settings).toEqual(
      Object.fromEntries(
        GRAPHITI_GENERATED_NAMES.map((name) => [
          name,
          `\${${composeVariableName(name)}:?set by npm run kg:up}`,
        ]),
      ),
    );
  });

  it.each([
    ["no key", null, undefined],
    ["openai", FAKE_KEY, "openai"],
    ["anthropic", FAKE_ANTHROPIC_KEY, "anthropic"],
  ])("gives the container what the generator set, over `.env` (%s)", (_, key, provider) => {
    const { env } = buildGraphitiEnv(key, provider);
    // Compose takes its process environment before the `.env` file.
    const variables = { ...strayValues(), ...composeChildEnv(env, {}) };
    expect(containerSettings([composeText("docker-compose.yml"), composeOverrideText()], variables)).toEqual({
      ...KEYLESS,
      ...env,
    });
  });

  it.each(Object.entries(BUILT))("`%s` starts exactly its command", async (script, [start, command]) => {
    const { scripts } = JSON.parse(composeText("package.json"));
    expect(scripts[script]).toBe(
      `node --conditions=react-server --env-file-if-exists=.env.local --import tsx scripts/gen-graphiti-env.mjs --start ${start}`,
    );
    await generate({ start, resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }) });
    expect([runs[0].command, ...runs[0].args]).toEqual(command);
    expect(received()).toEqual({ ...KEYLESS, ...buildGraphitiEnv(FAKE_KEY).env });
  });

  it("writes that file to the standard input of the compose command, without a value", async () => {
    // A stand-in `docker` that keeps what it reads.
    const docker = path.join(sweepDir, "docker");
    const seen = path.join(sweepDir, "stdin.txt");
    // It gives up after a while, so a run that hands it no input fails here.
    writeFileSync(
      docker,
      [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'let text = "";',
        "setTimeout(() => process.exit(3), 3000);",
        'process.stdin.on("data", (part) => (text += part));',
        `process.stdin.on("end", () => { fs.writeFileSync(${JSON.stringify(seen)}, text); process.exit(0); });`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const result = await generateGraphitiEnv({
      resolveKey: async () => ({ key: FAKE_KEY, source: "stored", provider: "openai" }),
      start: "production",
      baseEnv: { PATH: `${sweepDir}${path.delimiter}${process.env.PATH}` },
      sweepDir,
      ...sink,
    });
    expect(result).toMatchObject({ ran: true, status: 0 });
    expect(readFileSync(seen, "utf8")).toBe(composeOverrideText());
    expect(composeOverrideText()).not.toContain(FAKE_KEY);
  });

  it.each([
    ["ends by a signal", 'process.stdin.resume().on("end", () => process.kill(process.pid, "SIGKILL"));', []],
    ["is not there", null, [["[gen-graphiti-env] could not run `docker` (ENOENT)."]]],
  ])("reports status 1 when the docker command %s", async (_, body, said) => {
    if (body) writeFileSync(path.join(sweepDir, "docker"), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await generateGraphitiEnv({
        resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
        start: "production",
        baseEnv: { PATH: sweepDir },
        sweepDir,
        ...sink,
      });
      expect(result).toMatchObject({ ran: true, status: 1 });
      expect(error.mock.calls).toEqual(said);
    } finally {
      error.mockRestore();
    }
  });

  // Reads the compose files of this repository as they stand: those of each command
  // of the generator, which the whole-stack bring-ups use too. No variable is filled
  // in; `providerFaults` refuses one that can cover the configuration.
  it.each(Object.entries(BUILT))("mounts the configuration the server is told to read (`%s`)", (_, [start]) => {
    const files = indexerStartCommand(start).flatMap((word, i, words) => (words[i - 1] === "-f" ? [word] : []));
    const texts = files.map((file) => (file === GENERATOR_FILE ? composeOverrideText() : composeText(file)));
    const { command, mounts, environment } = graphiti(...texts);
    const words = commandWords(command);
    // The server takes the last `--config`; words after its path are its own.
    const at = words.lastIndexOf("--config");
    expect(at).toBeGreaterThan(-1);
    // Neither the image nor the service has an entrypoint, so this command replaces all of its CMD: the
    // program and its start have to be written out here as well.
    const dockerfile = composeText("docker/graphiti/Dockerfile");
    expect(dockerfile).not.toMatch(/^ENTRYPOINT\b/m);
    for (const text of texts) expect(readCompose(text).file.services?.graphiti ?? {}).not.toHaveProperty("entrypoint");
    const [, imageCommand] = dockerfile.match(/^CMD (\[.*\])$/m) ?? [];
    expect(words.slice(0, at)).toEqual(JSON.parse(imageCommand));
    expect(words.filter((word) => typeof word === "string" && word.startsWith("--config="))).toEqual([]);
    const target = words[at + 1];
    expect(target).toBe(CONFIGURATION);
    expect(mounts[target]).toEqual({ source: "./docker/graphiti/config.yaml", target, readOnly: true });
    expect(environment).not.toHaveProperty("CONFIG_PATH");
  });
});

describe("what is reported after a start", () => {
  const keyed = async () => ({ key: FAKE_KEY, reason: "stored config" });
  const keyless = async () => ({ key: null, reason: "no key" });
  const said = () => [...logs, ...warns].join("\n");

  it("reports a successful start as keyed", async () => {
    await generate({ start: "development", resolveKey: keyed });
    expect(said()).toContain("CONFIGURED");
    expect(said()).not.toContain("is not known");
  });

  it.each([
    ["keyed", keyed],
    ["keyless", keyless],
  ])("does not speak for the indexer after a failed start (%s)", async (_, resolveKey) => {
    await generate({ start: "production", run: () => 17, resolveKey });
    expect(said()).toContain("ended with status 17");
    expect(said()).toContain("is not known");
    expect(said()).not.toContain("CONFIGURED");
    expect(said()).not.toContain("EXTRACTION is OFF");
  });

  it("does not speak for the container when nothing ran", async () => {
    await generate({ resolveKey: keyless });
    expect(said()).toContain("did not touch the indexer container");
    expect(said()).not.toContain("EXTRACTION is OFF");
  });
});
