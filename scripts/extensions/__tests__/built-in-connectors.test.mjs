import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConnectorCatalog } from "../inventory.mjs";
import { describe, expect, it } from "vitest";
import { emitServer } from "../generate-extension-manifest.mjs";
import { CONNECTOR_DESCRIPTORS } from "../../../packages/connectors-catalog/src/descriptors.mjs";

function connector(packageName, prefix, fields = {}) {
  return {
    packageName, kind: "connector", hasSetupPage: true,
    connectorConnectionDeclaration: { mcpPrimitivePrefixes: [prefix] },
    ...fields,
  };
}

function emit(...records) {
  return emitServer(records, [], [], [], [], [], [], []);
}

const FORM = { hasSetupPage: false, uiSurface: "schema-config" };
const NO_SURFACE = { hasSetupPage: false };

/** The descriptors that the emitted server map publishes for these records. */
function published(...records) {
  return JSON.parse(emit(...records).match(/Symbol\.for\("cinatra.built-in-connector-descriptors"\)\] = (.*);/)[1]);
}

describe("built-in connector descriptors", () => {
  const alpha = connector("@other/alpha-connector", "gmail_");
  const gmail = CONNECTOR_DESCRIPTORS.find((d) => d.slug === "gmail-connector");

  it("reports both owners of a catalog prefix", () => {
    expect(() => emit(alpha)).toThrow(`Tool prefix "gmail_" is claimed by ${gmail.packageId} and ${alpha.packageName}`);
  });

  it("checks a schema prefix on a reserved slug", () => {
    const other = connector("@other/gmail-connector", "gmail_", {
      hasSetupPage: false, uiSurface: "schema-config",
    });
    expect(() => emit(other)).toThrow(`Tool prefix "gmail_" is claimed by ${gmail.packageId} and ${other.packageName}`);
  });

  const PAIRS = [
    ["two setup pages", {}, {}],
    ["a setup page and a schema-config form", {}, FORM],
    ["a schema-config form and a setup page", FORM, {}],
    ["two schema-config forms", FORM, FORM],
  ];

  it.each(PAIRS)("stops at a prefix that two connectors share: %s", (_, one, two) => {
    const records = [connector("@one/first", "shared_", one), connector("@two/second", "shared_", two)];
    expect(() => emit(...records)).toThrow('Tool prefix "shared_" is claimed by @one/first and @two/second');
  });

  it.each([
    ...PAIRS,
    ["a setup page and no setup surface", {}, NO_SURFACE],
    ["no setup surface and a setup page", NO_SURFACE, {}],
  ])("stops at a short name that two connectors share: %s", (_, one, two) => {
    const records = [connector("@one/twin", "one_", one), connector("@two/twin", "two_", two)];
    expect(() => emit(...records)).toThrow('Short name "twin" is claimed by @one/twin and @two/twin');
  });

  it.each([["a setup page", {}], ["a schema-config form", FORM], ["no setup surface", NO_SURFACE]])("stops at the short name of a hand entry: %s", (_, fields) => {
    const other = connector("@other/gmail-connector", "other_", fields);
    expect(() => emit(other)).toThrow(`Short name "gmail-connector" is claimed by ${gmail.packageId} and ${other.packageName}`);
  });

  it("publishes each connector with a setup surface and no hand entry", () => {
    const page = connector("@one/page", "mail_", { displayName: "Mail" });
    const form = connector("@two/form", "mail_send_", FORM);
    const both = connector("@two/both", "both_", { ...FORM, hasSetupPage: true });
    expect(published(
      page, form, both, connector(gmail.packageId, "gmail_"),
      connector("@one/hidden", "gmail_", NO_SURFACE),
      connector("@one/settings", "gmail_", { hasSetupPage: false, uiSurface: "bundled-react" }),
      connector("@one/agent", "gmail_", { kind: "agent" }),
    )).toEqual([
      { packageId: page.packageName, slug: "page", displayName: "Mail", setupSubroute: "setup", mcpPrimitivePrefixes: ["mail_"] },
      { packageId: form.packageName, slug: "form", displayName: "form", setupSubroute: "setup", mcpPrimitivePrefixes: ["mail_send_"] },
      { packageId: both.packageName, slug: "both", displayName: "both", setupSubroute: "setup", mcpPrimitivePrefixes: ["both_"] },
    ]);
  });

  it("publishes a connector that says its setup configures more than a client", () => {
    const page = connector("@one/page", "mail_");
    page.connectorConnectionDeclaration.connectionConfigurationOnly = false;
    expect(published(page).map((d) => d.packageId)).toEqual([page.packageName]);
  });

  it.each([
    ["uses the connection of another one", { consumesConnectionFrom: "@one/page" }],
    ["only configures a client", { connectionConfigurationOnly: true }],
  ])("publishes no connector that %s, and still checks its prefix and its short name", (_, field) => {
    const special = (packageName, prefix) => {
      const record = connector(packageName, prefix);
      Object.assign(record.connectorConnectionDeclaration, field);
      return record;
    };
    const page = connector("@one/page", "mail_");
    expect(published(page, special("@two/special", "special_")).map((d) => d.packageId)).toEqual([page.packageName]);
    expect(() => emit(page, special("@two/special", "mail_"))).toThrow('Tool prefix "mail_" is claimed by @one/page and @two/special');
    expect(() => emit(page, special("@two/page", "special_"))).toThrow('Short name "page" is claimed by @one/page and @two/page');
  });
});

it.each([["a setup page", true], ["a schema-config form", false]])("checks prefix ownership during inventory: %s", (_, page) => {
  const root = mkdtempSync(join(tmpdir(), "connector-prefix-"));
  const pkgPath = join(root, "package.json");
  const entries = [{ pkgPath, dir: root }];
  const write = (name, prefix) => writeFileSync(pkgPath, JSON.stringify({
    name, cinatra: { kind: "connector", mcpPrimitivePrefixes: [prefix], ...(page ? {} : { uiSurface: "schema-config" }) },
  }));
  try {
    mkdirSync(join(root, "src"));
    if (page) writeFileSync(join(root, "src/setup-page.tsx"), "");
    write("@other/alpha-connector", "alpha_");
    expect(loadConnectorCatalog(entries).prefixToPackage).toContainEqual({
      packageName: "@other/alpha-connector", prefix: "alpha_",
    });
    write("@other/alpha-connector", "gmail_");
    expect(() => loadConnectorCatalog(entries)).toThrow(/gmail_.*gmail-connector.*@other\/alpha-connector/);
    write("@other/gmail-connector", "gmail_");
    expect(() => loadConnectorCatalog(entries)).toThrow(/gmail_.*gmail-connector.*@other\/gmail-connector/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
