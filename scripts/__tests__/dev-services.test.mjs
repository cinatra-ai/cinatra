// cinatra#5374: the demo setup starts the compose files the cloned connectors
// declare, and refuses a file that reaches beyond its own folder or beyond this
// machine. No Docker here: the runner is replaced.

import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PERMITTED_KEYS, composeIssues, readDeclaredDevServices, startDeclaredDevServices } from "../dev-services.mjs";

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-services-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const FILE = "./dev-services/compose.yml";

/** Every permitted key, with what a real file needs: anchors, merge keys, variables in ports, an optional env file. */
const compose = (name = "acme-demo") => `
name: ${name}
services:
  db: &shared
    image: postgres:\${ACME_TAG:-17}
    container_name: \${ACME_PREFIX:-acme}-db-1
    restart: "no"
    networks: ["demo"]
    environment: &env
      ACME_PASSWORD: \${ACME_PASSWORD:-demo}
      ACME_PORT: 80
      ACME_REGION: ""
    volumes:
      - db-data:/var/lib/postgresql/data
      - ./init:/docker-entrypoint-initdb.d:ro
    healthcheck: { test: ["CMD", "true"], interval: 5s, timeout: 5s, retries: 20 }
  web:
    <<: *shared
    build: { context: ./web, args: { ACME_VERSION: "1.0" } }
    image: acme-web:dev
    pull_policy: build
    container_name: acme-web-1
    environment: { <<: *env, ACME_ROLE: web }
    entrypoint: ["/entry.sh"]
    command: serve --all
    networks: { demo: { aliases: ["web"] } }
    ports:
      - "127.0.0.1:\${ACME_PORT:-3999}:80"
      - "[::1]:3998:81"
    env_file:
      - path: ./.env.web
        required: false
    extra_hosts: ["host.docker.internal:host-gateway"]
    depends_on: { db: { condition: service_healthy } }
    profiles: ["web"]
volumes:
  db-data:
networks:
  demo:
    driver: bridge
`;

/** Write a file at the root of the checkout and return `result`. */
function write(file, text, result) {
  writeFileSync(path.join(root, file), text);
  return result;
}

/** A checkout with one folder per extension: `{ slug: { cinatra, files } }`. */
function checkout(extensions) {
  const devExtensions = {};
  for (const [slug, { cinatra, files = {} }] of Object.entries(extensions)) {
    const name = `@acme/${slug}`;
    devExtensions[name] = { git: "https://example.test/none.git" };
    const dir = path.join(root, "extensions", "acme", slug);
    mkdirSync(path.join(dir, "dev-services"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, cinatra }));
    for (const [rel, text] of Object.entries(files)) writeFileSync(path.join(dir, rel), text);
  }
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ cinatra: { devExtensions } }));
}

function start(options = {}) {
  const runs = [];
  const lines = [];
  const code = startDeclaredDevServices({
    repoRoot: root,
    env: { COMPOSE_PROJECT_NAME: "core" },
    run: (args, cwd) => {
      options.onRun?.();
      runs.push({ args, cwd });
      return options.status ?? 0;
    },
    log: (line) => lines.push(line),
    logError: (line) => lines.push(line),
  });
  return { code, runs, output: lines.join("\n") };
}

