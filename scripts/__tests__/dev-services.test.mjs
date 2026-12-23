// cinatra#5374: the demo setup starts the compose files the cloned connectors
// declare, and refuses a file that reaches beyond its own folder or beyond this
// machine. No Docker here: the runner is replaced.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { composeIssues, readDeclaredDevServices, startDeclaredDevServices } from "../dev-services.mjs";

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-services-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const FILE = "./dev-services/compose.yml";

/** What a real file needs: anchors, merge keys, variables in ports, an optional env file, named volumes. */
const compose = (name = "acme-demo") => `
name: ${name}
x-shared: &shared
  restart: "no"
  networks: ["demo"]
services:
  db:
    <<: *shared
    image: postgres:17
    volumes:
      - db-data:/var/lib/postgresql/data
      - ./init:/docker-entrypoint-initdb.d:ro
    healthcheck: { test: ["CMD", "true"] }
  web:
    <<: *shared
    build: { context: ./web, dockerfile: Dockerfile }
    ports:
      - "127.0.0.1:\${ACME_PORT:-3999}:80"
      - { target: 81, published: "3998", host_ip: 127.0.0.1 }
    env_file:
      - path: ./.env.web
        required: false
    extra_hosts: ["host.docker.internal:host-gateway"]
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

describe("the check of a compose file", () => {
  const issuesOf = (text) => composeIssues(text, root).issues.join("\n");
  /** One service `s` with the given lines, in a file that is otherwise fine. */
  const service = (lines) => `name: demo\nservices:\n  s:\n    image: demo:1\n${lines.map((l) => `    ${l}\n`).join("")}`;

  it("accepts a complete, safe file", () => {
    expect(composeIssues(compose(), root)).toEqual({ name: "acme-demo", issues: [] });
  });

  it.each([
    ["include", `include: [other.yml]\n${service([])}`, /uses `include`/],
    ["a file without a project name", "services:\n  s: { image: demo:1 }\n", /top-level `name:`/],
    ["a file without services", "name: demo\n", /declares no services/],
    ["a second document", `${service([])}---\n${service(["privileged: true"])}`, /cannot be read/],
    ["an unknown tag", service(["ports: !reset []"]), /cannot be read/],
    [
      "a named volume that is a host folder",
      `${service([])}volumes:\n  v: { driver_opts: { type: none, o: bind, device: /etc } }\n`,
      /names a device or folder of the host/,
    ],
    ["the host's network by name", `${service([])}networks:\n  n: { external: true, name: host }\n`, /network of the host/],
    ["the host's network by the older spelling", `${service([])}networks:\n  n: { external: { name: host } }\n`, /network of the host/],
    ["a network name by variable", `${service([])}networks:\n  n: { external: true, name: "\${N:-demo}" }\n`, /name from a variable/],
    ["a network driver by variable", `${service([])}networks:\n  n: { driver: "\${D:-bridge}" }\n`, /uses the driver/],
    ["a network on the machine's own network", `${service([])}networks:\n  n: { driver: macvlan }\n`, /uses the driver macvlan/],
    ["an external volume", `${service([])}volumes:\n  v: { external: true }\n`, /`external`/],
    ["a volume name by variable", `${service([])}volumes:\n  v: { name: "\${V:-demo}" }\n`, /name from a variable/],
    ["a volume driver", `${service([])}volumes:\n  v: { driver: "\${D:-local}" }\n`, /uses the driver/],
    ["a config by variable", `${service([])}configs:\n  c: { file: "\${C:-./c.conf}" }\n`, /configs entry "c" takes its host path from a variable/],
    ["a secret from outside", `${service([])}secrets:\n  k: { file: ../../.env.local }\n`, /secrets entry "k" uses a host path outside/],
  ])("refuses %s", (_label, text, reason) => {
    expect(issuesOf(text)).toMatch(reason);
  });

  it.each([
    ["extends", ["extends: { file: other.yml, service: s }"], /uses `extends`/],
    ["privileged", ["privileged: true"], /asks for `privileged`/],
    ["privileged by a variable", ['privileged: "${P:-true}"'], /asks for `privileged`/],
    ["a privileged hook", ["post_start: [{ command: x, privileged: true }]"], /asks for `privileged`/],
    ["the host's network", ["network_mode: host"], /uses `network_mode: host`/],
    ["a network mode by variable", ['network_mode: "${M:-host}"'], /uses `network_mode:/],
    ["the host's processes", ["pid: host"], /uses `pid: host`/],
    ["an added capability", ["cap_add: [SYS_ADMIN]"], /`cap_add`/],
    ["a device", ['devices: ["/dev/kvm:/dev/kvm"]'], /`devices`/],
    ["a provider program", ["provider: { type: tool }"], /`provider`/],
    ["the Docker socket", ["volumes: [/var/run/docker.sock:/var/run/docker.sock]"], /uses the Docker socket/],
    ["the Docker socket by option", ["use_api_socket: true"], /uses the Docker socket/],
    ["an absolute mount", ["volumes: [/etc:/x:ro]"], /outside the compose file's folder \(\/etc\)/],
    ["a mount of the parent folder", ["volumes: ['../:/x']"], /outside the compose file's folder/],
    ["a mount of the home folder", ["volumes: ['~/.ssh:/x']"], /outside the compose file's folder/],
    ["a mount by variable", ['volumes: ["${HOME:-./x}:/x"]'], /mount that is written with a variable/],
    ["a mount target by variable", ['volumes: ["data:${T:-/x}"]'], /mount that is written with a variable/],
    ["a long mount by variable", ['volumes: [{ type: "${T:-volume}", source: data, target: /x }]'], /mount that is written with a variable/],
    ["the mounts of a container", ["volumes_from: ['container:other']"], /`volumes_from`/],
    ["the mounts of a container through a merge key", ["<<: { volumes_from: [other] }"], /`volumes_from`/],
    ["the network of a container", ["network_mode: container:other"], /uses `network_mode: container:other`/],
    ["device rules", ["device_cgroup_rules: ['c 1:3 mr']"], /`device_cgroup_rules`/],
    ["a long mount from outside", ["volumes: [{ type: bind, source: /etc, target: /x }]"], /outside the compose file's folder/],
    ["a build context from outside", ["build: ../.."], /build context that uses a host path outside/],
    ["a build context by variable", ['build: "${B:-./web}"'], /build context that takes its host path from a variable/],
    ["a build context by URL", ["build: https://example.test/web.git"], /build context that is not a folder/],
    ["a build context over ssh", ["build: { context: 'git@example.test:acme/web.git' }"], /build context that is not a folder/],
    ["a build context in the short Git form", ["build: github.com/acme/web"], /build context that is not a folder/],
    ["a further context by URL", ["build: { additional_contexts: { src: 'https://example.test/web.git' } }"], /build context that is not a folder/],
    ["a further context from outside", ["build: { additional_contexts: ['src=../..'] }"], /build context that uses a host path outside/],
    ["a build on the host's network", ["build: { context: ., network: host }"], /builds on the network `host`/],
    ["a build on the host's network in capitals", ["build: { context: ., network: ' HOST ' }"], /builds on the network/],
    ["a build network by variable", ['build: { context: ., network: "${N:-default}" }'], /builds on the network/],
    ["a build with host entitlements", ["build: { context: ., entitlements: [network.host] }"], /`build.entitlements`/],
    ["a build with the ssh agent", ["build: { context: ., ssh: [default] }"], /`build.ssh`/],
    ["a Dockerfile by variable", ['build: { context: ., dockerfile: "${D:-Dockerfile}" }'], /Dockerfile path that takes its host path from a variable/],
    ["a Dockerfile from outside", ["build: { context: ., dockerfile: ../Dockerfile }"], /Dockerfile path that uses a host path outside/],
    ["an env file from outside", ["env_file: ../../../.env.local"], /env file that uses a host path outside/],
    ["an env file by variable with a safe default", ['env_file: "${F:-./local.env}"'], /env file that takes its host path from a variable/],
    ["a long env file by variable", ['env_file: [{ path: "${F:-./local.env}", required: false }]'], /env file that takes its host path from a variable/],
    ["a label file from outside", ["label_file: ../labels"], /label file that uses a host path outside/],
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

  it("accepts another image or service of the file as a further build context", () => {
    expect(issuesOf(service(["build: { context: ., additional_contexts: { a: 'docker-image://demo:1', b: 'service:s' } }"]))).toBe("");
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

  it("starts the declared services after the clone and the install, on a demo install only", () => {
    const clone = setup.indexOf("node scripts/ci/sync-dev-extensions.mjs --pinned");
    const install = setup.indexOf("\npnpm install\n");
    expect(clone).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(clone);
    expect(at).toBeGreaterThan(install);
    expect(at).toBeLessThan(setup.indexOf("pnpm setup:dev 2>&1"));
    const guard = setup.slice(setup.lastIndexOf("\nif ", at), at);
    expect(guard).toContain('if [ "$DEMO" = "1" ] && [ "$RESOLVED_MODE" != "production" ]; then');
  });

  it("carries on with a warning when a service was refused or is not healthy", () => {
    expect(setup.slice(at, at + 200)).toMatch(/\|\| warn /);
  });
});
