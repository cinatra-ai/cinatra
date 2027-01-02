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
 * that creates the container, AND no file in the temp tree carries it. The real
 * code runs against a temp directory. Most tests give it a runner that records
 * what it was handed; one lets it start a real process. The script's own last
 * lines, which read the command line and pass the status on, are not run here.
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
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  GRAPHITI_ALL_KEY_NAMES,
  GRAPHITI_ANTHROPIC_KEY_NAME,
  GRAPHITI_GENERATED_NAMES,
  GRAPHITI_KEY_NAMES,
  GRAPHITI_NO_LLM_SENTINEL,
  LOCAL_EMBEDDER_API_URL,
  LOCAL_EMBEDDER_DIMENSIONS,
  LOCAL_EMBEDDER_MODEL,
  LOCAL_EMBEDDER_PLACEHOLDER_KEY,
  assertNoKeyShapedValue,
  assertNoMaterializedKey,
  assertWritablePath,
  buildGraphitiEnv,
  declaredModelOf,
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

/** Neither captured stream carries one of these values. */
const expectNotReported = (...values) => {
  for (const value of values) {
    expect(logs.join("\n")).not.toContain(value);
    expect(warns.join("\n")).not.toContain(value);
  }
};

/** The provider settings a child environment holds for the container, by the
 *  container's own names: what stands under the names the generated file reads. */
const settingsIn = (childEnv) =>
  Object.fromEntries(
    GRAPHITI_GENERATED_NAMES.filter((name) => composeVariableName(name) in childEnv).map((name) => [
      name,
      childEnv[composeVariableName(name)],
    ]),
  );

/** The settings the last recorded command was handed. */
const received = () => settingsIn(runs.at(-1).env);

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
    expect(env.LLM__PROVIDERS__OPENAI__API_URL).toBe("https://api.openai.com/v1");
    // The ONLY values in the file are the resolved key plus non-secret
    // selection metadata — never a second credential.
    const secretish = Object.entries(env).filter(([, v]) => v === FAKE_KEY).map(([k]) => k);
    expect(secretish.sort()).toEqual([...GRAPHITI_KEY_NAMES].sort());
  });

  // An indexer without a key already writes vectors, and one stored vector of
  // another width makes Neo4j refuse a search of its group. So the embedder must not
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
    expect(env.LLM__PROVIDERS__OPENAI__API_URL).toBeUndefined();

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
    // OpenAI-shaped client reads its own. On this arm both address the LOCAL floor, so the Anthropic credential must appear on EXACTLY one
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
    // `carriesMaterializedKey` says whether a leftover file held a real key. An
    // Anthropic file carries it under none of the OpenAI names, so a scan of only
    // those would call the file keyless.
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
    // The answer decides whether the operator is told that a credential was exposed
    // and whether `--write-env` refuses the text. Neither value is a credential.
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
  // child environment sets anew. A variable added to an arm and not to this list
  // would silently keep whatever the invoking shell happened to export.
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