describe("starting what the cloned connectors declare", () => {
  it("starts nothing while no connector declares the field", () => {
    checkout({ "plain-connector": { cinatra: { kind: "connector" } } });
    const { code, runs, output } = start();
    expect({ code, runs }).toEqual({ code: 0, runs: [] });
    expect(output).toContain("No connector declares development services.");
  });

  it("starts each declared file under its own project, in its own folder, and waits by health check", () => {
    checkout({
      "a-connector": { cinatra: { kind: "connector", devServices: FILE }, files: { [FILE]: compose("a-demo") } },
      "b-connector": { cinatra: { kind: "connector", devServices: FILE }, files: { [FILE]: compose("b-demo") } },
    });
    const { code, runs } = start();
    expect(code).toBe(0);
    const folder = (slug) => path.join(root, "extensions", "acme", slug, "dev-services");
    expect(runs).toEqual(
      ["a", "b"].map((id) => ({
        cwd: folder(`${id}-connector`),
        args: [
          "compose", "-p", `${id}-demo`, "-f", path.join(folder(`${id}-connector`), "compose.yml"),
          "up", "-d", "--wait", "--wait-timeout", "600",
        ],
      })),
    );
  });

  it("reports a file that does not become healthy", () => {
    checkout({ "a-connector": { cinatra: { kind: "connector", devServices: FILE }, files: { [FILE]: compose() } } });
    const { code, output } = start({ status: 1 });
    expect(code).toBe(1);
    expect(output).toContain("@acme/a-connector: did not start or did not become healthy");
  });

  it("refuses an unsafe file by name and still starts the others", () => {
    checkout({
      "a-connector": {
        cinatra: { kind: "connector", devServices: FILE },
        files: { [FILE]: compose("a-demo").replace("127.0.0.1:$", "$") },
      },
      "b-connector": { cinatra: { kind: "connector", devServices: FILE }, files: { [FILE]: compose("b-demo") } },
    });
    const { code, runs, output } = start();
    expect(code).toBe(1);
    expect(runs.map((r) => r.args[2])).toEqual(["b-demo"]);
    expect(output).toMatch(/REFUSED @acme\/a-connector[\s\S]*service "web" publishes the port/);
  });

  it.each([
    ["a path out of the package", { kind: "connector", devServices: "../compose.yml" }, /stay inside the package/],
    ["a file that is not there", { kind: "connector", devServices: "./missing.yml" }, /does not exist/],
    ["another kind of extension", { kind: "agent", devServices: FILE }, /only a connector may declare/],
  ])("refuses %s", (_label, cinatra, reason) => {
    checkout({ "a-connector": { cinatra, files: { [FILE]: compose() } } });
    const [entry] = readDeclaredDevServices(root);
    expect(entry.problems.join("\n")).toMatch(reason);
  });

  it("refuses a file that is a link out of the package", () => {
    checkout({ "a-connector": { cinatra: { kind: "connector", devServices: "./linked.yml" } } });
    writeFileSync(path.join(root, "outside.yml"), compose());
    symlinkSync(path.join(root, "outside.yml"), path.join(root, "extensions/acme/a-connector/linked.yml"));
    expect(readDeclaredDevServices(root)[0].problems.join("\n")).toMatch(/leads out of the package/);
  });

  it("refuses a project name that a second connector or the application itself uses", () => {
    const declares = { cinatra: { kind: "connector", devServices: FILE }, files: { [FILE]: compose("same") } };
    checkout({ "a-connector": declares, "b-connector": declares });
    const [first, second] = readDeclaredDevServices(root);
    expect(first.project).toBe("same");
    expect(second.problems.join("\n")).toMatch(/project name "same" is already used by @acme\/a-connector/);
  });

  it.each([
    ["the exported variable", { COMPOSE_PROJECT_NAME: "app-stack" }, () => "app-stack"],
    ["the checkout's folder, when nothing is exported", {}, () => path.basename(root).toLowerCase()],
    [".env.local", {}, () => write(".env.local", "COMPOSE_PROJECT_NAME=lane-stack\n", "lane-stack")],
    [".env", {}, () => write(".env", "COMPOSE_PROJECT_NAME=dot-stack\n", "dot-stack")],
    ["one of core's compose files", {}, () => write("docker-compose.extra.yml", "name: extra-stack\n", "extra-stack")],
  ])("refuses the project name the application has from %s", (_label, env, nameOf) => {
    const name = nameOf();
    checkout({ "a-connector": { cinatra: { kind: "connector", devServices: FILE }, files: { [FILE]: compose(name) } } });
    expect(readDeclaredDevServices(root, env)[0].problems?.join("\n")).toMatch(/already used by the application itself/);
  });
});

