import { parseAssistantDeclaration } from "@cinatra-ai/sdk-extensions/assistant-declaration";

export const samplePackage = "@example-vendor/sample-assistant";
export const sampleConfig = {
  formatVersion: 1,
  assistant: {
    abiVersion: 1,
    displayName: "Sample",
    preferredTag: "sample",
    persona: "Answer questions.",
    skillBundle: ["sample-skill"],
    launch: { kind: "local" },
    delivery: { kind: "host-runtime" },
  },
};
export const sampleDeclaration = parseAssistantDeclaration(sampleConfig, { packageName: samplePackage })!;
