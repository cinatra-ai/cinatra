import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildKnownWizardEligibleProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";

import * as brandIcons from "@/components/connector-brand-icons";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";

// cinatra#4517: a connector's icon comes from the logo it declares itself
// (`cinatra.logo`, carried as `logo` by the generated manifest). The slug-keyed
// map keeps only connectors that declare no logo, plus the LLM provider tiles the
// setup model step still draws from the map.

function slugOf(packageName: string): string {
  return packageName.slice(packageName.lastIndexOf("/") + 1);
}

describe("connector icons come from the declared logo (cinatra#4517)", () => {
  it("no slug lookup remains for a connector whose generated manifest declares a logo, beyond the setup tiles", () => {
    const setupTiles = buildKnownWizardEligibleProviders();
    const declared = Object.values(STATIC_EXTENSION_MANIFEST).filter(
      (r) => r.kind === "connector" && typeof r.logo === "string" && r.logo.length > 0,
    );
    expect(declared.length).toBeGreaterThan(0);
    const stillMapped = declared
      .map((r) => slugOf(r.packageName))
      .filter((slug) => brandIcons.connectorBrandIcon(slug) !== null)
      .filter((slug) => !setupTiles.some((provider) => slug.startsWith(`${provider}-`)));
    expect(stillMapped).toEqual([]);
  });

  // Only optional connectors declare no logo today, so with only the required
  // extensions present there is nothing to read and the case does not run.
  const undeclared = Object.values(STATIC_EXTENSION_MANIFEST).filter(
    (r) => r.kind === "connector" && !r.logo && brandIcons.connectorBrandIcon(slugOf(r.packageName)) !== null,
  );
  it.skipIf(undeclared.length === 0)("the map keeps the mark of a connector that declares no logo", () => {
    expect(undeclared.length).toBeGreaterThan(0);
    for (const r of undeclared) {
      expect(renderToStaticMarkup(<>{brandIcons.iconForSlug(slugOf(r.packageName))}</>)).not.toContain(
        "lucide-plug-zap",
      );
    }
  });
});
