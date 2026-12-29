// The WordPress + Drupal assistant configs (cinatra#1823, epic #1037 P4.1) are
// VALID assistant sidecars, DISTINCT from @cinatra's, and build CMS-specific
// runtimes (a CMS-authoring system skill + CMS persona — NOT the
// chat-assistant-core bundle).

import { describe, expect, it } from "vitest";
import { assistantConfigSchema } from "@/lib/assistant-config";
import { cinatraAssistantConfig } from "../cinatra-assistant-config";
import { buildAssistantRuntimeConfig } from "../ports";
import {
  wordpressAssistantConfig,
  WORDPRESS_ASSISTANT_SKILL_BUNDLE,
  drupalAssistantConfig,
  DRUPAL_ASSISTANT_SKILL_BUNDLE,
} from "../cms-assistant-config";
import * as cmsAssistantConfigModule from "../cms-assistant-config";

describe("CMS assistant configs — validity + distinctness (cinatra#1823)", () => {
  it("both parse against the P1 assistant_config schema", () => {
    expect(assistantConfigSchema.safeParse(wordpressAssistantConfig).success).toBe(true);
    expect(assistantConfigSchema.safeParse(drupalAssistantConfig).success).toBe(true);
  });

  it("neither reuses cinatraAssistantConfig verbatim (persona AND skillBundle differ)", () => {
    for (const cfg of [wordpressAssistantConfig, drupalAssistantConfig]) {
      expect(cfg).not.toEqual(cinatraAssistantConfig);
      expect(cfg.persona).not.toBe(cinatraAssistantConfig.persona);
      expect(cfg.skillBundle).not.toEqual(cinatraAssistantConfig.skillBundle);
      // The CMS bundles are the authoring skills, NOT the chat-assistant-core bundle.
      expect(cfg.skillBundle[0]).not.toBe("chat-assistant-core");
    }
    // WordPress and Drupal are themselves distinct from each other.
    expect(wordpressAssistantConfig).not.toEqual(drupalAssistantConfig);
    expect(wordpressAssistantConfig.persona).not.toBe(drupalAssistantConfig.persona);
  });

  it("the module exports only the configs, skill bundles and personas (no test-only runtime builders)", () => {
    expect(Object.keys(cmsAssistantConfigModule).sort()).toEqual([
      "DRUPAL_ASSISTANT_PERSONA",
      "DRUPAL_ASSISTANT_SKILL_BUNDLE",
      "WORDPRESS_ASSISTANT_PERSONA",
      "WORDPRESS_ASSISTANT_SKILL_BUNDLE",
      "drupalAssistantConfig",
      "wordpressAssistantConfig",
    ]);
  });

  it("each builds a runtime whose system skill is the CMS authoring core + persona is the CMS persona", () => {
    const wp = buildAssistantRuntimeConfig(wordpressAssistantConfig, {
      assistant: "wp",
      assistantPackageName: "@cinatra-ai/wordpress-assistant",
    });
    expect(wp.systemSkillId).toContain(WORDPRESS_ASSISTANT_SKILL_BUNDLE[0]);
    expect(wp.systemSkillId).not.toContain("chat-assistant-core");
    expect(wp.fallbackPersona).toBe(wordpressAssistantConfig.persona);
    expect(wp.assistantPackageName).toBe("@cinatra-ai/wordpress-assistant");

    const dr = buildAssistantRuntimeConfig(drupalAssistantConfig, {
      assistant: "dr",
      assistantPackageName: "@cinatra-ai/drupal-assistant",
    });
    expect(dr.systemSkillId).toContain(DRUPAL_ASSISTANT_SKILL_BUNDLE[0]);
    expect(dr.systemSkillId).not.toContain("chat-assistant-core");
    expect(dr.fallbackPersona).toBe(drupalAssistantConfig.persona);
    expect(dr.assistantPackageName).toBe("@cinatra-ai/drupal-assistant");
  });
});