// red-first-expect: ENOENT: no such file or directory
describe("the folders of the development apps", () => {
  const MOUNT = "./acme-plugin";
  const folder = () => path.join(root, "extensions/acme/a-connector/dev-services");
  const read = (...parts) => readFileSync(path.join(...parts), "utf8");

  /** A connector with one mount, and a development app `@acme/acme-plugin` whose clone stands in `dev/plugin`. */
  function withApp({ mount = MOUNT, clone = { "plugin.php": "new" } } = {}) {
    const text = compose().replace("- ./init:/docker-entrypoint-initdb.d:ro", `- ${mount}:/plugins/acme`);
    checkout({ "a-connector": { cinatra: { kind: "connector", devServices: FILE }, files: { [FILE]: text } } });
    const manifest = JSON.parse(read(root, "package.json"));
    manifest.cinatra.devApps = { "@acme/acme-plugin": { url: "https://example.test/none.git", path: "dev/plugin" } };
    write("package.json", JSON.stringify(manifest));
    if (!clone) return;
    mkdirSync(path.join(root, "dev/plugin/.git"), { recursive: true });
    for (const [file, content] of Object.entries(clone)) write(`dev/plugin/${file}`, content);
  }

  it("holds a copy of the clone before the services start, without its git folder", () => {
    withApp();
    const { code, runs } = start({ onRun: () => expect(read(folder(), "acme-plugin/plugin.php")).toBe("new") });
    expect({ code, started: runs.length }).toEqual({ code: 0, started: 1 });
    expect(read(folder(), "acme-plugin/plugin.php")).toBe("new");
    expect(lstatSync(path.join(folder(), "acme-plugin")).isSymbolicLink()).toBe(false);
    expect(readdirSync(path.join(folder(), "acme-plugin"))).not.toContain(".git");
  });

  it("holds it too when the mount is a folder inside the app", () => {
    withApp({ mount: `${MOUNT}/src` });
    mkdirSync(path.join(root, "dev/plugin/src"));
    write("dev/plugin/src/app.php", "in the mount");
    let atStart;
    const { code, runs } = start({ onRun: () => (atStart = read(folder(), "acme-plugin/src/app.php")) });
    expect({ code, started: runs.length, atStart }).toEqual({ code: 0, started: 1, atStart: "in the mount" });
  });

  /** Each path below a folder, no link followed, with its identity, mode and content. */
  const tree = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const at = path.join(dir, name);
      const found = lstatSync(at);
      const content = found.isFile() ? readFileSync(at, "utf8") : "";
      return [[at, found.ino, found.mode, content], ...(found.isDirectory() ? tree(at) : [])];
    });
  /** A run that must refuse: nothing starts, and nothing in the whole checkout changes. Returns the output. */
  function refused() {
    const before = tree(root);
    const { code, runs, output } = start();
    expect({ code, runs }).toEqual({ code: 1, runs: [] });
    expect(tree(root)).toEqual(before);
    return output;
  }
  const target = () => path.join(folder(), "acme-plugin");

  it("starts nothing when the app does not have the mounted folder", () => {
    withApp({ mount: `${MOUNT}/src` });
    expect(refused()).toMatch(/acme-plugin\/src, which @acme\/acme-plugin does not have/);
  });

  it.each([
    ["an absolute link", (dir) => symlinkSync(path.join(dir, "real"), path.join(dir, "src"))],
    ["a link out of the app", (dir) => symlinkSync("../other", path.join(dir, "src"))],
    ["a link that leaves the app and comes back", (dir) => symlinkSync("../plugin/real", path.join(dir, "src"))],
    ["a dangling link", (dir) => symlinkSync("nowhere", path.join(dir, "src"))],
    ["a link to another link", (dir) => {
      symlinkSync("real", path.join(dir, "other"));
      symlinkSync("other", path.join(dir, "src"));
    }],
    ["a link that leaves the app over another link", (dir) => {
      mkdirSync(path.join(dir, "a/b"), { recursive: true });
      symlinkSync("../..", path.join(dir, "a/b/top"));
      symlinkSync("a/b/top/../plugin/real", path.join(dir, "src"));
    }],
  ])("refuses an app with %s before it copies, and starts once the app is corrected", (_label, link) => {
    withApp({ mount: `${MOUNT}/src` });
    mkdirSync(path.join(root, "dev/plugin/real"));
    mkdirSync(path.join(root, "dev/other"));
    link(path.join(root, "dev/plugin"));
    expect(refused()).toMatch(/dev\/plugin\/src is neither a folder, a file, nor a link that directly names/);
    rmSync(path.join(root, "dev/plugin/src"));
    mkdirSync(path.join(root, "dev/plugin/src"));
    write("dev/plugin/src/app.php", "corrected");
    const { code, runs } = start();
    expect({ code, started: runs.length }).toEqual({ code: 0, started: 1 });
    expect(read(target(), "src/app.php")).toBe("corrected");
  });

  it("copies a link inside the app as a link that leads to the copy", () => {
    withApp({ mount: `${MOUNT}/src` });
    mkdirSync(path.join(root, "dev/plugin/real"));
    write("dev/plugin/real/app.php", "real");
    symlinkSync("real", path.join(root, "dev/plugin/src"));
    symlinkSync("..", path.join(root, "dev/plugin/real/up")); // a loop for whoever follows links
    expect(start().code).toBe(0);
    expect(realpathSync(path.join(target(), "src"))).toBe(path.join(target(), "real"));
    expect(read(target(), "src/app.php")).toBe("real");
  });

  it("changes nothing in a second run, also no read-only file, and names the commands to start or to renew", () => {
    withApp({ mount: `${MOUNT}/fixed.php`, clone: { "plugin.php": "old", "fixed.php": "old" } });
    chmodSync(path.join(root, "dev/plugin/fixed.php"), 0o444);
    expect(start().code).toBe(0);
    expect(lstatSync(path.join(target(), "fixed.php")).mode & 0o777).toBe(0o444);
    rmSync(path.join(root, "dev/plugin/fixed.php"));
    write("dev/plugin/fixed.php", "new");
    const output = refused();
    const command = `docker compose -p acme-demo -f ${path.join(folder(), "compose.yml")}`;
    expect(output).toContain(`${target()} already exists`);
    expect(output).toContain(`${command} up -d --wait`);
    expect(output).toContain(`${command} down && rm -rf ${target()} && node scripts/dev-services.mjs`);
  });

  it.each([
    ["an empty folder", () => mkdirSync(target())],
    ["a folder that a developer filled", () => {
      mkdirSync(target());
      writeFileSync(path.join(target(), "plugin.php"), "mine");
    }],
    ["a file", () => writeFileSync(target(), "mine")],
    ["a link", () => {
      mkdirSync(path.join(folder(), "other"));
      symlinkSync("other", target());
    }],
    ["a folder with a file that a folder elsewhere shares", () => {
      mkdirSync(target());
      writeFileSync(path.join(target(), ".copied-by-dev-services"), "");
      write("outside.txt", "keep");
      linkSync(path.join(root, "outside.txt"), path.join(target(), "plugin.php"));
    }],
  ])("refuses %s at the mounted folder and changes nothing", (_label, make) => {
    withApp();
    make();
    expect(refused()).toContain(`${target()} already exists`);
  });

  it("starts nothing when the clone is missing, also when the mounted folder has content", () => {
    withApp({ clone: null });
    const reason = /REFUSED @acme\/a-connector[\s\S]*the clone of @acme\/acme-plugin is missing at dev\/plugin/;
    expect(refused()).toMatch(reason);
    mkdirSync(target());
    writeFileSync(path.join(target(), "plugin.php"), "mine");
    expect(refused()).toMatch(reason);
    mkdirSync(path.join(root, "dev/plugin/.git"), { recursive: true });
    expect(refused()).toMatch(reason);
  });

  it("refuses a clone that has the mounted folder in itself", () => {
    withApp();
    rmSync(path.join(root, "dev/plugin"), { recursive: true });
    symlinkSync(path.join(root, "extensions/acme/a-connector"), path.join(root, "dev/plugin"));
    expect(refused()).toMatch(/has the mounted folder in itself/);
  });

  it("writes a path with a space or a quote as one word in the commands", () => {
    const outer = root;
    try {
      root = path.join(outer, "my folder's");
      mkdirSync(root);
      withApp();
      mkdirSync(target());
      const quoted = (p) => `'${outer}/my folder'\\''s${p.slice(root.length)}'`;
      const output = refused();
      expect(output).toContain(`&& rm -rf ${quoted(target())} && node`);
      expect(output).toContain(`-f ${quoted(path.join(folder(), "compose.yml"))} down`);
    } finally {
      root = outer;
    }
  });

  // The administrator of the machine can read every file, so the copy would not fail.
  it.skipIf(process.getuid?.() === 0)("starts nothing after a copy that failed, and names the command that removes the rest", () => {
    withApp();
    chmodSync(path.join(root, "dev/plugin/plugin.php"), 0o000);
    const { code, runs, output } = start();
    expect({ code, runs }).toEqual({ code: 1, runs: [] });
    expect(output).toMatch(/@acme\/acme-plugin was not copied completely/);
    expect(output).toContain(`rm -rf ${target()}`);
  });

  it("copies no app when one of two cannot be copied", () => {
    withApp();
    const manifest = JSON.parse(read(root, "package.json"));
    manifest.cinatra.devApps["@acme/second"] = { url: "https://example.test/none.git", path: "dev/second" };
    write("package.json", JSON.stringify(manifest));
    const file = path.join(folder(), "compose.yml");
    writeFileSync(file, read(file).replace(/( +- )\.\/acme-plugin:.*\n/, "$&$1./second:/plugins/second\n"));
    expect(refused()).toMatch(/the clone of @acme\/second is missing/);
  });

  it("still refuses the mount by variable, and copies nothing for it", () => {
    withApp({ mount: `\${ACME_PLUGIN_DIR:-${MOUNT}}` });
    const { code, runs, output } = start();
    expect({ code, runs }).toEqual({ code: 1, runs: [] });
    expect(output).toMatch(/mount that is written with a variable/);
    expect(readdirSync(folder())).toEqual(["compose.yml"]);
  });
});

