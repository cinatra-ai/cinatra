/**
 * cinatra#4847: the host never serves inline a form that can run script,
 * whichever package declares a provider for it. The rule lives in the
 * representation-provider registry's `preview`-slot lookup, the inline
 * capability every inline-serve decision reads. Exercised against the REAL
 * registry and the real generated build map, both at the library point and
 * through the preview byte route's gate (`isInlineTransportEligible`).
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  semanticRendererRegistry,
  representationProviderRegistry,
} from "@cinatra-ai/objects/artifact-renderer-registry";

import { downloadDispositionFor } from "@/lib/artifacts/artifact-read";
import { systemRepresentationProviderSpecs } from "@/lib/artifacts/system-artifact-renderer-registrar";
import {
  isInlineTransportEligible,
  _resetFirstPartySeedForTests,
} from "@/app/artifacts/[id]/renderer-resolution";

const ORG = "org_scriptable_4847";
const PACK = "@example-org/page-artifact"; // not in the generated map: a non-system pack

function declare(pattern: string, slot: "preview" | "detail" = "preview"): void {
  representationProviderRegistry.registerProvider(ORG, {
    packageName: PACK,
    pattern,
    slot,
    generation: 1,
  });
}

afterEach(() => {
  semanticRendererRegistry._clearForTests();
  representationProviderRegistry._clearForTests(true);
  _resetFirstPartySeedForTests();
});

describe("the preview-slot lookup never resolves a form that can run script (cinatra#4847)", () => {
  it("resolves no package-declared text/html or XHTML provider at the preview slot", () => {
    declare("text/html");
    declare("application/xhtml+xml");
    expect(representationProviderRegistry.resolve(ORG, "text/html", "preview")).toBeNull();
    expect(representationProviderRegistry.resolve(ORG, "application/xhtml+xml", "preview")).toBeNull();
  });

  it("resolves no first-party default for the HTML class at the preview slot", () => {
    representationProviderRegistry.registerFirstPartyDefault({ pattern: "text/html", slot: "preview", ref: "example" });
    expect(representationProviderRegistry.resolve(ORG, "text/html", "preview")).toBeNull();
  });

  it("refuses the HTML class in any spelling of case and parameters", () => {
    const spelled = "Text/HTML; charset=utf-8";
    declare(spelled);
    expect(representationProviderRegistry.resolve(ORG, spelled, "preview")).toBeNull();
  });

  it("leaves a package's detail view for HTML resolving as before", () => {
    declare("text/html", "detail");
    expect(representationProviderRegistry.resolve(ORG, "text/html", "detail")?.tier).toBe("extension");
  });

  it("binds no system base to a form that can run script at any slot", () => {
    const scriptable = systemRepresentationProviderSpecs().filter((s) =>
      ["text/html", "application/xhtml+xml"].includes(s.pattern.toLowerCase()),
    );
    expect(scriptable).toEqual([]);
  });
});

describe("the preview byte route never serves a form that can run script inline (cinatra#4847)", () => {
  it("refuses a package-declared text/html preview provider", () => {
    declare("text/html");
    expect(isInlineTransportEligible(ORG, "text/html")).toBe(false);
  });

  it("refuses a package-declared XHTML preview provider", () => {
    declare("application/xhtml+xml");
    expect(isInlineTransportEligible(ORG, "application/xhtml+xml")).toBe(false);
  });

  it("refuses the HTML class in any spelling of case and parameters", () => {
    const spelled = "Text/HTML; charset=utf-8";
    declare(spelled);
    expect(isInlineTransportEligible(ORG, spelled)).toBe(false);
  });

  it("still admits a package-declared form that cannot run script", () => {
    declare("application/x-example-report");
    expect(isInlineTransportEligible(ORG, "application/x-example-report")).toBe(true);
  });

  it("keeps SVG inline under the sandbox profile, as the image base's form", () => {
    expect(isInlineTransportEligible(ORG, "image/svg+xml")).toBe(true);
  });

  it("keeps a refused form downloadable: the download disposition is attachment", () => {
    expect(downloadDispositionFor("text/html", "page.html")).toMatch(/^attachment;/);
  });
});
