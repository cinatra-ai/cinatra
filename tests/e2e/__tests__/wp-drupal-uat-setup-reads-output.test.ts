import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The WordPress and Drupal assistant suite's global setup runs in the Playwright
// runner, which is also the only reader of the dev server's output pipe. A setup
// that blocks its process leaves that pipe unread; the server then stops inside a
// log write once the pipe is full and never finishes the wiring the setup waits
// for. This test puts a server stand-in in that position: it writes far more than
// a pipe holds and reports the wiring only afterwards.
//
// red-first-expect: widget config not wired after 30 attempts

vi.mock("@playwright/test", () => ({ request: {} }));
// The setup writes the seed file and then, once the widget is wired, reads the
// development account. Neither belongs to this test: writes go nowhere and the
// first read ends the run.
vi.mock("node:fs", async (importActual) => ({
  ...(await importActual<typeof import("node:fs")>()),
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  readFileSync: () => {
    throw new Error("no file in this test");
  },
}));

const DOCKER_STAND_IN = `#!/bin/sh
case "$*" in
  *cinatra_url*) value=http://localhost:3000 ;;
  *api_key*) value=cnx_stand-in ;;
  *instance_id*) value=instance ;;
  *) echo 1; exit 0 ;;
esac
if [ -e "$UAT_TEST_WIRED_FILE" ]; then echo "$value"; fi
`;

// 4 MiB of log lines first, then the wiring.
const SERVER_STAND_IN = `
const fs = require("node:fs");
const line = "x".repeat(1023) + "\\n";
for (let i = 0; i < 4096; i += 1) fs.writeSync(1, line);
fs.writeFileSync(process.env.UAT_TEST_WIRED_FILE, "");
`;

let dir: string;
let server: ChildProcess | undefined;
let fs: typeof import("node:fs");

beforeEach(async () => {
  fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const os = await import("node:os");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "uat-setup-"));
  fs.writeFileSync(path.join(dir, "docker"), DOCKER_STAND_IN, { mode: 0o755 });
  // A setup that waits through the `sleep` program gets its attempts over with.
  fs.writeFileSync(path.join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
  vi.stubEnv("UAT_TEST_WIRED_FILE", path.join(dir, "wired"));
  vi.stubEnv("E2E_WP_DRUPAL_PORT", "3000");
});

afterEach(() => {
  server?.kill("SIGKILL");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("keeps reading the dev server's output while it waits for the widget wiring", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const { default: globalSetup } = await import("../wp-drupal-uat/global-setup");

  server = spawn(process.execPath, ["-e", SERVER_STAND_IN], { stdio: ["ignore", "pipe", "inherit"] });
  server.stdout?.resume();

  // The step after the wiring: reached only when the wiring was seen.
  await expect(globalSetup()).rejects.toThrow("dev UAT actor not found");
  expect(log.mock.calls.flat().join("\n")).toContain("widget config wired");
}, 60_000);