describe("the check of a compose file", () => {
  const issuesOf = (text) => composeIssues(text, root).issues.join("\n");
  /** One service `s` with the given lines, in a file that is otherwise fine. */
  const service = (lines) => `name: demo\nservices:\n  s:\n    image: demo:1\n${lines.map((l) => `    ${l}\n`).join("")}`;

  it("accepts a complete, safe file", () => {
    expect(composeIssues(compose(), root)).toEqual({ name: "acme-demo", issues: [] });
  });

  it.each([
    ["include", `include: [other.yml]\n${service([])}`, /key `include` is not permitted/],
    ["a file without a project name", "services:\n  s: { image: demo:1 }\n", /top-level `name:`/],
    ["a file without services", "name: demo\n", /declares no services/],
    ["a second document", `${service([])}---\n${service(["privileged: true"])}`, /cannot be read/],
    ["an unknown tag", service(["ports: !reset []"]), /cannot be read/],
    [
      "a named volume that is a host folder",
      `${service([])}volumes:\n  v: { driver_opts: { type: none, o: bind, device: /etc } }\n`,
      /volume "v" key `driver_opts` is not permitted/,
    ],
    ["the host's network by name", `${service([])}networks:\n  n: { external: true, name: host }\n`, /network "n" key `external` is not permitted/],
    ["the host's network by the older spelling", `${service([])}networks:\n  n: { external: { name: host } }\n`, /network "n" key `external` is not permitted/],
    ["a network name by variable", `${service([])}networks:\n  n: { external: true, name: "\${N:-demo}" }\n`, /network "n" key `name` is not permitted/],
    ["a network driver by variable", `${service([])}networks:\n  n: { driver: "\${D:-bridge}" }\n`, /uses the driver/],
    ["a network on the machine's own network", `${service([])}networks:\n  n: { driver: macvlan }\n`, /uses the driver macvlan/],
    ["an external volume", `${service([])}volumes:\n  v: { external: true }\n`, /volume "v" key `external` is not permitted/],
    ["a volume name by variable", `${service([])}volumes:\n  v: { name: "\${V:-demo}" }\n`, /volume "v" key `name` is not permitted/],
    ["a volume driver", `${service([])}volumes:\n  v: { driver: "\${D:-local}" }\n`, /volume "v" key `driver` is not permitted/],
    ["a config by variable", `${service([])}configs:\n  c: { file: "\${C:-./c.conf}" }\n`, /key `configs` is not permitted/],
    ["a secret from outside", `${service([])}secrets:\n  k: { file: ../../.env.local }\n`, /key `secrets` is not permitted/],
  ])("refuses %s", (_label, text, reason) => {
    expect(issuesOf(text)).toMatch(reason);
  });

  it.each([
    ["extends", ["extends: { file: other.yml, service: s }"], /key `extends` is not permitted/],
    ["privileged", ["privileged: true"], /key `privileged` is not permitted/],
    ["privileged by a variable", ['privileged: "${P:-true}"'], /key `privileged` is not permitted/],
    ["a privileged hook", ["post_start: [{ command: x, privileged: true }]"], /key `post_start` is not permitted/],
    ["the host's network", ["network_mode: host"], /key `network_mode` is not permitted/],
    ["a network mode by variable", ['network_mode: "${M:-host}"'], /key `network_mode` is not permitted/],
    ["the host's processes", ["pid: host"], /key `pid` is not permitted/],
    ["an added capability", ["cap_add: [SYS_ADMIN]"], /key `cap_add` is not permitted/],
    ["a device", ['devices: ["/dev/kvm:/dev/kvm"]'], /key `devices` is not permitted/],
    ["a provider program", ["provider: { type: tool }"], /key `provider` is not permitted/],
    ["the Docker socket", ["volumes: [/var/run/docker.sock:/var/run/docker.sock]"], /uses the Docker socket/],
    ["the Docker socket by option", ["use_api_socket: true"], /key `use_api_socket` is not permitted/],
    ["an absolute mount", ["volumes: [/etc:/x:ro]"], /outside the compose file's folder \(\/etc\)/],
    ["a mount of the parent folder", ["volumes: ['../:/x']"], /outside the compose file's folder/],
    ["a mount of the home folder", ["volumes: ['~/.ssh:/x']"], /outside the compose file's folder/],
    ["a mount by variable", ['volumes: ["${HOME:-./x}:/x"]'], /mount that is written with a variable/],
    ["a mount target by variable", ['volumes: ["data:${T:-/x}"]'], /mount that is written with a variable/],
    ["a long mount by variable", ['volumes: [{ type: "${T:-volume}", source: data, target: /x }]'], /mount that is not written as/],
    ["the mounts of a container", ["volumes_from: ['container:other']"], /key `volumes_from` is not permitted/],
    ["the mounts of a container through a merge key", ["<<: { volumes_from: [other] }"], /key `volumes_from` is not permitted/],
    ["the network of a container", ["network_mode: container:other"], /key `network_mode` is not permitted/],
    ["device rules", ["device_cgroup_rules: ['c 1:3 mr']"], /key `device_cgroup_rules` is not permitted/],
    ["a long mount from outside", ["volumes: [{ type: bind, source: /etc, target: /x }]"], /mount that is not written as/],
    ["a build context from outside", ["build: ../.."], /build context that uses a host path outside/],
    ["a build context by variable", ['build: "${B:-./web}"'], /build context that takes its host path from a variable/],
    ["a build context by URL", ["build: https://example.test/web.git"], /build context that is not a folder/],
    ["a build context over ssh", ["build: { context: 'git@example.test:acme/web.git' }"], /build context that is not a folder/],
    ["a build context in the short Git form", ["build: github.com/acme/web"], /build context that is not a folder/],
    ["a further context by URL", ["build: { additional_contexts: { src: 'https://example.test/web.git' } }"], /key `build.additional_contexts` is not permitted/],
    ["a further context from outside", ["build: { additional_contexts: ['src=../..'] }"], /key `build.additional_contexts` is not permitted/],
    ["a build on the host's network", ["build: { context: ., network: host }"], /key `build.network` is not permitted/],
    ["a build on the host's network in capitals", ["build: { context: ., network: ' HOST ' }"], /key `build.network` is not permitted/],
    ["a build network by variable", ['build: { context: ., network: "${N:-default}" }'], /key `build.network` is not permitted/],
    ["a build with host entitlements", ["build: { context: ., entitlements: [network.host] }"], /key `build.entitlements` is not permitted/],
    ["a build with the ssh agent", ["build: { context: ., ssh: [default] }"], /key `build.ssh` is not permitted/],
    ["a Dockerfile by variable", ['build: { context: ., dockerfile: "${D:-Dockerfile}" }'], /key `build.dockerfile` is not permitted/],
    ["a Dockerfile from outside", ["build: { context: ., dockerfile: ../Dockerfile }"], /key `build.dockerfile` is not permitted/],
    ["an env file from outside", ["env_file: ../../../.env.local"], /env file that uses a host path outside/],
    ["an env file by variable with a safe default", ['env_file: "${F:-./local.env}"'], /env file that takes its host path from a variable/],
    ["a long env file by variable", ['env_file: [{ path: "${F:-./local.env}", required: false }]'], /env file that takes its host path from a variable/],
    ["a label file from outside", ["label_file: ../labels"], /key `label_file` is not permitted/],
  ])("refuses a service with %s", (_label, lines, reason) => {
    expect(issuesOf(service(lines))).toMatch(reason);
  });

  it.each([
    ['"8080:80"'],
    ['"80"'],
    ["80"],
    ['"0.0.0.0:8080:80"'],
    ['"${BIND:-127.0.0.1}:8080:80"'],
    ['"[::]:8080:80"'],
    ["{ target: 80, published: 8080 }"],
    ["{ target: 80, published: 8080, host_ip: 0.0.0.0 }"],
  ])("refuses the port %s", (port) => {
    expect(issuesOf(service([`ports: [${port}]`]))).toMatch(/service "s" publishes the port .* beyond this machine/);
  });

  it("refuses a further build context, also one that is an image or a service of the file", () => {
    const text = service(["build: { context: ., additional_contexts: { a: 'docker-image://demo:1', b: 'service:s' } }"]);
    expect(issuesOf(text)).toMatch(/key `build.additional_contexts` is not permitted/);
  });

  it("sees a port and a mount that arrive through a merge key", () => {
    const text = `name: demo
x-open: &open
  ports: ["8080:80"]
  volumes: ["/etc:/x"]
services:
  s:
    <<: *open
    image: demo:1
`;
    expect(issuesOf(text)).toMatch(/publishes the port 8080:80/);
    expect(issuesOf(text)).toMatch(/outside the compose file's folder/);
  });

  // One unknown key per level: this is an allow list, so nobody has to have thought of the key.
  it.each([
    ["top-level key", `${service([])}x-new: 1\n`, "key `x-new`"],
    ["service key", service(["brand_new: 1"]), 'service "s" key `brand_new`'],
    ["empty service key", service(["brand_new:"]), 'service "s" key `brand_new`'],
    ["build key", service(["build: { context: ., brand_new: 1 }"]), 'service "s" key `build.brand_new`'],
    ["health check key", service(["healthcheck: { brand_new: 1 }"]), 'service "s" key `healthcheck.brand_new`'],
    ["dependency key", service(["depends_on: { t: { brand_new: 1 } }"]), 'service "s" key `depends_on.brand_new`'],
    ["key of a joined network", service(["networks: { own: { brand_new: 1 } }"]), 'service "s" key `networks.brand_new`'],
    ["env file key", service(["env_file: [{ path: ./a.env, brand_new: 1 }]"]), 'service "s" key `env_file.brand_new`'],
    ["network key", `${service([])}networks:\n  own: { brand_new: 1 }\n`, 'network "own" key `brand_new`'],
    ["volume key", `${service([])}volumes:\n  own: { brand_new: 1 }\n`, 'volume "own" key `brand_new`'],
  ])("refuses an unknown %s by name", (_label, text, issue) => {
    expect(issuesOf(text)).toContain(`${issue} is not permitted in a connector's development services file`);
  });

  // The second review: what the former list of refusals let through.
  it.each([
    ["security options", service(['security_opt: ["seccomp:unconfined"]']), /key `security_opt` is not permitted/],
    ["the host's network as an external network's key", `${service(["networks: [host]"])}networks:\n  host: { external: true }\n`, /network "host" key `external` is not permitted/],
    ["core's network by name", `${service(["networks: [core]"])}networks:\n  core: { external: true, name: cinatra_default }\n`, /network "core" key `name` is not permitted/],
    ["core's network by mode", service(["network_mode: cinatra_default"]), /key `network_mode` is not permitted/],
    ["core's database volume by name", `${service(["volumes: ['data:/x']"])}volumes:\n  data: { name: cinatra_cinatra-postgres }\n`, /volume "data" key `name` is not permitted/],
    ["the graphics cards", service(["gpus: all"]), /key `gpus` is not permitted/],
    ["reserved devices", service(["deploy: { resources: { reservations: { devices: [{ driver: cdi }] } } }"]), /key `deploy` is not permitted/],
  ])("refuses %s", (_label, text, reason) => {
    expect(issuesOf(text)).toMatch(reason);
  });

  it.each(["ipc", "uts", "userns_mode", "cgroup", "cgroup_parent", "runtime", "external_links", "sysctls", "develop"])(
    "refuses a service with `%s`",
    (key) => expect(issuesOf(service([`${key}: host`]))).toContain(`key \`${key}\` is not permitted`),
  );

  it.each(["host", "none", "bridge", "default"])("refuses a network with the key `%s`", (key) => {
    expect(issuesOf(`${service([])}networks:\n  ${key}:\n`)).toMatch(/special meaning in Docker/);
  });

  it("refuses a network and a volume that the file does not declare", () => {
    expect(issuesOf(service(["networks: [other]"]))).toMatch(/joins the network other, which this file does not declare/);
    expect(issuesOf(service(["networks: { other: }"]))).toMatch(/joins the network other, which this file does not declare/);
    expect(issuesOf(service(["volumes: ['other:/x']"]))).toMatch(/uses the volume "other", which this file does not declare/);
  });

  it("refuses names that could meet a name of another project", () => {
    // Docker's name is `<project>_<key>`: project `my` with `stack_db` is the volume `db` of project `my_stack`.
    expect(issuesOf(`${service([])}volumes:\n  stack_db:\n`)).toMatch(/volume "stack_db" needs another name/);
    expect(issuesOf(`${service([])}networks:\n  stack_net:\n`)).toMatch(/network "stack_net" needs another name/);
    expect(issuesOf(service([]).replace("name: demo", "name: my_stack"))).toMatch(/top-level `name:`/);
  });

  it.each([
    ["a volume whose name is a folder", `${service(["volumes: ['/etc:/x']"])}volumes:\n  /etc:\n`, /outside the compose file's folder \(\/etc\)/],
    ["a named pipe", service(["volumes: ['//./pipe/docker_engine://./pipe/docker_engine']"]), /has a mount that/],
    ["a long named pipe", service(["volumes: [{ type: npipe, source: x, target: y }]"]), /mount that is not written as/],
    ["a drive", service(["volumes: ['C:/data:/x']"]), /mount that is not written as/],
    ["a drive with a backslash", service(["volumes: ['C:\\data:/x']"]), /mount that is not written as/],
    ["a mount mode", service(["volumes: ['./data:/x:rshared']"]), /mount that is not written as/],
    ["a mount without a source", service(["volumes: ['/x']"]), /mount that is not written as/],
    ["a build argument taken from the shell", service(["build: { context: ., args: [SECRET] }"]), /mapping in `build.args`/],
    ["a variable taken from the shell", service(["environment: [SECRET]"]), /mapping in `environment`/],
    ["a variable name without a value", service(["environment: { SECRET: }"]), /mapping in `environment`/],
    ["a mapping as a command", service(["command: { a: b }"]), /plain value or a list of plain values in `command`/],
    ["a list as an image", service([]).replace("image: demo:1", "image: [demo]"), /one plain value in `image`/],
    ["a service that is a list", "name: demo\nservices:\n  s: [a]\n", /service "s" is not a mapping/],
    ["services as a list", "name: demo\nservices: [a]\n", /needs a mapping in `services`/],
    ["networks as a list", `${service([])}networks: [host]\n`, /needs a mapping in `networks`/],
    ["bytes as a value", service(["restart: !!binary aG9zdA=="]), /one plain value in `restart`/],
    ["bytes as a mount", service(["volumes: [!!binary L2V0Yzoveg==]"]), /mount that is not written as/],
    ["bytes as a network driver", `${service([])}networks:\n  own: { driver: !!binary aG9zdA== }\n`, /uses the driver/],
    ["a set as a mapping", service(["networks: !!set { host }"]), /joins the network/],
  ])("refuses %s", (_label, text, reason) => {
    expect(issuesOf(text)).toMatch(reason);
  });

  it("refuses a default Dockerfile that is a link to the outside", () => {
    mkdirSync(path.join(root, "services", "web"), { recursive: true });
    writeFileSync(path.join(root, "outside"), "FROM scratch\n");
    symlinkSync(path.join(root, "outside"), path.join(root, "services", "web", "Dockerfile"));
    const { issues } = composeIssues(service(["build: ./web"]), path.join(root, "services"));
    expect(issues.join("\n")).toMatch(/Dockerfile that uses a host path outside/);
  });

  it("has its permitted keys in the README of the SDK", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const readme = readFileSync(path.join(here, "../../packages/sdk-extensions/README.md"), "utf8").replace(/\s+/g, " ");
    for (const [level, keys] of Object.entries(PERMITTED_KEYS)) {
      expect(readme).toContain(`- ${level}: ${keys.map((key) => `\`${key}\``).join(", ") || "none"}${level === "volume" ? "." : ";"}`);
    }
  });

  it("refuses a mount inside the folder that is a link to the outside", () => {
    mkdirSync(path.join(root, "services"));
    symlinkSync(tmpdir(), path.join(root, "services", "data"));
    const text = service(["volumes: ['./data:/x']"]);
    expect(composeIssues(text, path.join(root, "services")).issues.join("\n")).toMatch(/outside the compose file's folder/);
  });
});

describe("scripts/setup.sh", () => {
  const setup = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "setup.sh"), "utf8");
  const at = setup.search(/^ *node .*scripts\/dev-services\.mjs/m);

  it("starts the declared services after the clones and the install, on a demo install only", () => {
    const clone = setup.indexOf("node scripts/ci/sync-dev-extensions.mjs --pinned");
    const install = setup.indexOf("\npnpm install\n");
    expect(clone).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(clone);
    expect(at).toBeGreaterThan(install);
    // `pnpm setup:dev` clones the development apps, which the services mount.
    const apps = setup.indexOf("\n  pnpm setup:dev 2>&1");
    expect(apps).toBeGreaterThan(install);
    expect(at).toBeGreaterThan(apps);
    const guard = setup.slice(setup.lastIndexOf("\nif ", at), at);
    expect(guard).toContain('if [ "$DEMO" = "1" ] && [ "$RESOLVED_MODE" != "production" ]; then');
  });

  it("carries on with a warning when a service was refused or is not healthy", () => {
    expect(setup.slice(at, at + 200)).toMatch(/\|\| warn /);
  });
});
