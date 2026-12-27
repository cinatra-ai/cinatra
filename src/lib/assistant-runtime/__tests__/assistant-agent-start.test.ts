// cinatra#7915: which assistant may start which agent, row by row of the issue's
// table, for an assistant with a model of its own and for one that uses the
// installation's default model.
//
// Real: the check, the turn's own reading of the model, the parsing of the stored
// config, the projection of the delivery. Doubles: the stored row and the
// installed providers.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({
  state: {
    row: null as { name: string | null; assistantConfig: string | null; delivery: string } | null,
    /** Set-up providers; the first is the installation's default. */
    providers: [] as string[],
    modelReads: 0,
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", async (importOriginal) => {
  class BoundDefaultProviderUnavailableError extends Error {}
  return {
    ...(await importOriginal<object>()),
    BoundDefaultProviderUnavailableError,
    resolveProviderAdapter: async (provider: string) => {
      state.modelReads += 1;
      return state.providers.includes(provider) ? { provider } : null;
    },
    resolveBoundDefaultAdapter: async () => {
      state.modelReads += 1;
      if (state.providers.length === 0) throw new BoundDefaultProviderUnavailableError();
      return { provider: state.providers[0] };
    },
  };
});
vi.mock("@/lib/assistant-registry-reader", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readAssistantDeclarationByPrincipalId: async (id: string) => {
    if (id === "unreadable") throw new Error("the store is down");
    return id === "assistant-1" ? state.row : null;
  },
}));

import { NAMED_AGENT_START_PRIMITIVE } from "@/lib/lifecycle/named-agent-start-mcp";

// Loaded in each test: before the check exists, every test fails by its name.
// red-first-expect: Cannot find module
const load = () => import("../assistant-agent-start");
type Check = Awaited<ReturnType<typeof load>>;
const mayAssistantStartAgent = async (...args: Parameters<Check["mayAssistantStartAgent"]>) =>
  (await load()).mayAssistantStartAgent(...args);
const refuseAssistantAgentStart = async (...args: Parameters<Check["refuseAssistantAgentStart"]>) =>
  (await load()).refuseAssistantAgentStart(...args);

const AGENT = { name: "Report", packageName: "@example/report-agent" };
const OTHER = "@example/other-agent";

function assistant(config: Record<string, unknown> = {}, delivery = "host-runtime") {
  state.row = {
    name: "Writer",
    assistantConfig: JSON.stringify({ persona: "p", skillBundle: ["s"], ...config }),
    delivery,
  };
}
const ask = async () => (await mayAssistantStartAgent("assistant-1", AGENT)).answer;

beforeEach(() => {
  state.providers = ["openai", "gemini"];
  state.modelReads = 0;
  assistant();
});

describe.each([
  // The default model is the first provider: a tool model, unless a row says otherwise.
  { model: "a model of its own", prefs: { provider: "openai" }, noTools: { provider: "gemini" }, defaults: ["gemini", "openai"] },
  { model: "the default model", prefs: {}, noTools: {}, defaults: ["openai"] },
])("an assistant with $model", ({ model, prefs, noTools, defaults }) => {
  const own = model !== "the default model";
  beforeEach(() => {
    state.providers = defaults;
  });

  it("row 1: a model that works without tools cannot run agents", async () => {
    state.providers = own ? ["openai", "gemini"] : ["gemini", "openai"];
    assistant({ modelPrefs: noTools });
    expect(await ask()).toBe("cannot_run_agents");
  });

  it("row 1: no model set up cannot run agents", async () => {
    state.providers = own ? ["gemini"] : [];
    assistant({ modelPrefs: prefs });
    expect(await ask()).toBe("cannot_run_agents");
  });

  it("row 2: allowed tools without a tool that starts agents cannot run agents", async () => {
    assistant({ modelPrefs: prefs, allowedTools: ["web_search"] });
    expect(await ask()).toBe("cannot_run_agents");
  });

  it("row 3: allowed agents without this agent cannot run this agent", async () => {
    assistant({ modelPrefs: prefs, allowedAgents: [OTHER] });
    expect(await ask()).toBe("cannot_run_this_agent");
  });

  it("row 4: otherwise yes, with lists that name the tool and the agent and without lists", async () => {
    assistant({ modelPrefs: prefs });
    expect(await ask()).toBe("yes");
    for (const tool of (await load()).AGENT_START_TOOLS) {
      assistant({ modelPrefs: prefs, allowedTools: [tool], allowedAgents: [OTHER, AGENT.packageName] });
      expect(await ask()).toBe("yes");
    }
  });
});

