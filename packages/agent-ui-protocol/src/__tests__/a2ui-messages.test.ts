import { describe, expect, it } from "vitest";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_MESSAGE_TYPES,
} from "../a2ui-messages";
import type {
  A2UiMessageType,
  A2UiMessage,
  CreateSurfaceMessage,
  UpdateComponentsMessage,
  UpdateDataModelMessage,
  DeleteSurfaceMessage,
  CallRendererFunctionMessage,
  AgentFunctionResponseMessage,
  ComponentDefinition,
} from "../a2ui-messages";

describe("a2ui-messages type definitions", () => {
  it("A2UI_MESSAGE_TYPES is a const array with the 6 message types", () => {
    expect(Array.isArray(A2UI_MESSAGE_TYPES)).toBe(true);
    expect(A2UI_MESSAGE_TYPES).toContain("createSurface");
    expect(A2UI_MESSAGE_TYPES).toContain("updateComponents");
    expect(A2UI_MESSAGE_TYPES).toContain("updateDataModel");
    expect(A2UI_MESSAGE_TYPES).toContain("deleteSurface");
    expect(A2UI_MESSAGE_TYPES).toContain("callRendererFunction");
    expect(A2UI_MESSAGE_TYPES).toContain("agentFunctionResponse");
    expect(A2UI_MESSAGE_TYPES).toHaveLength(6);
  });

  it("CreateSurfaceMessage has correct shape", () => {
    const msg: CreateSurfaceMessage = {
      version: "1.0",
      createSurface: { surfaceId: "test-surface", catalogId: A2UI_BASIC_CATALOG_ID },
    };
    expect(msg.version).toBe("1.0");
    expect(msg.createSurface.surfaceId).toBe("test-surface");
    expect(msg.createSurface.catalogId).toBe(A2UI_BASIC_CATALOG_ID);
  });

  it("UpdateComponentsMessage has correct shape", () => {
    const comp: ComponentDefinition = {
      id: "root",
      component: "Column",
    };
    const msg: UpdateComponentsMessage = {
      version: "1.0",
      updateComponents: { surfaceId: "test-surface", components: [comp] },
    };
    expect(msg.updateComponents.components).toHaveLength(1);
  });

  it("UpdateDataModelMessage has correct shape", () => {
    const msg: UpdateDataModelMessage = {
      version: "1.0",
      updateDataModel: { surfaceId: "test-surface", path: "/", value: { rows: [] } },
    };
    expect(msg.updateDataModel.path).toBe("/");
  });

  it("DeleteSurfaceMessage has correct shape", () => {
    const msg: DeleteSurfaceMessage = {
      version: "1.0",
      deleteSurface: { surfaceId: "test-surface" },
    };
    expect(msg.deleteSurface.surfaceId).toBe("test-surface");
  });

  it("A2UiMessage union type accepts all variants", () => {
    const msgs: A2UiMessage[] = [
      { version: "1.0", createSurface: { surfaceId: "s1", catalogId: A2UI_BASIC_CATALOG_ID } },
      { version: "1.0", updateComponents: { surfaceId: "s1", components: [] } },
      { version: "1.0", updateDataModel: { surfaceId: "s1", path: "/", value: null } },
      { version: "1.0", deleteSurface: { surfaceId: "s1" } },
      { version: "1.0", callRendererFunction: { surfaceId: "s1", functionCallId: "c1", callFunction: { "@call": "now", catalogId: A2UI_BASIC_CATALOG_ID } } },
      { version: "1.0", agentFunctionResponse: { functionCallId: "c1", value: 1 } },
    ];
    expect(msgs).toHaveLength(6);
  });

  it("a function call and a function response have their spec shapes", () => {
    const call: CallRendererFunctionMessage = {
      version: "1.0",
      callRendererFunction: { functionCallId: "c1", callFunction: { "@call": "now", catalogId: A2UI_BASIC_CATALOG_ID } },
    };
    const failed: AgentFunctionResponseMessage = {
      version: "1.0",
      agentFunctionResponse: { functionCallId: "c1", error: { code: "x", message: "y" } },
    };
    expect([call.callRendererFunction.surfaceId, "error" in failed.agentFunctionResponse]).toEqual([undefined, true]);
  });

  it("A2UiMessageType is inferred from A2UI_MESSAGE_TYPES", () => {
    const t: A2UiMessageType = "createSurface";
    expect(A2UI_MESSAGE_TYPES).toContain(t);
  });
});
