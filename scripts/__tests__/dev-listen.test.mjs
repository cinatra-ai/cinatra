// The addresses the development server listens on (cinatra#6989): the setting,
// the launcher run for real with a stub `next`, and the relay for containers.

import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEV_LISTEN_ENV_VAR,
  IPV4_FIRST_NODE_OPTION,
  containerRoadAddress,
  isDockerBridgePeer,
  isPortInUse,
  openContainerRoad,
  resolveDevListen,
  resolveDevPort,
} from "../lib/dev-listen.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server that answers with its name, the address of its caller and what it got. */
const serve = async (name, port = 0, address = "127.0.0.1") => {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (data) => socket.end(`${name} ${socket.remoteAddress} ${data}`));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, address, resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
};

const freePort = async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

/** What a caller gets: the answer, or the error code. */
const ask = (host, port) =>
  new Promise((resolve) => {
    let answer = "";
    const socket = net.connect({ host, port }, () => socket.write("hello"));
    socket.on("data", (data) => (answer += data));
    socket.on("error", (error) => (answer = error.code));
    socket.on("close", () => resolve(answer));
  });

describe("where the development server listens", () => {
  it("is this computer only by default", () => {
    const local = { mode: "local", address: "127.0.0.1" };
    expect(resolveDevListen()).toEqual(local);
    expect(resolveDevListen({ processEnv: { [DEV_LISTEN_ENV_VAR]: " " }, envFileValues: [undefined, ""] })).toEqual(local);
  });

  it("is the network when the setting says so, in the shell or in .env.local", () => {
    expect(resolveDevListen({ processEnv: { [DEV_LISTEN_ENV_VAR]: "network" } })).toEqual({ mode: "network" });
    expect(resolveDevListen({ envFileValues: [undefined, "network"] })).toEqual({ mode: "network" });
  });

  it("refuses a value it does not know", () => {
    expect(() => resolveDevListen({ envFileValues: ["0.0.0.0"] })).toThrow(/CINATRA_DEV_LISTEN="0\.0\.0\.0" is not an accepted value/);
  });

  it.each([[["-H", "192.0.2.1"]], [["-H192.0.2.1"]], [["--hostname", "192.0.2.1"]], [["--webpack", "--hostname=192.0.2.1"]]])(
    "is the hostname on the command line: %j",
    (forwardedArgs) => {
      expect(resolveDevListen({ envFileValues: ["network"], forwardedArgs })).toEqual({ mode: "stated", address: "192.0.2.1" });
    },
  );

  it("reads the port the way `next dev` does", () => {
    expect(resolveDevPort()).toBe(3000);
    expect(resolveDevPort({ processEnv: { PORT: "3107" } })).toBe(3107);
    for (const forwardedArgs of [["-p", "3108"], ["-p3108"], ["--port", "3108"], ["--webpack", "--port=3108"]]) {
      expect(resolveDevPort({ processEnv: { PORT: "3107" }, forwardedArgs })).toBe(3108);
    }
  });

  it("knows a port in use from a free one", async () => {
    expect(await isPortInUse(await serve("other"), "127.0.0.1")).toBe(true);
    expect(await isPortInUse(await freePort(), "127.0.0.1")).toBe(false);
    expect(await isPortInUse(Number.NaN, "127.0.0.1")).toBe(false);
  });
});

