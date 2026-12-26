import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const script = resolve(import.meta.dirname, "../../lib/pull-images.sh");
const docker = `#!/bin/sh
case "$1" in
  image) [ "$ERROR" = present ]; exit $? ;;
  pull) printf x >> pulls ;;
  *) exit 2 ;;
esac
if [ "$ERROR" != always ] && [ "$(cat pulls)" != x ]; then exit 0; fi
if [ "$ERROR" = hang ]; then exec sleep 5; fi
echo "$ERROR" >&2
exit 1
`;

for (const [error, pulls, status] of [
  ["connection reset", 2, 0],
  ["always", 4, 1],
  ["401 Unauthorized", 1, 1],
  ["unauthorized: authentication required", 1, 1],
  ["pull access denied for example, repository does not exist", 1, 1],
  ["403 Forbidden", 2, 0],
  ["unexpected status code: 403", 2, 0],
  ["failed to copy: short read: expected 403 bytes but got 0: unexpected EOF", 2, 0],
  ["manifest unknown", 1, 1],
  ["denied: requested access to the resource is denied", 1, 1],
  ["429 Too Many Requests", 2, 0],
  ["present", 0, 0],
  ["hang", 2, 0],
]) {
  test(error, (t) => {
    if (error === "hang" && spawnSync("sh", ["-c", "command -v timeout"]).status !== 0)
      return t.skip("timeout unavailable");
    const cwd = mkdtempSync(join(tmpdir(), "pull-images-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "docker"), docker, { mode: 0o755 });
    writeFileSync(join(cwd, "pulls"), "");
    const { status: actual, stderr } = spawnSync("bash", [script, "example"], {
      cwd, encoding: "utf8",
      env: {
        PATH: `${cwd}:${process.env.PATH}`, ERROR: error, RUNNER_TEMP: cwd,
        PULL_IMAGES_PAUSES: "0 0 0", PULL_IMAGES_TIMEOUT: "1",
      },
    });
    assert.equal(actual, status, stderr);
    assert.equal(readFileSync(join(cwd, "pulls"), "utf8").length, pulls, stderr);
    if (error === "hang") assert.match(stderr, /timeout after 1s/);
  });
}
