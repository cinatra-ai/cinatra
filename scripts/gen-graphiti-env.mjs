// Give the Graphiti (knowledge-graph indexer) container the provider key the
// app has actually stored — WITHOUT ever writing that key to a file
// (cinatra#2582, hardened here).
//
// WHY THIS EXISTS
// ---------------
// The `graphiti` docker service used to receive its OpenAI key as
// `environment: OPENAI_API_KEY: ${OPENAI_API_KEY:-}`. That interpolation reads
// the *shell* env — and the app's OpenAI key does not live there. It lives in
// the app database, configured in-app at /configuration/llm. So on a normal
// install the indexer started with an EMPTY key and logged
//   "No LLM client configured - entity extraction will be limited".
// Because Graphiti runs LLM extraction BEFORE the Neo4j write, every episode was
// then accepted and dropped: the knowledge graph was silently empty on every
// default install, and nothing in the app said so.
//
// THE ROAD THIS SCRIPT TAKES, AND WHY IT CHANGED
// ----------------------------------------------
// The first fix resolved the key the way the app resolves it and wrote it, in
// clear, into `docker/graphiti/.graphiti.env` (0600, gitignored), which the
// compose service read with `env_file:`. That closed the empty-key defect and
// opened a worse one: a DECRYPTED credential at rest, in the checkout, with a
// lifetime nobody managed. The file survived `docker compose down`, `make
// clean`, a branch switch and a lane teardown; nothing deleted it; and because
// it was gitignored, no gate could see it. Rotating the key in the app did not
// remove the old value from disk.
//
// So the key no longer touches the filesystem at all. THE ROAD:
//
//   the script resolves the key IN MEMORY and starts the indexer itself, with
//   the provider variables set in the environment of the compose process.
//
//     node scripts/gen-graphiti-env.mjs --start development|production
//
// `docker-compose.yml` writes out the keyless value of each provider setting.
// The two commands this script builds (`indexerStartCommand`) end their file
// list with `-f -`, and this script writes that file to compose's standard input
// (`composeOverrideText`). It reads each setting from a name of our own,
// `CINATRA_KG_<NAME>` (`composeVariableName`), holds no value, and this script
// sets every one of the names. So nothing kept in the project's `.env` file,
// which compose reads as well, reaches the container, and a bare
// `docker compose up` is keyless. The script runs no command of a caller, so
// none can print the key or start the indexer without that file.
//
// The `secrets:` road was considered and not taken: compose secrets are
// delivered as FILES under /run/secrets, and this image reads its configuration
// from environment variables (pydantic-settings) — using secrets would mean
// re-introducing a file and adding an entrypoint to read it back out.
//
// WHAT THIS BUYS, PLAINLY. The credential exists in this process's memory, in
// the environment of the `docker compose` child it starts, and — because that is
// what "give the container this variable" means — in the CONTAINER's own
// environment. Nothing writes it into the checkout. There is no file to forget,
// no file to leak into a backup or a tarball, no file that outlives the
// container, and rotating the key in the app is enough: the next bring-up hands
// over the new one and the old one goes with the old container.
//
// AND THE RESIDUAL, STATED HONESTLY, because a security claim that overstates
// itself is worse than none. Two places still hold the value while the indexer
// runs:
//   - this process and the compose child, readable by the same user (the same
//     exposure the CI proof tier already accepts deliberately —
//     scripts/ci/works-after/graphiti.sh hands the key by NAME for exactly this
//     reason);
//   - the created container's own configuration, where the docker daemon keeps
//     it for the container's life: `docker inspect` shows it, and so does
//     /proc/<pid>/environ inside. That is inherent to configuring this image
//     (pydantic-settings reads environment variables and nothing else), and it
//     is the exposure the `secrets:` road would have traded for a file.
// So the guarantee this script makes is exact: NO CREDENTIAL AT REST IN THE
// TREE, and none that outlives the container it was handed to. `docker compose
// down` is the end of it; a running container is not.
//
// NOTHING UNDER docker/ MAY CARRY A KEY, and this script refuses to be the one
// that puts it there: every write it can make is checked against the shared key
// shapes (scripts/lib/key-shaped-values.mjs), any path under `docker/` is
// refused outright, and every run SWEEPS the old `.graphiti.env` away —
// announcing it when the removed file carried a credential, because that is a
// key an operator now has to consider exposed. `scripts/ci/no-keys-in-docker-tree.mjs`
// is the gate that keeps this true for the whole subtree.
//
// HONEST KEYLESS STATE
// --------------------
// No key is a legitimate state, not an error: the app degrades gracefully
// (objects still save and list; `next.config.ts` deliberately omits the key from
// REQUIRED_ENV). So a keyless run hands the container the keyless configuration
// and SAYS SO — the same sentence the app logs at boot — instead of silently
// handing over "".
//
// COLD-START / CLOBBER GUARD — AND WHERE IT MOVED TO
// --------------------------------------------------
// The guard used to protect a FILE: a run that could not read the stored
// configuration left an already-materialized key alone rather than rewriting it
// away. With no file, the thing to protect is the RUNNING CONTAINER, so the
// guard moved onto the exec: when the stored configuration could not be READ
// (`storedReadFailed` — a database that is not up yet, a key that will not
// decrypt, a resolver that would not import), this script does NOT recreate the
// service. It leaves whatever is running exactly as it is, starts a missing one
// without a key, and says why.
//
// The guard is deliberately NOT "no key resolved". A configuration that reads
// fine and holds no key means the operator DISCONNECTED or rotated the key
// away, and that MUST reach the container — otherwise a revoked credential keeps
// running in it indefinitely. Only "we could not ask, and we have nothing to
// offer" holds back; "the answer is no" recreates.
//
// THE LEGACY ENVIRONMENT FALLBACK IS THE ONE EXCEPTION, and it is announced
// rather than silent. "Could not read the stored configuration, but
// `OPENAI_API_KEY` is set" is the FIRST-BRING-UP signature the fallback exists
// to serve: there is no database yet, and holding back there would leave every
// fresh install with a legacy env key running a keyless indexer with nothing
// saying why. So the fallback IS applied — and the run says out loud that it
// used a fallback while the stored configuration was unreadable, so an operator
// whose container was running on a stored key can see that it has just been
// moved onto the environment one and re-run once the application runs.
//
// That is a deliberate change of verdict from the file era, where the same case
// PRESERVED. It is safe here for a reason that only holds without a file: the
// fallback is not written down anywhere and is not re-read. The old worry was a
// stale key on disk, read again at every recreate from then on until somebody
// deleted the file; now it reaches ONE container, the very next successful run
// replaces it, and nothing carries it into the run after that. What it does NOT
// mean — and the earlier wording of this paragraph got this wrong — is that the
// swap ends with the command: the container keeps running on the fallback until
// the next bring-up, which is why the run says out loud that it used one.
//
// THE SAVED KEY COMES FROM THE APPLICATION (cinatra#5114): the connector of the
// selected provider reads it, so this script asks the running application. A
// bring-up before the application runs gets the environment key, or starts a
// missing indexer without one and leaves an existing one as it is.
//
// SECRETS: the resolved key is passed to ONE child process's environment and
// NOWHERE else. It is never written to a file, never logged, never echoed, never
// put in an argv, and never included in an error message.
//
// USAGE
//   node scripts/gen-graphiti-env.mjs
//       resolve and REPORT the state; sweep any stale file. Writes nothing.
//   node scripts/gen-graphiti-env.mjs --start development|production
//       the same, then start the indexer: `npm run kg:up` and `kg:up:prod`.
//       Exits with the status of compose.
//   node scripts/gen-graphiti-env.mjs --write-env <path>
//       materialize the NON-SECRET wiring to <path> for inspection. Refused for
//       any path that lands under docker/ (physically — a symlinked parent does
//       not get you in), and refused outright if the content carries a key
//       SHAPE or a provider key variable holding anything but the named
//       sentinels — so this can only ever produce a secret-free template, an
//       opaque credential that matches no known prefix included.
//   Anything else on the command line is an error.

