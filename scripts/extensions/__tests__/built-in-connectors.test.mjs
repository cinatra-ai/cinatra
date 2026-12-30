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

describe("built-in connector descriptors", () => {
  const alpha = connector("@other/alpha-connector", "gmail_");
  const gmail = CONNECTOR_DESCRIPTORS.find((d) => d.slug === "gmail-connector");

  it("reports both owners of a catalog prefix", () => {
    expect(() => emit(alpha)).toThrow(`Tool prefix "gmail_" is claimed by ${gmail.packageId} and ${alpha.packageName}`);
  });

  it("reports both new owners of a prefix", () => {
    const first = connector("@one/first", "shared_");
    const second = connector("@two/second", "shared_", { hasSetupPage: false, uiSurface: "schema-config" });
    expect(() => emit(first, second)).toThrow('Tool prefix "shared_" is claimed by @one/first and @two/second');
  });

  it("checks a schema prefix on a reserved slug", () => {
    const other = connector("@other/gmail-connector", "gmail_", {
      hasSetupPage: false, uiSurface: "schema-config",
    });
    expect(() => emit(other)).toThrow(`Tool prefix "gmail_" is claimed by ${gmail.packageId} and ${other.packageName}`);
  });

  it("checks prefixes shared by ambiguous packages", () => {
    const first = connector("@one/twin", "shared_");
    const second = connector("@two/twin", "shared_");
    expect(() => emit(first, second)).toThrow('Tool prefix "shared_" is claimed by @one/twin and @two/twin');
  });

  it("publishes only new setup surfaces with unique slugs", () => {
    const page = connector("@one/page", "mail_", { displayName: "Mail" });
    const form = connector("@two/form", "mail_send_", { hasSetupPage: false, uiSurface: "schema-config" });
    form.connectorConnectionDeclaration.consumesConnectionFrom = page.packageName;
    page.connectorConnectionDeclaration.connectionConfigurationOnly = true;
    const source = emit(
      page, form, connector(gmail.packageId, "ignored_"), connector("@other/gmail-connector", "other_"),
      connector("@one/twin", "one_"), connector("@two/twin", "two_"),
      connector("@one/hidden", "gmail_", { hasSetupPage: false }),
      connector("@one/agent", "gmail_", { kind: "agent" }),
    );
    const published = source.match(/Symbol\.for\("cinatra.built-in-connector-descriptors"\)\] = (.*);/);
    expect(JSON.parse(published[1])).toEqual([
      { packageId: page.packageName, slug: "page", displayName: "Mail", setupSubroute: "setup",
        mcpPrimitivePrefixes: ["mail_"], connectionConfigurationOnly: true },
      { packageId: form.packageName, slug: "form", displayName: "form", setupSubroute: "setup",
        mcpPrimitivePrefixes: ["mail_send_"], consumesConnectionFrom: page.packageName },
    ]);
  });
});

it("checks prefix ownership during inventory", () => {
  const root = mkdtempSync(join(tmpdir(), "connector-prefix-"));
  const pkgPath = join(root, "package.json");
  const entries = [{ pkgPath, dir: root }];
  const write = (prefix) => writeFileSync(pkgPath, JSON.stringify({
    name: "@other/alpha-connector", cinatra: { kind: "connector", mcpPrimitivePrefixes: [prefix] },
  }));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/setup-page.tsx"), "");
    write("alpha_");
    expect(loadConnectorCatalog(entries).prefixToPackage).toContainEqual({
      packageName: "@other/alpha-connector", prefix: "alpha_",
    });
    write("gmail_");
    expect(() => loadConnectorCatalog(entries)).toThrow(/gmail_.*gmail-connector.*@other\/alpha-connector/);
    writeFileSync(pkgPath, JSON.stringify({
      name: "@other/gmail-connector", cinatra: { kind: "connector", mcpPrimitivePrefixes: ["gmail_"] },
    }));
    expect(() => loadConnectorCatalog(entries)).toThrow(/gmail_.*gmail-connector.*@other\/gmail-connector/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
