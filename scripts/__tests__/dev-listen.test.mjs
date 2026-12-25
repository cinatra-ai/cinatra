// The addresses the development server listens on (cinatra#6989): the decision,
// the launcher run for real with a stub `next`, the framework's own listener,
// and the road for containers.

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  DEV_LISTEN_ENV_VAR,
  IPV4_FIRST_NODE_OPTION,
  containerRoadAddress,
  dockerHostGateway,
  isDockerBridgePeer,
  keepContainerRoad,
  localListenHostname,
  loopbackListener,
  openContainerRoad,
  resolveDevListen,
  resolveDevPort,
} from "../lib/dev-listen.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("where the development server listens", () => {
  it("is this computer only by default", () => {
    expect(resolveDevListen()).toBe("local");
    expect(resolveDevListen({ processEnv: { [DEV_LISTEN_ENV_VAR]: " " }, envFileValues: [undefined, ""] })).toBe("local");
  });

  it("is the network when the setting says so, in the shell or in .env.local", () => {
    expect(resolveDevListen({ processEnv: { [DEV_LISTEN_ENV_VAR]: "network" } })).toBe("network");
    expect(resolveDevListen({ envFileValues: [undefined, "network"] })).toBe("network");
  });

  it("refuses a value it does not know", () => {
    expect(() => resolveDevListen({ envFileValues: ["0.0.0.0"] })).toThrow(/CINATRA_DEV_LISTEN="0\.0\.0\.0" is not an accepted value/);
  });

  it.each([[["-H", "192.0.2.1"]], [["-H192.0.2.1"]], [["--hostname", "192.0.2.1"]], [["--hostname=192.0.2.1"]]])(
    "leaves a hostname on the command line alone: %j",
    (forwardedArgs) => {
      expect(resolveDevListen({ forwardedArgs })).toBe("stated");
    },
  );

  it("reads the port the way `next dev` does", () => {
    expect(resolveDevPort()).toBe(3000);
    expect(resolveDevPort({ processEnv: { PORT: "3107" } })).toBe(3107);
    for (const forwardedArgs of [["-p", "3108"], ["-p3108"], ["--port", "3108"], ["--port=3108"]]) {
      expect(resolveDevPort({ processEnv: { PORT: "3107" }, forwardedArgs })).toBe(3108);
    }
  });

  it("names the address itself where localhost is not 127.0.0.1", async () => {
    expect(await localListenHostname(async () => ({ address: "127.0.0.1" }))).toBe("localhost");
    expect(await localListenHostname(async () => ({ address: "::1" }))).toBe("127.0.0.1");
    expect(
      await localListenHostname(async () => {
        throw new Error("ENOTFOUND");
      }),
    ).toBe("127.0.0.1");
  });
});

/**
 * A copy of the launcher in a directory of its own, with `nextSource` as its
 * `next`. The launcher also reads `.env.local` beside its own scripts, so the
 * one of the checkout would otherwise decide the case.
 */
const makeLauncherCopy = (nextSource) => {
  const dir = mkdtempSync(path.join(tmpdir(), "cinatra-6989-dev-"));
  mkdirSync(path.join(dir, "scripts", "lib"), { recursive: true });
  copyFileSync(path.join(REPO_ROOT, "scripts", "dev-server.mjs"), path.join(dir, "scripts", "dev-server.mjs"));
  for (const file of readdirSync(path.join(REPO_ROOT, "scripts", "lib"))) {
    if (file.endsWith(".mjs")) {
      copyFileSync(path.join(REPO_ROOT, "scripts", "lib", file), path.join(dir, "scripts", "lib", file));
    }
  }
  mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
  const stub = path.join(dir, "node_modules", ".bin", "next");
  writeFileSync(stub, `#!/usr/bin/env node\n${nextSource}\n`);
  chmodSync(stub, 0o755);
  return dir;
};

