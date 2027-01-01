// Required provider connectors must declare routable defaults.
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import {
  ALLOWED_MODEL_IDS,
  LLM_PROVIDERS,
} from "../llm-provider-policy";
import {
  recordLlmProviderDeclarations,
  requiredGeneratedLlmProviderDeclarationEntries,
} from "./helpers/activated-llm-provider-declarations";

// cinatra#5115: core keeps no hand-written copy. The build-known declarations
// are the generated map (written from the connectors' manifests at build time);
// ALLOWED_MODEL_IDS answers from the declarations the host records at
// activation, so this file records them as the host does.
//
// Only the REQUIRED provider connectors' declarations are read: they are present
// in every installation (the required-only CI universe included), so this file
// reads the same catalog in every run.
const GENERATED = await requiredGeneratedLlmProviderDeclarationEntries();
const REQUIRED_PROVIDERS = GENERATED.map((e) => e.declaration.provider);
const BUILD_KNOWN_LLM_PROVIDER_DECLARATIONS = Object.fromEntries(
  GENERATED.map((e) => [e.declaration.provider, e.declaration]),
);
let clearDeclarations: () => void = () => {};
beforeAll(() => {
  clearDeclarations = recordLlmProviderDeclarations(GENERATED);
});
afterAll(() => clearDeclarations());

describe("LLM model catalog", () => {
  // red-first-pin: reads a provider connector declaration from every required provider connector
  it("reads a provider connector declaration from every required provider connector", () => {
    // Guards against a vacuous pass: the required set carries provider connectors,
    // each provider at most once, and only known provider ids.
    expect(GENERATED.length).toBeGreaterThan(0);
    expect(new Set(REQUIRED_PROVIDERS).size).toBe(REQUIRED_PROVIDERS.length);
    for (const provider of REQUIRED_PROVIDERS) expect(LLM_PROVIDERS).toContain(provider);
  });

  // red-first-pin: every declared provider default is itself a declared, routable model id
  it("every declared provider default is itself a declared, routable model id", () => {
    for (const provider of REQUIRED_PROVIDERS) {
      const declaration = BUILD_KNOWN_LLM_PROVIDER_DECLARATIONS[provider];
      const allowed = ALLOWED_MODEL_IDS[provider];
      expect(allowed.length).toBeGreaterThan(0);
      expect(allowed).toContain(declaration.models.default);
    }
  });
});