describe("provider and model are one pair", () => {
  const PAIRS = ["development", "production"].flatMap((start) => [
    ["openai", start, FAKE_KEY, "anthropic"],
    ["anthropic", start, FAKE_ANTHROPIC_KEY, "openai"],
  ]);

  it.each(PAIRS)("hands over %s together with the model its connector declares (%s)", async (provider, start, key, other) => {
    const { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS } = await import("@/lib/generated/extensions.server");
    const modelsOf = (name) =>
      Object.values(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS).find((d) => d.provider === name).models;

    await generate({ start, resolveKey: async () => ({ key, provider, reason: "stored config" }) });
    expect(received()).toMatchObject({ LLM__PROVIDER: provider, LLM__MODEL: modelsOf(provider).default });
    expect(modelsOf(other).allowed).not.toContain(received().LLM__MODEL);
    expectNotReported(key);
  });

  it.each(PAIRS)("starts keyless, and says why, when no connector declares a model for %s (%s)", async (provider, start, key) => {
    const result = await generate({
      start,
      resolveKey: async () => ({ key, provider, reason: "stored config" }),
      readModel: async () => undefined,
    });
    expect(result).toMatchObject({ state: "absent", ran: true });
    expect(received()).toEqual(KEYLESS);
    expect(warns.join("\n")).toContain(`no connector declares a default model for ${provider}`);
    expectNotReported(key);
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
    expect(received()).toEqual({
      ...KEYLESS,
      ...buildGraphitiEnv(FAKE_KEY, "openai", await declaredModelOf("openai")).env,
    });
    // …and NOTHING on disk carries it. Asserted over the whole temp tree.
    expect(treeContents()).toEqual({});
    expect(logs.join("\n")).toContain("knowledge-graph provider key CONFIGURED");
    expectNotReported(FAKE_KEY);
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
    expectNotReported(FAKE_KEY);
  });

  it("never writes the key into a log line", async () => {
    await generate({
      start: "production",
      resolveKey: async () => ({ key: FAKE_KEY, reason: "resolved from the stored config" }),
    });
    expectNotReported(FAKE_KEY);
  });

  it("propagates the compose command's exit status", async () => {
    // The generator's result carries it; the script ends with that status.
    const result = await generate({
      start: "production",
      run: () => 17,
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
    });
    expect(result.status).toBe(17);
    expectNotReported(FAKE_KEY);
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

  it.each(["development", "production"])("does NOT recreate the container when it could not ASK (%s)", async (start) => {
    // The cold-bring-up case, moved from the file to the container: the stored
    // key is unreadable on this pass, and the container may well be running on
    // a good one. Recreating it here would silently turn indexing off on a
    // working install, so nothing is recreated and the reason is said out loud.
    const result = await generate({
      start,
      resolveKey: async () => ({
        key: null,
        reason: "the app's provider-key resolver was not reachable (Error)",
        storedReadFailed: true,
      }),
    });

    expect(result.ran).toBe(true);
    expect(runs).toHaveLength(1);
    // Compose leaves a container that exists as it is.
    expect(runs[0].args.slice(-4)).toEqual(["up", "-d", "--no-recreate", "graphiti"]);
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
    expectNotReported("sk-fake-stale-env-2582");
  });

  it("keeps an existing indexer and creates a missing one when the application is not running", async () => {
    const result = await generate({
      start: "development",
      resolveKey: async () => ({
        key: null,
        reason: "the application is not running",
        storedReadFailed: true,
        appNotRunning: true,
      }),
    });

    expect(result).toMatchObject({ ran: true, status: 0 });
    expect(runs).toHaveLength(1);
    // Compose leaves a container that exists as it is.
    expect(runs[0].args.slice(-4)).toEqual(["up", "-d", "--no-recreate", "graphiti"]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("the application is not running");
    expect(warns[0]).toContain("left as it is");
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
    expect(runs).toHaveLength(1);
    expect(runs[0].args.slice(-4)).toEqual(["up", "-d", "--no-recreate", "graphiti"]);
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
    expectNotReported("sk-fake-env-2582");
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
    expectNotReported("sk-fake-old-2582", FAKE_KEY);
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
    expectNotReported("sk-fake\nINJECTED=1", "INJECTED");
  });

  it("runs nothing at all when no start was asked for", async () => {
    const result = await generate({
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }),
    });
    expect(result).toMatchObject({ state: "configured", ran: false, wrote: false });
    expect(runs).toEqual([]);
    expect(treeContents()).toEqual({});
    expectNotReported(FAKE_KEY);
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
    expectNotReported(FAKE_KEY);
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
    expectNotReported(OPAQUE);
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
    expectNotReported(FAKE_KEY);
  });

  it("DELETES an Anthropic file too — the credential is on its own variable", async () => {
    writeFileSync(legacyPath(), `${GRAPHITI_ANTHROPIC_KEY_NAME}=${FAKE_ANTHROPIC_KEY}\n`);
    const result = await generate({ resolveKey: async () => ({ key: null, reason: "no key" }) });
    expect(existsSync(legacyPath())).toBe(false);
    expect(result.sweptKeyBearing).toEqual([legacyPath()]);
    expectNotReported(FAKE_ANTHROPIC_KEY);
  });

  it("DELETES a stranded `.tmp-<pid>` sibling of an interrupted write", async () => {
    const stranded = path.join(sweepDir, ".graphiti.env.tmp-424242");
    writeFileSync(stranded, `OPENAI_API_KEY=${FAKE_KEY}\n`);
    const result = await generate({ resolveKey: async () => ({ key: null, reason: "no key" }) });
    expect(existsSync(stranded)).toBe(false);
    expect(result.sweptKeyBearing).toEqual([stranded]);
    expectNotReported(FAKE_KEY);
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

describe("what compose makes of the files", () => {
  /** The names the generator writes, and the names compose reads them from. */
  const names = () => GRAPHITI_GENERATED_NAMES.flatMap((name) => [name, composeVariableName(name)]);

  /** A foreign value under each of those names in ONE place: this process's
   *  environment (`shell`) or the env file (`env file`). Compose prefers the first, so
   *  a value in both would say nothing about the file. The database password
   *  comes from the same place and shows that compose read it. */
  const strayIn = (place) => {
    const foreign = { ...Object.fromEntries(names().map((name) => [name, "stray"])), NEO4J_PASSWORD: `read-from-the-${place}` };
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !(name in foreign)));
    writeFileSync(path.join(dir, "stray.env"), place === "env file" ? serializeDotenv(foreign) : "");
    return place === "shell" ? { ...env, ...foreign } : env;
  };

  /** The indexer's environment as `docker compose config` prints it for a compose
   *  command, its environment and its standard input. The words of the start are
   *  replaced by `config`, so no container is started. */
  const composed = ({ command, args, env, input }) => {
    expect([command, args[0], ...args.slice(-3)]).toEqual(["docker", "compose", "up", "-d", "graphiti"]);
    const words = ["compose", "--env-file", path.join(dir, "stray.env"), ...args.slice(1, -3), "config", "--format", "json"];
    const result = spawnSync(command, words, { cwd: CHECKOUT_ROOT, env, input, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).services.graphiti.environment;
  };

  const PLACES = ["shell", "env file"];

  it.each(
    PLACES.flatMap((place) => [
      [place, "development", ["-f", "docker-compose.yml", "-f", "docker-compose.dev.yml"]],
      [place, "production", ["-f", "docker-compose.yml"]],
    ]),
  )("gives the keyless settings without the generator, with foreign values under its names in the %s (%s files)", (place, _, files) => {
    const environment = composed({ command: "docker", args: ["compose", ...files, "up", "-d", "graphiti"], env: strayIn(place) });
    expect(environment).toMatchObject(KEYLESS);
    expect(Object.values(environment)).not.toContain("stray");
    expect(environment.DATABASE__PROVIDERS__NEO4J__PASSWORD).toBe(`read-from-the-${place}`);
  });

  // The recorded command, environment and standard input go to compose as they are.
  it.each(
    PLACES.flatMap((place) =>
      ["development", "production"].flatMap((start) => [
        [place, start, "no key", null, "openai", KEYLESS],
        [place, start, "an OpenAI key", FAKE_KEY, "openai", { LLM__PROVIDER: "openai", LLM__PROVIDERS__OPENAI__API_KEY: FAKE_KEY }],
        [place, start, "an Anthropic key", FAKE_ANTHROPIC_KEY, "anthropic", { LLM__PROVIDER: "anthropic", [GRAPHITI_ANTHROPIC_KEY_NAME]: FAKE_ANTHROPIC_KEY }],
      ]),
    ),
  )("gives what the generator hands over, with foreign values under its names in the %s (%s, %s)", async (place, start, _, key, provider, expected) => {
    await generate({ start, baseEnv: strayIn(place), resolveKey: async () => ({ key, provider, reason: "stored config" }) });
    expect(runs).toHaveLength(1);
    const environment = composed(runs[0]);
    expect(Object.keys(received()).sort()).toEqual([...GRAPHITI_GENERATED_NAMES].sort());
    expect(environment).toMatchObject(received());
    expect(environment).toMatchObject(expected);
    expect(Object.values(environment)).not.toContain("stray");
    expect(environment.DATABASE__PROVIDERS__NEO4J__PASSWORD).toBe(`read-from-the-${place}`);
    if (key) expectNotReported(key);
  });
});

describe("the start of the indexer", () => {
  it.each([
    ["development", ["compose", "-f", "docker-compose.yml", "-f", "docker-compose.dev.yml", "-f", "-", "up", "-d", "graphiti"]],
    ["production", ["compose", "-f", "docker-compose.yml", "-f", "-", "up", "-d", "graphiti"]],
  ])("runs one command for `%s`", async (start, args) => {
    await generate({ start, resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config" }) });
    expect(runs.map((run) => [run.command, run.args])).toEqual([["docker", args]]);
    expectNotReported(FAKE_KEY);
  });

  it.each([0, 17])("hands a real process its arguments, environment and compose file, and returns its status %i", async (status) => {
    // A stand-in `docker` that keeps what it gets and ends with that status.
    const seen = path.join(sweepDir, "seen.json");
    // It gives up after a while, so a run that hands it no input fails here.
    writeFileSync(
      path.join(sweepDir, "docker"),
      [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'let input = "";',
        "setTimeout(() => process.exit(3), 3000);",
        'process.stdin.on("data", (part) => (input += part));',
        'process.stdin.on("end", () => {',
        `  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, input }));`,
        `  process.exit(${status});`,
        "});",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const options = {
      resolveKey: async () => ({ key: FAKE_KEY, reason: "stored config", provider: "openai" }),
      start: "production",
      baseEnv: { PATH: `${sweepDir}${path.delimiter}${process.env.PATH}`, COMPOSE_PROJECT_NAME: "a-project" },
    };
    const result = await generateGraphitiEnv({ ...options, sweepDir, ...sink });
    expect(result).toMatchObject({ ran: true, status });

    await generate(options);
    const got = JSON.parse(readFileSync(seen, "utf8"));
    expect(got.args).toEqual(runs[0].args);
    expect(got.env).toMatchObject(runs[0].env);
    expect(got.env[composeVariableName("LLM__PROVIDERS__OPENAI__API_KEY")]).toBe(FAKE_KEY);
    expect(got.input).toBe(composeOverrideText());
    expect(got.args.join(" ") + got.input).not.toContain(FAKE_KEY);
    expectNotReported(FAKE_KEY);
  });

  it.each([
    ["ends by a signal", 'process.stdin.resume().on("end", () => process.kill(process.pid, "SIGKILL"));', /^$/],
    ["is not there", null, /docker.*ENOENT/],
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
      const printed = error.mock.calls.flat().join("\n");
      expect(printed).toMatch(said);
      expect(printed).not.toContain(FAKE_KEY);
    } finally {
      error.mockRestore();
    }
    expectNotReported(FAKE_KEY);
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
    expectNotReported(FAKE_KEY);
  });

  it.each([
    ["keyed", keyed, [FAKE_KEY]],
    ["keyless", keyless, []],
  ])("does not speak for the indexer after a failed start (%s)", async (_, resolveKey, keys) => {
    await generate({ start: "production", run: () => 17, resolveKey });
    expect(said()).toContain("ended with status 17");
    expect(said()).toContain("is not known");
    expect(said()).not.toContain("CONFIGURED");
    expect(said()).not.toContain("EXTRACTION is OFF");
    expectNotReported(...keys);
  });

  it("does not speak for the container when nothing ran (keyless)", async () => {
    await generate({ resolveKey: keyless });
    expect(said()).toContain("did not touch the indexer container");
    expect(said()).not.toContain("EXTRACTION is OFF");
  });

  it("does not say the key was handed over when nothing ran (keyed)", async () => {
    await generate({ resolveKey: keyed });
    expect(said()).toContain("Nothing was handed to the indexer.");
    expect(said()).not.toContain("It was handed");
    expectNotReported(FAKE_KEY);
  });
});