import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import {
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
  chmodSync,
  renameSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

import { containsKeyShapedValue, findKeyShapedLines } from "./lib/key-shaped-values.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

// The variables that carry a resolved OpenAI key. The server reads its own
// through pydantic-settings (`__` nested delimiter), and graphiti_core reads the
// bare OPENAI_API_KEY during internal initialization. The embedder's key is not
// one of them: the embedder is always the local service. Every other setting
// (database wiring, SEMAPHORE_LIMIT) is static and stays in the compose
// `environment:` block: those are not interpolated, share no key with this file,
// and so never hit the empty-override trap.
export const GRAPHITI_KEY_NAMES = ["LLM__PROVIDERS__OPENAI__API_KEY", "OPENAI_API_KEY"];

// The Anthropic extraction key's own variable (cinatra#2591 deliverable 2). It
// is deliberately NOT in GRAPHITI_KEY_NAMES: those carry the OpenAI value, and an
// Anthropic key must never be written into any of them.
export const GRAPHITI_ANTHROPIC_KEY_NAME = "LLM__PROVIDERS__ANTHROPIC__API_KEY";

/** Every variable that can carry a REAL credential in a file of the old road,
 *  where the embedder carried the OpenAI key too. */
export const GRAPHITI_ALL_KEY_NAMES = [
  ...GRAPHITI_KEY_NAMES,
  "EMBEDDER__PROVIDERS__OPENAI__API_KEY",
  GRAPHITI_ANTHROPIC_KEY_NAME,
];

// ---------------------------------------------------------------------------
// THE EMBEDDER FLOOR, AND A BOOT CRASH IT ALSO FIXES (cinatra#2591).
//
// EMBEDDER. Graphiti ranks on embeddings, and every embedder provider it
// supports is a paid hosted API (Anthropic has none at all). So the embedder is
// ALWAYS the LOCAL `kg-embedder` service, which speaks the OpenAI
// `/v1/embeddings` contract over a baked-in sentence-transformers model.
// Upstream's OpenAI embedder branch forwards `base_url` to the SDK precisely so a
// local endpoint can stand in.
//
// ALWAYS, also with an OpenAI key, because the width of the vectors must not
// change with the key. The indexer writes from its first start, with no key at
// all, and a search compares the query with every stored vector of the groups it
// searches: one of another width there makes Neo4j refuse the whole search ("Invalid argument to the
// function vector.similarity.cosine"). A provider's own embeddings need a rebuild
// of the graph from the stored rows with them.
//
// The floor is not a consolation prize: since cinatra#2591 seeds a deterministic
// anchor node per projected row, RANKING depends on the embedder and not on
// extraction — so an install on the local floor ranks its own rows even with no
// extraction provider at all.
//
// THE CRASH. Measured on the wire 2026-08-10 against the replacement server:
// with `llm.provider = openai` and NO key, the server does not degrade — it
// dies at startup. `LLMClientFactory` warns and returns no client (fine), but
// `CrossEncoderFactory` then builds an `OpenAIRerankerClient` from the SAME
// provider block regardless, and `AsyncOpenAI(api_key=None)` raises
// `OpenAIError: Missing credentials`, taking the whole process down:
//
//   WARNING  Failed to create LLM client: OpenAI API key is not configured.
//   INFO     Using OpenAIRerankerClient from LLM provider
//   ERROR    Failed to initialize Graphiti client: Missing credentials. …
//
// A keyless install must not have a crash-looping indexer, so the keyless file
// carries an explicit SENTINEL for the LLM key. The sentinel is a string, never
// a credential; it is named for what it means so it reads as an explanation
// wherever it surfaces. It cannot buy an extraction call — any request made with
// it is rejected by OpenAI — and nothing in cinatra treats its presence as
// "configured": the app's own state still reads `absent`, because that answer
// comes from `readKnowledgeGraphProviderKeyState`, not from this file.
//
// The reranker it keeps alive is never CALLED on cinatra's path: the recall
// query uses NODE_HYBRID_SEARCH_RRF (reciprocal-rank fusion, no cross-encoder).
// This is purely about letting the server boot.
export const GRAPHITI_NO_LLM_SENTINEL = "cinatra-no-extraction-provider-configured";

// AND the keyless LLM base URL is pointed AT THE LOCAL EMBEDDER, not at
// api.openai.com. Without this the sentinel would be worse than the crash it
// prevents: the server would construct a real OpenAI client, and every keyless
// `add_memory` would POST THE EPISODE BODY — projected row content — to OpenAI
// and only then be refused with a 401. A state whose whole point is "no vendor
// is involved" must not put row content on the wire to a vendor. Pointing at the
// local service keeps extraction failing (it serves embeddings only, so a
// chat-completions call 404s) while nothing leaves the host.
export const NO_EGRESS_LLM_API_URL = "http://kg-embedder:8080/v1";

/** Where the local embedder answers on the compose network. */
export const LOCAL_EMBEDDER_API_URL = "http://kg-embedder:8080/v1";
/** Model + width baked into docker/kg-embedder. `dimensions` MUST match the
 *  model: the server cuts a longer vector to it. */
export const LOCAL_EMBEDDER_MODEL = "bge-small-en-v1.5";
export const LOCAL_EMBEDDER_DIMENSIONS = "384";
/** The OpenAI SDK refuses to construct without a non-empty key, and the local
 *  service ignores `Authorization` entirely (it has no auth — it is never
 *  published to a host interface). This is a placeholder, not a credential. */
export const LOCAL_EMBEDDER_PLACEHOLDER_KEY = "cinatra-local-embedder";

/** The embedder settings of every configuration, whatever key there is. */
const EMBEDDER_ENV = {
  EMBEDDER__PROVIDER: "openai",
  EMBEDDER__MODEL: LOCAL_EMBEDDER_MODEL,
  EMBEDDER__DIMENSIONS: LOCAL_EMBEDDER_DIMENSIONS,
  EMBEDDER__PROVIDERS__OPENAI__API_URL: LOCAL_EMBEDDER_API_URL,
  EMBEDDER__PROVIDERS__OPENAI__API_KEY: LOCAL_EMBEDDER_PLACEHOLDER_KEY,
};

/** Where extraction goes with an OpenAI key. */
export const HOSTED_LLM_API_URL = "https://api.openai.com/v1";

// Parse a dotenv file into a flat object. Mirrors gen-nango-env.mjs /
// gen-wayflow-env.mjs (same regex) so the parsers never drift.
export function parseDotenv(contents) {
  const env = {};
  for (const line of contents.split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
  return env;
}

// Build the narrow env map from ONE resolved key. Pure (no IO), so the shape is
// unit-testable without a database. A null/blank key yields an EMPTY map — not
// three empty-string entries, which is exactly the silent behaviour this file
// exists to end.
//
// Surrounding whitespace is trimmed first (a trailing newline from a paste is
// not a corrupt key). A control character that survives the trim — anywhere
// INSIDE the value — is then REFUSED, not written: dotenv is line-oriented, so
// an embedded newline would either truncate the credential or inject an extra
// variable into the container's environment. Refusing degrades to the honest
// keyless state, which is strictly safer than a half-written credential.
//
// PROVIDER AND MODEL ARE ONE PAIR: a model belongs to one provider, so both are
// written together. `model` is what that provider's connector declares
// (`declaredModelOf`). Without one the name is the sentinel, never the model of
// another provider.
export function buildGraphitiEnv(apiKey, provider = "openai", model = GRAPHITI_NO_LLM_SENTINEL) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  const rejected = key && /[\u0000-\u001F\u007F]/.test(key) ? "control-character" : null;
  const usable = rejected ? "" : key;

  if (!usable) {
    // KEYLESS. No longer an EMPTY map: the replacement server needs the LLM
    // sentinel to boot at all (see GRAPHITI_NO_LLM_SENTINEL above), and the
    // embedder is pointed at the local floor so the install still ranks its own
    // rows through their deterministic anchors. What is still absent is the one
    // thing that was ever absent: a real extraction key. No secret is written.
    return {
      env: {
        LLM__PROVIDER: "openai",
        LLM__MODEL: GRAPHITI_NO_LLM_SENTINEL,
        LLM__PROVIDERS__OPENAI__API_KEY: GRAPHITI_NO_LLM_SENTINEL,
        LLM__PROVIDERS__OPENAI__API_URL: NO_EGRESS_LLM_API_URL,
        ...EMBEDDER_ENV,
      },
      hasKey: false,
      embedder: "local",
      rejected,
    };
  }

  // KEYED, ANTHROPIC (cinatra#2591 deliverable 2). Extraction rides the
  // Anthropic key; embeddings CANNOT — Anthropic publishes no embeddings API,
  // which is the whole reason the local floor exists. So this arm is the one
  // the embedder floor was built for: extraction hosted, ranking local, exactly
  // ONE vendor in the install.
  //
  // OPENAI_API_KEY is written as well, NOT with the Anthropic key: it carries the
  // local embedder's placeholder, because graphiti_core reads it during init. So
  // the Anthropic credential stays on exactly one variable.
  if (provider === "anthropic") {
    return {
      env: {
        LLM__PROVIDER: "anthropic",
        LLM__MODEL: model,
        [GRAPHITI_ANTHROPIC_KEY_NAME]: usable,
        // config.yaml already carries the real Anthropic base URL (it has no
        // no-egress default to undo — an Anthropic block with a local URL could
        // never serve anything), so it is not restated here.
        ...EMBEDDER_ENV,
        OPENAI_API_KEY: LOCAL_EMBEDDER_PLACEHOLDER_KEY,
      },
      hasKey: true,
      embedder: "local",
      rejected: null,
    };
  }

  // KEYED, OPENAI. The key is for extraction only. The base URL is restated:
  // config.yaml defaults it to the no-egress local address so a bare
  // `docker compose up` cannot talk to a vendor, and a configured install must
  // put the real endpoint back explicitly.
  return {
    env: {
      LLM__PROVIDER: "openai",
      LLM__MODEL: model,
      LLM__PROVIDERS__OPENAI__API_KEY: usable,
      LLM__PROVIDERS__OPENAI__API_URL: HOSTED_LLM_API_URL,
      ...EMBEDDER_ENV,
      OPENAI_API_KEY: usable,
    },
    hasKey: true,
    embedder: "local",
    rejected: null,
  };
}

/** Every variable name ANY arm can emit — the union across keyless, keyed-OpenAI
 *  and keyed-Anthropic. It is the set `docker-compose.yml` declares under the
 *  graphiti service's `environment:`, and the set this script sets anew,
 *  every one of them, under the names compose reads them from.
 *
 *  Every one is the point: merging would leave any setting THIS arm does not
 *  emit holding an inherited value. What the container gets is the resolver's
 *  answer, whole, and nothing else.
 *
 *  A suite asserts this list is exactly the union of the three arms, so a new
 *  variable cannot be added to `buildGraphitiEnv` and silently keep an inherited value. */
export const GRAPHITI_GENERATED_NAMES = [
  "EMBEDDER__DIMENSIONS",
  "EMBEDDER__MODEL",
  "EMBEDDER__PROVIDER",
  "EMBEDDER__PROVIDERS__OPENAI__API_KEY",
  "EMBEDDER__PROVIDERS__OPENAI__API_URL",
  "LLM__MODEL",
  "LLM__PROVIDER",
  "LLM__PROVIDERS__ANTHROPIC__API_KEY",
  "LLM__PROVIDERS__OPENAI__API_KEY",
  "LLM__PROVIDERS__OPENAI__API_URL",
  "OPENAI_API_KEY",
];

/** The variable the generated file reads a container setting from. A name of
 *  our own, so that no shell and no `.env` file supplies it by accident. */
export const composeVariableName = (name) => `CINATRA_KG_${name}`;

/** The compose file the generator writes to the command's standard input. It
 *  holds references only, never a value. */
export const composeOverrideText = () =>
  [
    "services:",
    "  graphiti:",
    "    environment:",
    ...GRAPHITI_GENERATED_NAMES.map(
      (name) => `      ${name}: \${${composeVariableName(name)}:?set by npm run kg:up}`,
    ),
    "",
  ].join("\n");

/** The compose files of each start, in the order compose reads them. */
const INDEXER_FILES = {
  development: ["docker-compose.yml", "docker-compose.dev.yml"],
  production: ["docker-compose.yml"],
};

/** The only two commands this script runs. The file on standard input comes
 *  last, as a later file wins. */
export const indexerStartCommand = (start, { keep = false } = {}) => [
  "docker",
  "compose",
  ...INDEXER_FILES[start].flatMap((file) => ["-f", file]),
  "-f",
  "-",
  "up",
  "-d",
  // Creates a missing container and leaves an existing one as it is.
  ...(keep ? ["--no-recreate"] : []),
  "graphiti",
];

/** The one road to name in every message about handing over the key. */
const USE_KG_UP = "Run `npm run kg:up` (production: `npm run kg:up:prod`).";

/** The subtree no generated file may ever land in. */
export const FORBIDDEN_WRITE_DIR = path.join(repoRoot, "docker");

/** The file the OLD road wrote, and the temp siblings its atomic replace could
 *  leave behind. Swept on every run. */
export const LEGACY_ENV_DIR = path.join(repoRoot, "docker", "graphiti");
export const LEGACY_ENV_BASENAME = ".graphiti.env";

// Does this dotenv text carry a usable credential? Pure (no IO).
//
// It used to answer "preserve or rewrite the file?". There is no file to
// preserve any more, so it answers the one question that outlived it: is the
// stale artifact this run is about to delete carrying a real key — i.e. does the
// operator have a credential to consider exposed, or merely a stale template?
export function carriesMaterializedKey(existingContents) {
  const parsed = parseDotenv(existingContents ?? "");
  // Scans BOTH providers' key variables (cinatra#2591): a file written for an
  // Anthropic install carries its credential only on the Anthropic variable, and
  // scanning the OpenAI ones alone would read that file as keyless.
  return GRAPHITI_ALL_KEY_NAMES.some((name) => {
    const value = typeof parsed[name] === "string" ? parsed[name].trim() : "";
    // The keyless shape is not empty (it carries the boot sentinel and the
    // local-embedder placeholder), so "is a key materialized" cannot be "is
    // anything present". Both known non-credentials are excluded BY VALUE.
    if (!value) return false;
    if (value === GRAPHITI_NO_LLM_SENTINEL) return false;
    if (value === LOCAL_EMBEDDER_PLACEHOLDER_KEY) return false;
    return true;
  });
}

// Serialize to dotenv text (bare values — a dotenv parser treats the post-`=`
// remainder as the literal value; quoting would embed the quotes).
export function serializeDotenv(env) {
  const header =
    "# GENERATED by scripts/gen-graphiti-env.mjs — DO NOT EDIT.\n" +
    "# The NON-SECRET wiring the knowledge-graph indexer runs with. Provider\n" +
    "# credentials are NOT here and never will be: they reach the container\n" +
    "# through the environment of the `docker compose` command that creates it.\n";
  const body = Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  return `${header}${body}${body ? "\n" : ""}`;
}

/**
 * Refuse to write anything key-shaped. Throws rather than returning a verdict:
 * a guard whose result can be ignored is decoration.
 *
 * The message names the SHAPE and the LINE, never the value — an error message
 * ends up in a terminal, a CI log and a bug report.
 *
 * @param {string} text
 * @param {string} label  what is being written, for the message
 */
export function assertNoKeyShapedValue(text, label = "the generated file") {
  const lines = findKeyShapedLines(text);
  if (lines.length === 0) return;
  const where = lines.map(({ label: shape, line }) => `line ${line} (${shape})`).join(", ");
  throw new Error(
    `[gen-graphiti-env] REFUSED to write ${label}: it carries a key-shaped value at ${where}. ` +
      "A provider credential reaches the indexer through the process environment of the " +
      "`docker compose` command that creates the container, never through a file.",
  );
}

/**
 * Refuse to write a credential the SHAPES cannot see.
 *
 * `assertNoKeyShapedValue` asks "does this text look like a key?", which is the
 * right question for a file somebody else wrote. It is the wrong question for
 * OUR OWN template: a provider key does not have to look like `sk-…` — an
 * Azure-hosted OpenAI deployment, a gateway, or a self-hosted vendor issues
 * opaque values that match no prefix. Serializing a keyed arm and asking only
 * "does it look like a key?" would write such a value out in clear and call it
 * a template.
 *
 * So the template is judged by what the VARIABLES MEAN, with the same reader
 * that decides whether a swept file carried a credential: any of the provider
 * key variables holding anything other than the two named sentinels is a
 * credential, whatever it looks like.
 *
 * @param {string} text
 * @param {string} label  what is being written, for the message
 */
export function assertNoMaterializedKey(text, label = "the generated file") {
  if (!carriesMaterializedKey(text)) return;
  throw new Error(
    `[gen-graphiti-env] REFUSED to write ${label}: it carries a provider credential on one of ` +
      `${GRAPHITI_ALL_KEY_NAMES.join(", ")}. \`--write-env\` materializes the NON-SECRET ` +
      "wiring only; a credential reaches the indexer through the process environment of the " +
      "`docker compose` command that creates the container, never through a file.",
  );
}

/**
 * Refuse any output path under `docker/`. Structural, and stricter than the
 * content check on purpose: a file there is read by compose and outlives the
 * containers, so it is the wrong home for generated configuration whether or
 * not today's content happens to be secret-free.
 *
 * @param {string} outPath
 */
export function assertWritablePath(outPath) {
  const lexical = path.resolve(outPath);
  // PHYSICAL, not lexical. `path.resolve` alone reads a symlinked parent as the
  // path the caller typed, so `/tmp/inspect/.graphiti.env` whose `inspect` is a
  // link into `docker/graphiti/` would pass a lexical check and land in the
  // subtree anyway. The nearest ancestor that EXISTS is the one that can be a
  // link, so that is the one resolved; the remainder is re-joined onto it.
  const resolved = physicalPath(lexical);
  const forbiddenReal = physicalPath(FORBIDDEN_WRITE_DIR);
  for (const [candidate, forbiddenDir] of [
    [lexical, FORBIDDEN_WRITE_DIR],
    [resolved, forbiddenReal],
  ]) {
    const forbidden = `${forbiddenDir}${path.sep}`;
    if (candidate === forbiddenDir || candidate.startsWith(forbidden)) {
      throwForbiddenWrite(candidate);
    }
  }
}

/**
 * `outPath` with every existing symlinked ancestor resolved to where it really
 * points. A path whose ancestors do not exist yet resolves as far as it can —
 * which is exactly right: what does not exist cannot be a link.
 *
 * @param {string} target  an already-absolute path
 * @returns {string}
 */
function physicalPath(target) {
  let head = target;
  const tail = [];
  for (;;) {
    try {
      return path.join(realpathSync(head), ...tail);
    } catch {
      const parent = path.dirname(head);
      // The filesystem root does not exist? Nothing left to resolve.
      if (parent === head) return target;
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

/**
 * @param {string} resolved
 * @returns {never}
 */
function throwForbiddenWrite(resolved) {
  throw new Error(
    `[gen-graphiti-env] REFUSED to write ${resolved}: nothing generated may live under ` +
      "docker/. That subtree is read by compose and outlives every container, branch and " +
      "checkout; scripts/ci/no-keys-in-docker-tree.mjs is the gate that keeps it clean.",
  );
}

/**
 * Delete the artifacts of the OLD road, on every run, and say what was there.
 *
 * A file that carried a real credential is announced LOUDLY: the operator's key
 * has been sitting in clear on this disk, possibly since before this change
 * landed, and "it is gone now" is not the whole story — they have to decide
 * whether to rotate it. A keyless leftover is removed quietly, because there is
 * nothing for them to act on.
 *
 * @param {{dir?: string, log?: (m: string) => void, warn?: (m: string) => void}} options
 * @returns {{ removed: string[], keyBearing: string[] }}
 */
export function sweepLegacyEnvFiles({
  dir = LEGACY_ENV_DIR,
  log = console.log,
  warn = console.warn,
} = {}) {
  const removed = [];
  const keyBearing = [];
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    // No directory, nothing to sweep. Not an error: a checkout that never ran
    // the old road has none of this.
    return { removed, keyBearing };
  }
  for (const name of entries) {
    // The file itself plus the `.tmp-<pid>` siblings the old atomic replace
    // could strand — both are covered by the same gitignore glob, and both
    // could hold a credential.
    if (name !== LEGACY_ENV_BASENAME && !name.startsWith(`${LEGACY_ENV_BASENAME}.tmp-`)) continue;
    const full = path.join(dir, name);
    let contents = "";
    try {
      contents = readFileSync(full, "utf8");
    } catch {
      contents = "";
    }
    const carried = containsKeyShapedValue(contents) || carriesMaterializedKey(contents);
    try {
      rmSync(full, { force: true });
    } catch (err) {
      warn(
        `[gen-graphiti-env] could not remove ${full} (${
          err instanceof Error ? err.constructor.name : "unknown error"
        }). Delete it by hand: nothing reads it any more.`,
      );
      continue;
    }
    removed.push(full);
    if (carried) keyBearing.push(full);
  }

  if (keyBearing.length > 0) {
    warn(
      `[gen-graphiti-env] REMOVED ${keyBearing.join(", ")} — ${
        keyBearing.length === 1 ? "it carried" : "they carried"
      } a provider credential in CLEAR on this disk. Nothing reads that file any more (the ` +
        "indexer gets its key from the environment of the compose command that creates it), " +
        "but the key was at rest here: treat it as exposed and rotate it in the app if that " +
        "matters for your install.",
    );
  } else if (removed.length > 0) {
    log(
      `[gen-graphiti-env] removed ${removed.join(", ")} — a leftover from the old road; ` +
        "it carried no credential and nothing reads it any more.",
    );
  }
  return { removed, keyBearing };
}

/**
 * The environment the compose child runs with: this process's environment, with
 * every generated setting set anew under the names compose reads: what this arm
 * produced, and the keyless value where it emits none. All of them are set, so
 * the project's `.env` file supplies none.
 * Pure, and injectable, so a test can assert the whole shape without spawning.
 *
 * @param {Record<string, string>} env  what `buildGraphitiEnv` produced
 * @param {NodeJS.ProcessEnv} baseEnv
 * @returns {Record<string, string>}
 */
export function composeChildEnv(env, baseEnv = process.env) {
  const child = { ...baseEnv };
  const settings = {
    OPENAI_API_KEY: GRAPHITI_NO_LLM_SENTINEL,
    [GRAPHITI_ANTHROPIC_KEY_NAME]: GRAPHITI_NO_LLM_SENTINEL,
    ...buildGraphitiEnv(null).env,
    ...env,
  };
  for (const [name, value] of Object.entries(settings)) child[composeVariableName(name)] = value;
  return child;
}

/**
 * Resolve the key through the app's own resolver.
 *
 * Imported LAZILY and tolerantly: the resolver is TypeScript that reaches the
 * database, so (a) the unit tests can import the pure helpers above without it,
 * and (b) a bring-up whose database is not up yet degrades to "could not ask"
 * instead of crashing the bring-up.
 */
async function resolveKey() {
  try {
    const mod = await import("@/lib/knowledge-graph-indexing");
    // The application reads the saved key through its connector, so it is asked.
    const { askApplicationForIndexerKey } = await import("@/lib/indexer-request");
    let appRuns = true;
    const resolved = await mod.resolveKnowledgeGraphProviderKey(async () => {
      const answer = await askApplicationForIndexerKey();
      appRuns = answer.state !== "not-running";
      return answer;
    });
    return { ...resolved, appNotRunning: !appRuns };
  } catch (err) {
    // Class only — a resolver/DB error must never carry key material.
    const cls = err instanceof Error ? err.constructor.name : "unknown error";
    return {
      key: null,
      source: null,
      reason: `the app's provider-key resolver was not reachable (${cls})`,
      // Could not ask — so the guard must leave the running container alone.
      storedReadFailed: true,
    };
  }
}

/**
 * The default model the provider's own connector declares, from the generated
 * map of those declarations. It is a committed file, so neither the application
 * nor its database has to run. `undefined` when no connector declares one.
 */
export async function declaredModelOf(provider) {
  const { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: declarations } = await import(
    "@/lib/generated/extensions.server"
  );
  return Object.values(declarations).find((declared) => declared.provider === provider)?.models?.default;
}

/** Default child runner. Injectable so a test drives the decision without
 *  spawning a process. Compose's own output is the operator's output; `input`
 *  is the child's standard input. */
function runCommand(command, args, env, input) {
  const result = spawnSync(command, args, { stdio: ["pipe", "inherit", "inherit"], env, input });
  // A command that did not run is said in one sentence. EPIPE is not one: a
  // child that ends without reading its input still has its own status.
  if (result.error && result.error.code !== "EPIPE") {
    console.error(`[gen-graphiti-env] could not run \`${command}\` (${result.error.code}).`);
    return 1;
  }
  // A signalled child has a null status; report it as a failure, not a success.
  return typeof result.status === "number" ? result.status : 1;
}

/**
 * Resolve the provider key, report the state, sweep the old file, and — when a
 * start was asked for — start the indexer with the provider variables.
 *
 * @param {{
 *   resolveKey?: () => Promise<object>,
 *   readModel?: (provider: string) => Promise<string | undefined>,
 *   start?: "development"|"production"|null,
 *   run?: (command: string, args: string[], env: Record<string,string>, input?: string) => number,
 *   baseEnv?: NodeJS.ProcessEnv,
 *   writeEnvPath?: string | null,
 *   sweepDir?: string,
 *   log?: (msg: string) => void,
 *   warn?: (msg: string) => void,
 * }} options
 * @returns {Promise<{state: "configured"|"absent", embedder: "local",
 *                    keyCount: number, ran: boolean, status: number, wrote: boolean,
 *                    swept: string[], sweptKeyBearing: string[]}>}
 */
export async function generateGraphitiEnv({
  resolveKey: resolve = resolveKey,
  readModel = declaredModelOf,
  start = null,
  run = runCommand,
  baseEnv = process.env,
  writeEnvPath = null,
  sweepDir = LEGACY_ENV_DIR,
  log = console.log,
  warn = console.warn,
} = {}) {
  let resolved = await resolve();
  const provider = resolved.provider ?? "openai";
  const model = resolved.key ? await readModel(provider) : undefined;
  if (resolved.key && !model) {
    // A key without a model extracts nothing, so the start is an honest keyless one.
    resolved = { ...resolved, key: null, reason: `no connector declares a default model for ${provider}` };
  }
  const { env, hasKey, embedder, rejected } = buildGraphitiEnv(resolved.key, provider, model);

  if (rejected === "control-character") {
    warn(
      "[gen-graphiti-env] REFUSED: the resolved provider key contains a control character " +
        "(a newline or similar). Environment values are handed to the container one by one, " +
        "but a value carrying a newline is corrupt on every road it could take — it would " +
        "truncate the credential or inject an extra variable. Re-save the key in the app " +
        "without stray whitespace.",
    );
  }

  // Always, before anything else: the old road's artifact does not get to
  // outlive this run.
  const { removed: swept, keyBearing: sweptKeyBearing } = sweepLegacyEnvFiles({
    dir: sweepDir,
    log,
    warn,
  });

  // Opt-in, secret-free template for inspection. Both guards apply, and both
  // THROW: a refusal that only warned would leave the caller believing a file
  // it asked for exists.
  let wrote = false;
  if (writeEnvPath) {
    assertWritablePath(writeEnvPath);
    const text = serializeDotenv(env);
    // Both readers, because they catch different things: the SHAPES catch a
    // credential wherever it sits in the text, and the VARIABLE SEMANTICS catch
    // an opaque credential that matches no shape at all.
    assertNoKeyShapedValue(text, path.resolve(writeEnvPath));
    assertNoMaterializedKey(text, path.resolve(writeEnvPath));
    mkdirSync(path.dirname(path.resolve(writeEnvPath)), { recursive: true });
    // ATOMIC replace, 0600, same directory — a reader sees the old file or the
    // new one, never a truncated one. Kept from the old writer: the content is
    // secret-free now, but a half-written configuration is still a bad thing to
    // hand a container.
    const outPath = path.resolve(writeEnvPath);
    const tmpPath = `${outPath}.tmp-${process.pid}`;
    try {
      writeFileSync(tmpPath, text, { mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, outPath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best effort.
      }
      throw err;
    }
    wrote = true;
    log(
      `[gen-graphiti-env] wrote the NON-SECRET wiring to ${outPath} ` +
        `(${Object.keys(env).length} vars, 0600). It carries no credential and nothing ` +
        "reads it — it is for your eyes.",
    );
  }

  // THE GUARD, on the exec rather than on a file.
  //
  //   could not ask + NOTHING to offer  → leave the running container alone.
  //   could not ask + a FALLBACK key    → apply it, and say that it is one.
  //   the answer is no                  → reaches the container.
  //
  // A refused key (a control character) is "nothing to offer" whatever else
  // resolved: the value it degraded to is the keyless shape, and pushing that
  // over a container that may be running a good key is exactly the clobber this
  // guard exists to prevent.
  const couldNotAsk = resolved.storedReadFailed === true || rejected !== null;
  const holdBack = couldNotAsk && (!hasKey || rejected !== null);

  let ran = false;
  let status = 0;
  if (start) {
    if (holdBack && rejected === null) {
      // The whole-stack start leaves the indexer out, so this is what creates a
      // missing one; one that runs with a saved key has to stay as it is.
      warn(
        resolved.appNotRunning
          ? `[gen-graphiti-env] ${resolved.reason}. A knowledge-graph indexer that exists is ` +
              "left as it is; a missing one is started without a key."
          : "[gen-graphiti-env] NOT recreating the knowledge-graph indexer this run — " +
              `the stored provider configuration could not be read (${resolved.reason}), and ` +
              "there is no key to put in its place. An indexer that exists is left as it is; " +
              `a missing one is started without a key. Once the cause is fixed: ${USE_KG_UP}`,
      );
      const [bin, ...args] = indexerStartCommand(start, { keep: true });
      status = run(bin, args, composeChildEnv(env, baseEnv), composeOverrideText());
      ran = true;
      // Nothing below holds for a start that kept what is there.
      if (status === 0) return { state: "absent", embedder, keyCount: 0, ran, status, wrote, swept, sweptKeyBearing };
    } else if (holdBack) {
      warn(
        "[gen-graphiti-env] NOT recreating the knowledge-graph indexer this run — " +
          `the stored provider configuration could not be used (${resolved.reason}), and ` +
          "there is no key to put in its place. The indexer was neither changed nor started. " +
          `Once the cause is fixed: ${USE_KG_UP}`,
      );
    } else {
      if (couldNotAsk) {
        warn(
          "[gen-graphiti-env] using the ENVIRONMENT fallback: the stored provider " +
            `configuration could not be read this run (${resolved.reason}). That is the ` +
            "first-bring-up case the fallback exists for, so the start gets that key. " +
            "An indexer that ran on a stored key and is recreated by it is now on the " +
            `environment one. Once the application runs: ${USE_KG_UP}`,
        );
      }
      const [bin, ...args] = indexerStartCommand(start);
      status = run(bin, args, composeChildEnv(env, baseEnv), composeOverrideText());
      ran = true;
    }
  }

  const result = {
    state: hasKey ? "configured" : "absent",
    embedder,
    keyCount: hasKey ? Object.keys(env).length : 0,
    ran,
    status,
    wrote,
    swept,
    sweptKeyBearing,
  };

  // After a failed start, what the indexer holds is not known.
  if (status !== 0) {
    warn(
      `[gen-graphiti-env] ${hasKey ? "a" : "no"} knowledge-graph provider key was resolved — ` +
        `${resolved.reason}. The start of the indexer ended with status ${status}, so whether ` +
        `the indexer holds these settings is not known. ${USE_KG_UP}`,
    );
    return result;
  }

  if (hasKey) {
    log(
      `[gen-graphiti-env] knowledge-graph provider key CONFIGURED — ${resolved.reason} ` +
        `(provider: ${provider}; model: ${model}; ${Object.keys(env).length} vars; ` +
        `embedder: ${embedder}). ` +
        (ran
          ? "It was handed to the compose command in its process environment; no file holds it."
          : `Nothing was handed to the indexer. ${USE_KG_UP}`),
    );
    return result;
  }
  if (!ran) {
    warn(
      `[gen-graphiti-env] no knowledge-graph provider key to hand over — ${resolved.reason}. ` +
        "This run did not touch the indexer container: one that runs keeps the settings it " +
        `was created with. ${USE_KG_UP}`,
    );
    return result;
  }
  warn(
    `[gen-graphiti-env] knowledge-graph EXTRACTION is OFF — ${resolved.reason}. ` +
      "Episodes are accepted by the indexer and then dropped (extraction runs before the " +
      "graph write), so no entities or facts are extracted. Rows ARE still seeded as " +
      "deterministic anchor nodes and ranked on the LOCAL embedder, so recall over your own " +
      "rows keeps working — what you lose is extracted entities and relationships. " +
      `Configure an OpenAI provider key in the app, then: ${USE_KG_UP}`,
  );
  return result;
}

/**
 * Read this script's own options; every other word is an error. Pure, so the
 * contract is testable without running anything.
 *
 * @param {string[]} argv  arguments AFTER the script path
 */
export function parseArgs(argv) {
  const usage = "Usage: gen-graphiti-env.mjs [--write-env <path>] [--start development|production]";
  let writeEnvPath = null;
  let start = null;
  for (let i = 0; i < argv.length; i += 2) {
    const [option, value] = [argv[i], argv[i + 1]];
    if (option === "--write-env" && writeEnvPath === null) {
      // A word that starts with a dash is an option or `--`, not a path.
      if (!value?.trim() || value.startsWith("-")) {
        throw new Error("[gen-graphiti-env] --write-env needs a path.");
      }
      writeEnvPath = value;
    } else if (option === "--start" && start === null && Object.hasOwn(INDEXER_FILES, value ?? "")) {
      start = value;
    } else {
      throw new Error(`[gen-graphiti-env] unknown option or value at ${option}. ${usage}`);
    }
  }
  return { writeEnvPath, start };
}

// Only run main when invoked directly (not when imported by tests).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { writeEnvPath, start } = parseArgs(process.argv.slice(2));
  const result = await generateGraphitiEnv({ writeEnvPath, start });
  // The child's status is this script's status: it stands in for `docker
  // compose` in an `&&` chain, so a failed bring-up must stop that chain.
  process.exit(result.status);
}
