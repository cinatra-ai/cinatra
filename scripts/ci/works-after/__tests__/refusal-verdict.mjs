// The resolver's refusal of a hop, held to what a refusal has to say. The path tests
// and the Redis run of the works-after checks both take their expected text from here:
//   node refusal-verdict.mjs <service> <from> <to>   prints the verdict, or fails.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESOLVE = resolve(HERE, "../../../upgrade/resolve-transition.mjs");
// The two reasons resolveTransition gives for a service of the matrix.
const REASONS = ["unsupported", "explicitly-unsupported"];

/**
 * Fails unless the resolver refused this hop: exit code 3, and an output that is the
 * verdict and nothing else, names the service and the two versions, says that the hop
 * is not supported, and gives the reason. An empty line or an unrelated one is none.
 */
export function assertRefusal(status, stdout, [service, from, to]) {
  const why = `${service} ${from}->${to}`;
  assert.equal(status, 3, `${why}: the resolver has to end with exit code 3`);
  let v;
  try {
    v = JSON.parse(stdout);
  } catch {
    assert.fail(`${why}: the resolver refuses without a verdict: ${JSON.stringify(stdout)}`);
  }
  assert.deepEqual([v?.serviceId, v?.from, v?.to, v?.supported], [service, from, to, false], `${why}: no refusal of this hop: ${stdout}`);
  assert.ok(REASONS.includes(v.reason), `${why}: no reason for the refusal: ${stdout}`);
}

/** The verdict text with which the resolver refuses this hop. */
export function refusalVerdict(hop) {
  const r = spawnSync("node", [RESOLVE, ...hop], { encoding: "utf8" });
  assertRefusal(r.status, r.stdout, hop);
  return r.stdout;
}

// import.meta.url is the real path, also when the checkout is reached through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(refusalVerdict(process.argv.slice(2)));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