describe("dev-server.mjs, run for real with a stub next", () => {
  // Reports what it was handed. With LISTEN=1 it then serves like `next dev`.
  const STUB = `#!/usr/bin/env node
const { NODE_OPTIONS = "", PORT, LISTEN } = process.env;
console.log("STUB=" + JSON.stringify({ argv: process.argv.slice(2), nodeOptions: NODE_OPTIONS, port: PORT }));
if (LISTEN) require("node:net").createServer((s) => { s.on("error", () => {}); s.once("data", () => s.end("next")); }).listen(Number(PORT), "127.0.0.1");
`;

  /**
   * Start a copy of the launcher in a directory of its own. The launcher also
   * reads the `.env.local` beside its own scripts, so the one of the checkout
   * would otherwise decide the case.
   */
  const launch = ({ port, envLocal = "", args = [], env = {} }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinatra-6989-dev-"));
    mkdirSync(path.join(dir, "scripts", "lib"), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, "scripts", "dev-server.mjs"), path.join(dir, "scripts", "dev-server.mjs"));
    for (const file of readdirSync(path.join(REPO_ROOT, "scripts", "lib")).filter((name) => name.endsWith(".mjs"))) {
      copyFileSync(path.join(REPO_ROOT, "scripts", "lib", file), path.join(dir, "scripts", "lib", file));
    }
    mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", ".bin", "next"), STUB);
    chmodSync(path.join(dir, "node_modules", ".bin", "next"), 0o755);
    writeFileSync(path.join(dir, ".env.local"), envLocal);

    const childEnv = { ...process.env, CINATRA_SKIP_DEV_PREFLIGHT: "1", NODE_OPTIONS: "", PORT: String(port), ...env };
    delete childEnv[DEV_LISTEN_ENV_VAR];
    delete childEnv.CINATRA_DEV_SOURCE_MAPS;
    const launcher = spawn(process.execPath, [path.join(dir, "scripts", "dev-server.mjs"), ...args], { cwd: dir, env: childEnv });
    const run = { launcher, output: "" };
    for (const stream of [launcher.stdout, launcher.stderr]) stream.on("data", (chunk) => (run.output += chunk));
    run.closed = new Promise((resolve) => launcher.on("close", resolve));
    run.next = () => JSON.parse(/^STUB=(.*)$/m.exec(run.output)?.[1] ?? "null");
    cleanups.push(async () => {
      launcher.kill("SIGTERM");
      await run.closed;
      rmSync(dir, { recursive: true, force: true });
    });
    return run;
  };

  it("hands next a loopback hostname and the port by default", async () => {
    const port = await freePort();
    const run = launch({ port });
    await run.closed;
    expect(run.next()).toEqual({
      argv: ["dev", "--hostname", "localhost"],
      nodeOptions: IPV4_FIRST_NODE_OPTION,
      port: String(port),
    });
    expect(run.output).toContain("listening on this computer only (127.0.0.1)");
  });

  it("hands next no hostname when .env.local opens the server to the network, and says so", async () => {
    const run = launch({ port: await freePort(), envLocal: `${DEV_LISTEN_ENV_VAR}=network\n` });
    await run.closed;
    expect(run.next()).toMatchObject({ argv: ["dev"], nodeOptions: "" });
    expect(run.output).toContain("the server listens on every network interface");
  });

  it("adds nothing to a hostname on the command line", async () => {
    const run = launch({ port: await freePort(), args: ["-H", "127.0.0.1"] });
    await run.closed;
    expect(run.next()).toMatchObject({ argv: ["dev", "-H", "127.0.0.1"], nodeOptions: "" });
  });

  it("stops at a value it does not know before next starts", async () => {
    const run = launch({ port: await freePort(), envLocal: `${DEV_LISTEN_ENV_VAR}=yes\n` });
    expect(await run.closed).toBe(1);
    expect(run.output).toContain('CINATRA_DEV_LISTEN="yes" is not an accepted value');
    expect(run.next()).toBeNull();
  });

  it.each(["127.0.0.1", "0.0.0.0"])("stops when another program listens on the port (%s)", async (address) => {
    // Only Linux refuses a loopback listener beside one on every interface.
    if (address === "0.0.0.0" && process.platform !== "linux") return;
    const port = await serve("other", 0, address);
    const run = launch({ port });
    expect(await run.closed).toBe(1);
    expect(run.output).toContain(`Port ${port} is in use by another program: stop it, or set PORT to a free port`);
    expect(run.next()).toBeNull();
  });

  const road = containerRoadAddress();
  it.runIf(road)("opens the relay when the server answers, and closes it with the server", async () => {
    const port = await freePort();
    const run = launch({ port, env: { LISTEN: "1" } });
    await expect.poll(() => run.output, { timeout: 30_000 }).toContain(`reach the server at host.docker.internal:${port}`);
    expect(await ask("127.0.0.1", port)).toBe("next");
    // This caller is not a container, unless one runs on the default network.
    expect(["", "ECONNRESET", "next"]).toContain(await ask(road, port));
    run.launcher.kill("SIGTERM");
    await run.closed;
    expect(await ask(road, port)).toBe("ECONNREFUSED");
  }, 60_000);
});

describe("the relay for containers", () => {
  const open = async (options) => {
    const relay = await openContainerRoad({ port: 0, ...options });
    cleanups.push(() => new Promise((resolve) => relay.close(resolve)));
    return relay.address().port;
  };

  it("knows a container from another computer", () => {
    const read = () => ({
      eth0: [{ family: "IPv4", address: "192.0.2.7", cidr: "192.0.2.7/24" }],
      docker0: [
        { family: "IPv4", address: "172.17.0.1", cidr: "172.17.0.1/16" },
        { family: "IPv6", address: "fe80::1", cidr: "fe80::1/64" },
      ],
      "br-0123456789ab": [{ family: "IPv4", address: "172.18.0.1", cidr: "172.18.0.1/16" }],
      "br-lan": [{ family: "IPv4", address: "172.19.0.1", cidr: "172.19.0.1/16" }],
    });
    for (const peer of ["172.17.0.2", "172.18.255.9"]) expect(isDockerBridgePeer(peer, read), peer).toBe(true);
    for (const peer of ["192.0.2.9", "172.19.0.2", "203.0.113.5", "::1", "", undefined]) {
      expect(isDockerBridgePeer(peer, read), String(peer)).toBe(false);
    }
    const unreadable = () => {
      throw new Error("EMFILE");
    };
    expect(isDockerBridgePeer("172.17.0.2", unreadable)).toBe(false);
  });

  it("disconnects a caller that is not a container", async () => {
    const port = await open({ address: "127.0.0.1", targetPort: await serve("next") });
    expect(["", "ECONNRESET"]).toContain(await ask("127.0.0.1", port));
  });

  // 127.0.0.2 stands in for the bridge address: Linux answers on all of 127/8.
  it.runIf(process.platform === "linux")("carries a request on from its own address, and the answer back", async () => {
    const port = await open({ address: "127.0.0.2", targetPort: await serve("next"), isContainer: () => true });
    expect(await ask("127.0.0.2", port)).toBe("next 127.0.0.2 hello");
  });
});
