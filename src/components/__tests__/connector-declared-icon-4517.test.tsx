import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NormalizedExtensionRecord } from "@cinatra-ai/sdk-extensions";

import * as brandIcons from "@/components/connector-brand-icons";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";

// cinatra#4517: a connector's icon comes from the logo it declares itself
// (`cinatra.logo`, carried as `logo` by the generated manifest). The slug-keyed
// map keeps only connectors that declare no logo.

const LOGO =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PGNpcmNsZSBjeD0iMTIiIGN5PSIxMiIgcj0iOCIvPjwvc3ZnPg==";

function record(packageName: string, logo: string | null): NormalizedExtensionRecord {
  // The generated manifest shape: a full record, `logo` null when undeclared.
  const base = Object.values(STATIC_EXTENSION_MANIFEST).find((r) => r.kind === "connector");
  if (!base) throw new Error("the generated manifest holds no connector record");
  return { ...base, packageName, scope: "example-org", displayName: packageName, logo };
}

const MANIFEST: Record<string, NormalizedExtensionRecord> = {
  "@example-org/lantern-connector": record("@example-org/lantern-connector", LOGO),
  "@example-org/quiet-connector": record("@example-org/quiet-connector", null),
};

function slugOf(packageName: string): string {
  return packageName.slice(packageName.lastIndexOf("/") + 1);
}

describe("connector icons come from the declared logo (cinatra#4517)", () => {
  it("a connector that declares a logo draws exactly that logo", () => {
    // red-first-expect: connectorDeclaredIcon is not a function
    const icon = brandIcons.connectorDeclaredIcon("@example-org/lantern-connector", MANIFEST);
    const html = renderToStaticMarkup(<>{icon}</>);
    expect(html).toContain(`src="${LOGO}"`);
    expect(html).toContain("size-5 object-contain");
  });

  it("a connector without a declared logo draws the fallback", () => {
    // red-first-expect: connectorDeclaredIcon is not a function
    expect(brandIcons.connectorDeclaredIcon("@example-org/quiet-connector", MANIFEST)).toBeNull();
    expect(brandIcons.connectorDeclaredIcon("@example-org/absent-connector", MANIFEST)).toBeNull();
    const plug = renderToStaticMarkup(<>{brandIcons.iconForSlug("quiet-connector")}</>);
    expect(plug).toContain("lucide-plug-zap");
  });

  it("no slug lookup remains for a connector whose generated manifest declares a logo", () => {
    const declared = Object.values(STATIC_EXTENSION_MANIFEST).filter(
      (r) => r.kind === "connector" && typeof r.logo === "string" && r.logo.length > 0,
    );
    expect(declared.length).toBeGreaterThan(0);
    const stillMapped = declared
      .map((r) => slugOf(r.packageName))
      .filter((slug) => brandIcons.connectorBrandIcon(slug) !== null);
    expect(stillMapped).toEqual([]);
  });

  it("the map keeps the mark of a connector that declares no logo", () => {
    const undeclared = Object.values(STATIC_EXTENSION_MANIFEST).filter(
      (r) => r.kind === "connector" && !r.logo && brandIcons.connectorBrandIcon(slugOf(r.packageName)) !== null,
    );
    expect(undeclared.length).toBeGreaterThan(0);
    for (const r of undeclared) {
      expect(renderToStaticMarkup(<>{brandIcons.iconForSlug(slugOf(r.packageName))}</>)).not.toContain(
        "lucide-plug-zap",
      );
    }
  });
});
