/**
 * cinatra#4847: the host never serves inline a form that can run script,
 * whichever package declares a provider for it. Exercised against the REAL
 * representation-provider registry and the real generated build map, so the
 * byte route's one gate (`isInlineTransportEligible`) is proven, not mocked.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  semanticRendererRegistry,
  representationProviderRegistry,
} from "@cinatra-ai/objects/artifact-renderer-registry";

import { downloadDispositionFor } from "@/lib/artifacts/artifact-read";

import { isInlineTransportEligible, _resetFirstPartySeedForTests } from "../renderer-resolution";

const ORG = "org_scriptable_4847";
const PACK = "@example-org/page-artifact"; // not in the generated map: a non-system pack

function declarePreview(pattern: string): void {
  representationProviderRegistry.registerProvider(ORG, {
    packageName: PACK,
    pattern,
    slot: "preview",
    generation: 1,
  });
}

afterEach(() => {
  semanticRendererRegistry._clearForTests();
  representationProviderRegistry._clearForTests(true);
  _resetFirstPartySeedForTests();
});

describe("a form that can run script is never served inline (cinatra#4847)", () => {
  it("refuses a package-declared text/html preview provider", () => {
    declarePreview("text/html");
    expect(representationProviderRegistry.resolve(ORG, "text/html", "preview")?.tier).toBe("extension");
    expect(isInlineTransportEligible(ORG, "text/html")).toBe(false);
  });

  it("refuses a package-declared XHTML preview provider", () => {
    declarePreview("application/xhtml+xml");
    expect(isInlineTransportEligible(ORG, "application/xhtml+xml")).toBe(false);
  });

  it("refuses the HTML class in any spelling of case and parameters", () => {
    const spelled = "Text/HTML; charset=utf-8";
    declarePreview(spelled);
    expect(representationProviderRegistry.resolve(ORG, spelled, "preview")?.tier).toBe("extension");
    expect(isInlineTransportEligible(ORG, spelled)).toBe(false);
  });

  it("still admits a package-declared form that cannot run script", () => {
    declarePreview("application/x-example-report");
    expect(isInlineTransportEligible(ORG, "application/x-example-report")).toBe(true);
  });

  it("keeps SVG inline under the sandbox profile, as the image base's form", () => {
    expect(isInlineTransportEligible(ORG, "image/svg+xml")).toBe(true);
  });

  it("keeps a refused form downloadable: the download disposition is attachment", () => {
    expect(downloadDispositionFor("text/html", "page.html")).toMatch(/^attachment;/);
  });
});