/** The environment of a launcher copy: whatever the ambient shell says, the case decides. */
const launcherEnv = (port) => {
  const env = { ...process.env, CINATRA_SKIP_DEV_PREFLIGHT: "1", NODE_OPTIONS: "", PORT: String(port) };
  delete env[DEV_LISTEN_ENV_VAR];
  delete env.CINATRA_DEV_SOURCE_MAPS;
  return env;
};

describe("dev-server.mjs, run for real with a stub next", () => {
  let dir;

  beforeAll(() => {
    dir = makeLauncherCopy(
      "console.log('STUB=' + JSON.stringify({ argv: process.argv.slice(2), nodeOptions: process.env.NODE_OPTIONS ?? '' }));",
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = ({ envLocal = "", args = [] } = {}) => {
    writeFileSync(path.join(dir, ".env.local"), envLocal);
    const result = spawnSync(process.execPath, [path.join(dir, "scripts", "dev-server.mjs"), ...args], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: launcherEnv(39871),
    });
    const line = /^STUB=(.*)$/m.exec(result.stdout);
    return { ...result, next: line ? JSON.parse(line[1]) : null };
  };

  it("hands next a loopback hostname by default", () => {
    const { next, stdout } = run();
    expect(next.argv.slice(0, 2)).toEqual(["dev", "--hostname"]);
    expect(["localhost", "127.0.0.1"]).toContain(next.argv[2]);
    expect(next.nodeOptions).toBe(IPV4_FIRST_NODE_OPTION);
    expect(stdout).toContain("listening on this computer only (127.0.0.1)");
  });

  it("hands next no hostname when .env.local opens the server to the network, and says so", () => {
    const { next, stderr } = run({ envLocal: `${DEV_LISTEN_ENV_VAR}=network\n` });
    expect(next).toEqual({ argv: ["dev"], nodeOptions: "" });
    expect(stderr).toContain("the server listens on every network interface");
  });

  it("adds nothing to a hostname on the command line", () => {
    expect(run({ args: ["-H", "192.0.2.1"] }).next).toEqual({ argv: ["dev", "-H", "192.0.2.1"], nodeOptions: "" });
  });

  it("stops at a value it does not know before next starts", () => {
    const result = run({ envLocal: `${DEV_LISTEN_ENV_VAR}=yes\n` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CINATRA_DEV_LISTEN="yes" is not an accepted value');
    expect(result.next).toBeNull();
  });
});

describe("what `--hostname localhost` with the node option listens on", () => {
  it("is 127.0.0.1", async () => {
    const hostname = await localListenHostname();
    const child = spawn(process.execPath, [
      "-e",
      `const s = require("node:net").createServer(); s.listen(0, ${JSON.stringify(hostname)}, () => { console.log(s.address().address); s.close(); });`,
    ], { env: { ...process.env, NODE_OPTIONS: IPV4_FIRST_NODE_OPTION } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    expect(out.trim()).toBe("127.0.0.1");
  });
});

// Two bridges and an ordinary interface. The words are little-endian hexadecimal.
const ROUTES = [
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
  "eth0\t00000000\t010200C0\t0003\t0\t0\t0\t00000000\t0\t0\t0",
  "eth0\t000200C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0",
  "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "br-0123456789ab\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "br-lan\t000013AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "",
].join("\n");

const FIB_TRIE = [
  "Local:",
  "  +-- 0.0.0.0/0 3 0 5",
  "        |-- 172.17.0.0",
  "           /16 link UNICAST",
  "        |-- 172.17.0.1",
  "           /32 host LOCAL",
  "        |-- 172.17.255.255",
  "           /32 link BROADCAST",
  "        |-- 192.0.2.7",
  "           /32 host LOCAL",
  "",
].join("\n");

describe("the road for containers", () => {
  const servers = [];
  afterEach(() => servers.splice(0).forEach((server) => server.close()));

  /** A server on loopback that answers with the address its caller came from. */
  const target = async () => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (data) => socket.end(`${socket.remoteAddress} ${data}`));
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return server.address().port;
  };

  const ask = (host, port) =>
    new Promise((resolve) => {
      let answer = "";
      const socket = net.connect({ host, port }, () => socket.write("hello"));
      socket.on("data", (data) => (answer += data));
      socket.on("error", () => {});
      socket.on("close", () => resolve(answer));
    });

  it("finds the address `host-gateway` stands for", () => {
    expect(dockerHostGateway(ROUTES, FIB_TRIE)).toBe("172.17.0.1");
    expect(dockerHostGateway(ROUTES.replace("docker0", "eth1"), FIB_TRIE)).toBeUndefined();
  });

  it("is not opened outside Linux", () => {
    expect(containerRoadAddress("darwin")).toBeUndefined();
    expect(containerRoadAddress("win32")).toBeUndefined();
  });

  it("knows a container from another computer", () => {
    expect(isDockerBridgePeer("172.17.0.2", ROUTES)).toBe(true);
    expect(isDockerBridgePeer("172.18.0.9", ROUTES)).toBe(true);
    for (const peer of ["192.0.2.9", "172.19.0.2", "203.0.113.5", "::1", "", undefined]) {
      expect(isDockerBridgePeer(peer, ROUTES), String(peer)).toBe(false);
    }
  });

  it("carries a container's request to the server and the answer back", async () => {
    const targetPort = await target();
    const road = await openContainerRoad({ address: "127.0.0.1", port: 0, targetPort, isContainer: () => true });
    servers.push(road);
    expect(await ask("127.0.0.1", road.address().port)).toContain("hello");
  });

  it("passes no byte before it knows who listens, and none to another program", async () => {
    // The target speaks first, and notes what it gets.
    let connections = 0;
    let received = "";
    const other = net.createServer((socket) => {
      connections += 1;
      socket.on("error", () => {});
      socket.on("data", (data) => (received += data));
      socket.write("foreign");
    });
    servers.push(other);
    await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
    const road = await openContainerRoad({
      address: "127.0.0.1",
      port: 0,
      targetPort: other.address().port,
      isContainer: () => true,
      serverListens: () => false,
    });
    servers.push(road);
    expect(await ask("127.0.0.1", road.address().port)).toBe("");
    // Asked with the connection standing, not before it.
    await expect.poll(() => connections).toBe(1);
    expect(received).toBe("");
  });

  it.each(["isContainer", "serverListens"])("closes the one connection when %s cannot be answered", async (question) => {
    const targetPort = await target();
    let readable = false;
    const road = await openContainerRoad({
      address: "127.0.0.1",
      port: 0,
      targetPort,
      isContainer: () => true,
      [question]: () => {
        if (!readable) throw new Error("EMFILE");
        return true;
      },
    });
    servers.push(road);
    expect(await ask("127.0.0.1", road.address().port)).toBe("");
    readable = true;
    expect(await ask("127.0.0.1", road.address().port)).toContain("hello");
  });

  it("disconnects a caller that is not a container", async () => {
    const targetPort = await target();
    const road = await openContainerRoad({ address: "127.0.0.1", port: 0, targetPort, isContainer: () => false });
    servers.push(road);
    expect(await ask("127.0.0.1", road.address().port)).toBe("");
  });

  const ownAddress = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;

  it.runIf(process.platform === "linux" && ownAddress)(
    "never hands a caller on as a loopback peer",
    async () => {
      const targetPort = await target();
      const road = await openContainerRoad({ address: ownAddress, port: 0, targetPort, isContainer: () => true });
      servers.push(road);
      expect(await ask(ownAddress, road.address().port)).toBe(`${ownAddress} hello`);
    },
  );
});

const TCP = [
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 0100007F:0BB8 0100007F:C001 01 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0",
  "   1: 0100007F:0BB9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1 0 100 0 0 10 0",
  "   2: 00000000:0BBA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 333 1 0 100 0 0 10 0",
  "",
].join("\n");

it("finds the socket that listens on a loopback port", () => {
  expect(loopbackListener(3001, TCP)).toBe("222");
  expect(loopbackListener(3000, TCP)).toBeUndefined(); // a connection, not a listener
  expect(loopbackListener(3002, TCP)).toBeUndefined(); // every interface, so not the server
});

// 127.0.0.2 stands in for the bridge address: Linux answers on all of 127/8.
describe.runIf(process.platform === "linux")("the road follows the launcher's own server", () => {
  const ROAD = "127.0.0.2";
  const cleanups = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const freePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };

  /**
   * A process shaped like `next dev`: the parent stays, its child is the server.
   * A line on stdin starts (`start <port>`) or kills (`stop`) that child.
   */
  const launch = () => {
    const server = `require("node:net").createServer((s) => { s.on("error", () => {}); s.end("own"); }).listen(Number(process.argv[1]), "127.0.0.1")`;
    const parent = spawn(process.execPath, [
      "-e",
      `let child;
       process.on("exit", () => child?.kill("SIGKILL"));
       require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
         const [verb, port] = line.split(" ");
         if (verb === "stop") child.kill("SIGKILL");
         else child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}, port]);
       }).on("close", () => process.exit());`,
    ], { stdio: ["pipe", "ignore", "inherit"] });
    cleanups.push(() => new Promise((resolve) => {
      parent.once("close", resolve);
      parent.stdin.end();
    }));
    return { pid: parent.pid, say: (line) => parent.stdin.write(`${line}\n`) };
  };

  const foreign = async (port) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.end("foreign");
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  };

  /** What a caller at the address gets: the answer, or the error code. */
  const ask = (host, port) =>
    new Promise((resolve) => {
      let answer = "";
      const socket = net.connect({ host, port });
      socket.on("data", (data) => (answer += data));
      socket.on("error", (error) => (answer = error.code));
      socket.on("close", () => resolve(answer));
    });

  const until = (host, port, answer) =>
    expect.poll(() => ask(host, port), { timeout: 15_000, interval: 25 }).toBe(answer);

  const keep = (port, serverPid, intervalMs = 25) => {
    const states = [];
    const road = keepContainerRoad({
      address: ROAD,
      port,
      serverPid,
      intervalMs,
      isContainer: () => true,
      report: (state) => states.push(state),
    });
    cleanups.push(() => road.close());
    return { road, states };
  };

  it("is closed before the server listens, open while it does, closed when it ends, open after a restart", async () => {
    const port = await freePort();
    const next = launch();
    const { states } = keep(port, next.pid);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await ask(ROAD, port)).toBe("ECONNREFUSED");
    expect(states).toEqual([]);

    next.say(`start ${port}`);
    await until(ROAD, port, "own");
    next.say("stop");
    await until(ROAD, port, "ECONNREFUSED");
    next.say(`start ${port}`);
    await until(ROAD, port, "own");
    expect(states).toEqual(["open"]);
  });

  it("never opens to another program on the port, with the server on the next one", async () => {
    const port = await freePort();
    await foreign(port);
    const next = launch();
    const { states } = keep(port, next.pid);
    next.say(`start ${port + 1}`);
    await until("127.0.0.1", port + 1, "own");
    await expect.poll(() => states, { timeout: 15_000 }).toEqual(["foreign"]);
    expect(await ask("127.0.0.1", port)).toBe("foreign");
    expect(await ask(ROAD, port)).toBe("ECONNREFUSED");
  });

  it("hands nobody to a program that takes the port between two looks", async () => {
    const port = await freePort();
    const next = launch();
    next.say(`start ${port}`);
    await until("127.0.0.1", port, "own");
    keep(port, next.pid, 3_600_000); // no second look on its own
    await until(ROAD, port, "own");
    next.say("stop");
    await until("127.0.0.1", port, "ECONNREFUSED");
    await foreign(port);
    expect(["", "ECONNRESET"]).toContain(await ask(ROAD, port));
  });

  it("hands no byte to a program that takes the port between the look and the connection", async () => {
    const port = await freePort();
    const own = spawn(process.execPath, [
      "-e",
      `require("node:net").createServer((s) => { s.on("error", () => {}); s.end("own"); }).listen(${port}, "127.0.0.1")`,
    ], { stdio: "ignore" });
    cleanups.push(() => own.kill("SIGKILL"));
    await until("127.0.0.1", port, "own");

    const dir = mkdtempSync(path.join(tmpdir(), "cinatra-6989-takeover-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, "log");
    // Notes each connection and each byte, and listens as soon as the port is free.
    const other = `const fs = require("node:fs"); const log = ${JSON.stringify(log)};
      const server = require("node:net").createServer((s) => {
        fs.appendFileSync(log, "connection\\n");
        s.on("error", () => {}).on("data", (data) => fs.appendFileSync(log, "bytes " + data));
        s.write("foreign");
      });
      server.on("error", () => setTimeout(listen, 10)).on("listening", () => fs.writeFileSync(log, ""));
      const listen = () => server.listen(${port}, "127.0.0.1");
      listen();`;
    let taken = false;
    const road = keepContainerRoad({
      address: ROAD,
      port,
      serverPid: own.pid,
      intervalMs: 3_600_000,
      // Runs after the last look and before the connection: here the port changes hands.
      isContainer: () => {
        if (taken) return true;
        taken = true;
        own.kill("SIGKILL");
        const program = spawn(process.execPath, ["-e", other], { stdio: "ignore" });
        cleanups.push(() => program.kill("SIGKILL"));
        for (let turn = 0; turn < 500 && !existsSync(log); turn += 1) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
        return true;
      },
    });
    cleanups.push(() => road.close());

    const caller = async () => {
      let answer = "";
      const socket = net.connect({ host: ROAD, port }, () => socket.write("secret"));
      socket.on("data", (data) => (answer += data)).on("error", () => {});
      await new Promise((resolve) => socket.on("close", resolve));
      return answer;
    };
    await expect.poll(async () => {
      expect(await caller()).toBe("");
      return taken;
    }, { timeout: 15_000 }).toBe(true);
    await expect.poll(() => readFileSync(log, "utf8"), { timeout: 5_000 }).toContain("connection");
    expect(readFileSync(log, "utf8")).not.toContain("bytes");
  }, 30_000);

  it("closes when the launcher closes it, with the server still there", async () => {
    const port = await freePort();
    const next = launch();
    next.say(`start ${port}`);
    const { road } = keep(port, next.pid);
    await until(ROAD, port, "own");
    road.close();
    expect(await ask("127.0.0.1", port)).toBe("own");
    expect(await ask(ROAD, port)).toBe("ECONNREFUSED");
  });

  it.runIf(containerRoadAddress())("is what the launcher does when the port is occupied", async () => {
    const port = await freePort();
    await foreign(port);
    const dir = makeLauncherCopy(`require("node:net").createServer().listen(${port + 1}, "127.0.0.1");`);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const launcher = spawn(process.execPath, [path.join(dir, "scripts", "dev-server.mjs")], {
      cwd: dir,
      env: launcherEnv(port),
    });
    let output = "";
    launcher.stdout.on("data", (chunk) => (output += chunk));
    launcher.stderr.on("data", (chunk) => (output += chunk));
    cleanups.push(() => new Promise((resolve) => {
      launcher.once("close", resolve);
      launcher.kill("SIGTERM");
    }));
    await expect.poll(() => output, { timeout: 30_000 }).toContain(
      `containers cannot reach the server at host.docker.internal:${port} (another program holds that port)`,
    );
    expect(await ask(containerRoadAddress(), port)).toBe("ECONNREFUSED");
  }, 60_000);
});
