// The libraries and hosts that the model providers core pins name (cinatra#7999).
// Written by hand. scripts/extensions/__tests__/connector-model-rule.test.mjs compares
// it with the pinned commits and prints the right values when a pin changes them.
export const PINNED_MODEL_FACTS = Object.freeze({
  libraries: Object.freeze(["@anthropic-ai/sdk", "@google/genai", "openai"]),
  hosts: Object.freeze(["api.anthropic.com", "api.openai.com"]),
});
