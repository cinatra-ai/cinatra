// The host's capability resolver with no LLM connector installed.
export function getLlmProviderSurface(): null {
  return null;
}

// No price list provider installed either.
export function chooseModelPriceListProvider(): "not-installed" {
  return "not-installed";
}
