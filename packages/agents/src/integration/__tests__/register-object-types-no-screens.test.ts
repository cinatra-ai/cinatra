import { beforeEach, describe, expect, it, vi } from "vitest";
import { objectTypeRegistry } from "@cinatra-ai/objects";

// The server registers the agent template object type for every route that
// builds the agents module (the tool server, the agent-to-agent route, the
// model bridge). The registration must not load a screen module: it names the
// type, its schema and its lifecycle, and nothing draws through its renderer
// slots (cinatra#5649).
const screens = vi.hoisted(() => ({ loaded: [] as string[] }));

vi.mock("../renderers", () => {
  screens.loaded.push("../renderers");
  return {
    AgentTemplateListRow: () => null,
    AgentTemplateCard: () => null,
    AgentTemplateDetail: () => null,
  };
});

import { AGENT_TEMPLATE_TYPE_ID } from "../../agent-builder-ids";
import { registerAgentBuilderObjectTypes } from "../register-object-types";

beforeEach(() => {
  objectTypeRegistry._clearForTests();
});

describe("the server registration of the agent template object type (cinatra#5649)", () => {
  // red-first-expect: AssertionError: expected [ '../renderers' ] to deeply equal []
  it("loads no screen module", () => {
    registerAgentBuilderObjectTypes();
    expect(screens.loaded).toEqual([]);
  });

  it("registers the type with its schema and lifecycle", () => {
    registerAgentBuilderObjectTypes();
    const def = objectTypeRegistry.resolve(AGENT_TEMPLATE_TYPE_ID);
    expect(def).toBeTruthy();
    expect(def?.category).toBe("project");
    expect(def?.lifecycle).toEqual({ sources: ["user"], mutableBy: ["user", "agent"] });
    expect(def?.schema.safeParse({}).success).toBe(false);
  });
});