it("the turn's reading of its model: tools, no tools, none set up", async () => {
  const { assistantTurnHasTools } = await import("../runtime");
  expect(await assistantTurnHasTools({ provider: "openai" })).toBe(true);
  expect(await assistantTurnHasTools({ provider: "gemini" })).toBe(false);
  expect(await assistantTurnHasTools({})).toBe(true);
  state.providers = [];
  expect(await assistantTurnHasTools({ provider: "openai" })).toBe(false);
  expect(await assistantTurnHasTools({})).toBe(false);
});

describe("an assistant that answers through an outside service", () => {
  it.each(["webhook", "mcp-poll"])("%s: its declaration alone decides, no model is read", async (delivery) => {
    state.providers = [];
    assistant({}, delivery);
    expect(await ask()).toBe("yes");
    assistant({ allowedTools: ["web_search"] }, delivery);
    expect(await ask()).toBe("cannot_run_agents");
    assistant({ allowedAgents: [OTHER] }, delivery);
    expect(await ask()).toBe("cannot_run_this_agent");
    expect(state.modelReads).toBe(0);
  });
});

describe("the assistant that is asked", () => {
  it("the built-in one is asked with its own config and the default model", async () => {
    expect(await mayAssistantStartAgent("cinatra", AGENT)).toEqual({ answer: "yes", assistantName: "Cinatra" });
    state.providers = [];
    expect((await mayAssistantStartAgent("cinatra", AGENT)).answer).toBe("cannot_run_agents");
  });

  it.each(["unknown", "unreadable"])("one that is %s runs no agents", async (id) => {
    expect((await mayAssistantStartAgent(id, AGENT)).answer).toBe("cannot_run_agents");
  });

  it("one with a stored config that does not parse runs no agents", async () => {
    state.row = { name: "Writer", assistantConfig: "{", delivery: "host-runtime" };
    expect(await ask()).toBe("cannot_run_agents");
  });

  it("an agent without a package name is in no list", async () => {
    assistant({ allowedAgents: [OTHER] });
    expect((await mayAssistantStartAgent("assistant-1", { packageName: null })).answer).toBe("cannot_run_this_agent");
  });
});

describe("a start from a tool call", () => {
  const frame = (delegation: string, name?: string) => ({ delegatedActor: { delegation, assistant: name } });

  it("the tools that start an agent are the ones of the two chats", async () => {
    expect((await load()).AGENT_START_TOOLS).toEqual(["agent_run", NAMED_AGENT_START_PRIMITIVE]);
  });

  it.each(["chat", "public_site_widget"])("%s: the refusal names the assistant and the agent", async (delegation) => {
    expect(await refuseAssistantAgentStart(frame(delegation, "assistant-1"), AGENT)).toBeNull();
    assistant({ allowedAgents: [OTHER] });
    expect(await refuseAssistantAgentStart(frame(delegation, "assistant-1"), AGENT)).toEqual({
      code: "ASSISTANT_CANNOT_RUN_THIS_AGENT",
      error: "Writer cannot run Report. Nothing was started.",
    });
    assistant({ allowedTools: ["web_search"] });
    expect(await refuseAssistantAgentStart(frame(delegation, "assistant-1"), AGENT)).toEqual({
      code: "ASSISTANT_CANNOT_RUN_AGENTS",
      error: "Writer cannot run agents, so it cannot run Report. Nothing was started.",
    });
  });

  it.each(["chat", "public_site_widget"])("%s: a turn that names no assistant starts nothing", async (delegation) => {
    expect((await refuseAssistantAgentStart(frame(delegation), AGENT))?.code).toBe("ASSISTANT_CANNOT_RUN_AGENTS");
  });

  it("a call without a chat asks no assistant", async () => {
    for (const other of [undefined, {}, { delegatedActor: null }, frame("agent_run")]) {
      expect(await refuseAssistantAgentStart(other, AGENT)).toBeNull();
    }
    expect(state.modelReads).toBe(0);
  });
});
