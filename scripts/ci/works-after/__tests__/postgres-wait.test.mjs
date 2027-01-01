// The image's setup server accepts socket connections before the real server starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const waits = [
  { file: "../upgrade-postgres.sh", call: "pg_wait db", tries: 45 },
  { file: "../lib.sh", call: "wa_wait_pg db postgres", tries: 30 },
  { file: "../../../upgrade/postgres-upgrade-major.sh", call: "pg_wait db", tries: 45 },
  { file: "../../upgrade-proof.sh", tries: 30 },
  { file: "../../prod-boot-e2e.sh", tries: 30 },
];

function extractWait({ file, call }) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const pattern = call
    ? new RegExp(`^${call.split(" ")[0]}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "gm")
    : /^for i in .*; do\n  if docker exec "\$PG" pg_isready .*\n[\s\S]*?^done$/gm;
  const matches = source.match(pattern);
  assert.equal(matches?.length, 1, `expected one Postgres wait in ${file}`);
  return call ? `${matches[0]}\n${call}` : matches[0];
}

const docker = `#!/bin/bash
set -eu
case "$#:$*" in
  "6:exec db pg_isready -U postgres -q")
    echo socket >> "$LOG"
    exit 0 ;;
  "8:exec db pg_isready -h 127.0.0.1 -U postgres -q")
    echo tcp >> "$LOG"
    [[ "$MODE" == late && $(wc -l < "$LOG") -ge 3 ]] ;;
  *)
    echo "unexpected docker $*" >> "$LOG"
    exit 2 ;;
esac
`;

for (const wait of waits) {
  for (const mode of ["late", "never"]) {
    test(`${wait.file} — TCP answers ${mode}`, (t) => {
      const body = extractWait(wait);
      const dir = mkdtempSync(join(tmpdir(), "postgres-wait-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const log = join(dir, "calls");
      writeFileSync(join(dir, "docker"), docker, { mode: 0o755 });
      writeFileSync(log, "");
      const result = spawnSync("bash", ["-eu", "-c", `
        PG=db
        SU=postgres
        SUPERUSER=postgres
        sleep() { :; }
        fail() { exit 42; }
        ${body}
      `], {
        encoding: "utf8",
        env: { PATH: `${dir}:${process.env.PATH}`, LOG: log, MODE: mode },
        timeout: 10000,
      });
      assert.ifError(result.error);
      const attempts = mode === "late" ? 3 : wait.tries;
      assert.equal(readFileSync(log, "utf8"), "tcp\n".repeat(attempts));
      assert.equal(result.status, mode === "late" ? 0 : wait.call ? 1 : 42, result.stderr);
    });
  }
}
