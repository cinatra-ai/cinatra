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
    connectorConnectionDeclaration: { mcpPrimitivePrefixes: [prefix], connectionKeys: ["example"] },
    ...fields,
  };
}

function emit(...records) {
  return emitServer(records, [], [], [], [], [], [], []);
}

// Any hand entry with a prefix; the tests below use its values, not its name.
const HAND = CONNECTOR_DESCRIPTORS.find((d) => d.mcpPrimitivePrefixes.length > 0);
const [HAND_PREFIX] = HAND.mcpPrimitivePrefixes;

const FORM = { hasSetupPage: false, uiSurface: "schema-config" };
const NO_SURFACE = { hasSetupPage: false };

/** The descriptors that the emitted server map publishes for these records. */
function published(...records) {
  return JSON.parse(emit(...records).match(/Symbol\.for\("cinatra.built-in-connector-descriptors"\)\] = (.*);/)[1]);
}

describe("built-in connector descriptors", () => {
  const alpha = connector("@other/alpha-connector", HAND_PREFIX);

  it("reports both owners of a catalog prefix", () => {
    expect(() => emit(alpha)).toThrow(`Tool prefix "${HAND_PREFIX}" is claimed by ${HAND.packageId} and ${alpha.packageName}`);
  });

  it("checks a schema prefix on a reserved slug", () => {
    const other = connector(`@other/${HAND.slug}`, HAND_PREFIX, {
      hasSetupPage: false, uiSurface: "schema-config",
    });
    expect(() => emit(other)).toThrow(`Tool prefix "${HAND_PREFIX}" is claimed by ${HAND.packageId} and ${other.packageName}`);
  });

  const PAIRS = [
    ["two setup pages", {}, {}],
    ["a setup page and a schema-config form", {}, FORM],
    ["a schema-config form and a setup page", FORM, {}],
    ["two schema-config forms", FORM, FORM],
  ];

  it.each(PAIRS)("stops at a prefix that two connectors share: %s", (_, one, two) => {
    const records = [connector("@one/first", "example_shared_", one), connector("@two/second", "example_shared_", two)];
    expect(() => emit(...records)).toThrow('Tool prefix "example_shared_" is claimed by @one/first and @two/second');
  });

  it("checks every prefix of a connector, not the first or the last alone", () => {
    const several = (packageName, ...mcpPrimitivePrefixes) =>
      connector(packageName, "", { connectorConnectionDeclaration: { mcpPrimitivePrefixes } });
    const records = [several("@one/first", "example_one_", "example_shared_", "example_three_"), several("@two/second", "example_two_", "example_shared_", "example_four_")];
    expect(() => emit(...records)).toThrow('Tool prefix "example_shared_" is claimed by @one/first and @two/second');
  });

  it.each([
    ...PAIRS,
    ["a setup page and no setup surface", {}, NO_SURFACE],
    ["no setup surface and a setup page", NO_SURFACE, {}],
  ])("stops at a short name that two connectors share: %s", (_, one, two) => {
    const records = [connector("@one/twin", "example_one_", one), connector("@two/twin", "example_two_", two)];
    expect(() => emit(...records)).toThrow('Short name "twin" is claimed by @one/twin and @two/twin');
  });

  it.each([["a setup page", {}], ["a schema-config form", FORM], ["no setup surface", NO_SURFACE]])("stops at the short name of a hand entry: %s", (_, fields) => {
    const other = connector(`@other/${HAND.slug}`, "example_other_", fields);
    expect(() => emit(other)).toThrow(`Short name "${HAND.slug}" is claimed by ${HAND.packageId} and ${other.packageName}`);
  });

  it("publishes each connector with a setup surface and no hand entry", () => {
    const page = connector("@one/page", "example_mail_", { displayName: "Mail" });
    const form = connector("@two/form", "example_mail_send_", FORM);
    const both = connector("@two/both", "example_both_", { ...FORM, hasSetupPage: true });
    expect(published(
      page, form, both, connector(HAND.packageId, HAND_PREFIX),
      connector("@one/hidden", HAND_PREFIX, NO_SURFACE),
      connector("@one/settings", HAND_PREFIX, { hasSetupPage: false, uiSurface: "bundled-react" }),
      connector("@one/agent", HAND_PREFIX, { kind: "agent" }),
    )).toEqual([
      { packageId: page.packageName, slug: "page", displayName: "Mail", setupSubroute: "setup", mcpPrimitivePrefixes: ["example_mail_"] },
      { packageId: form.packageName, slug: "form", displayName: "form", setupSubroute: "setup", mcpPrimitivePrefixes: ["example_mail_send_"] },
      { packageId: both.packageName, slug: "both", displayName: "both", setupSubroute: "setup", mcpPrimitivePrefixes: ["example_both_"] },
    ]);
  });

  it.each([["no connection key", undefined], ["an empty list of keys", []]])("keeps the prefix of a connector with %s out of the running product, says that it holds no connection, and still checks the prefix", (_, connectionKeys) => {
    const page = connector("@one/page", "example_mail_");
    page.connectorConnectionDeclaration.connectionKeys = connectionKeys;
    const keyed = connector("@two/keyed", "example_keyed_");
    expect(published(page, keyed).map((d) => [d.slug, d.mcpPrimitivePrefixes, d.holdsNoConnection])).toEqual([["page", [], true], ["keyed", ["example_keyed_"], undefined]]);
    expect(() => emit(page, connector("@two/second", "example_mail_"))).toThrow('Tool prefix "example_mail_" is claimed by @one/page and @two/second');
  });

  it("publishes a connector that says its setup configures more than a client", () => {
    const page = connector("@one/page", "example_mail_");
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
    const page = connector("@one/page", "example_mail_");
    expect(published(page, special("@two/special", "example_special_")).map((d) => d.packageId)).toEqual([page.packageName]);
    expect(() => emit(page, special("@two/special", "example_mail_"))).toThrow('Tool prefix "example_mail_" is claimed by @one/page and @two/special');
    expect(() => emit(page, special("@two/page", "example_special_"))).toThrow('Short name "page" is claimed by @one/page and @two/page');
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
    write("@other/alpha-connector", "example_alpha_");
    expect(loadConnectorCatalog(entries).prefixToPackage).toContainEqual({
      packageName: "@other/alpha-connector", prefix: "example_alpha_",
    });
    write("@other/alpha-connector", HAND_PREFIX);
    expect(() => loadConnectorCatalog(entries)).toThrow(`Tool prefix "${HAND_PREFIX}" is claimed by ${HAND.packageId} and @other/alpha-connector`);
    write(`@other/${HAND.slug}`, HAND_PREFIX);
    expect(() => loadConnectorCatalog(entries)).toThrow(`Tool prefix "${HAND_PREFIX}" is claimed by ${HAND.packageId} and @other/${HAND.slug}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
