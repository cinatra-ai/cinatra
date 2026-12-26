import { describe, expect, it } from "vitest";
import * as translators from "../a2ui-translator";
import {
  translateHintToA2UiMessages,
  translateSetupGroupToA2UiMessages,
  A2UI_DEFAULT_CATALOG_ID,
} from "../a2ui-translator";
import { A2UI_BASIC_CATALOG_ID, type UpdateDataModelMessage, type UpdateComponentsMessage } from "../a2ui-messages";

describe("translateHintToA2UiMessages", () => {
  // pure function — no async needed, no external calls
  it("is a synchronous pure function (no async required)", () => {
    const result = translateHintToA2UiMessages("surf-1", { type: "card_list", items: [] });
    expect(Array.isArray(result)).toBe(true);
  });

  it("null hint returns empty array", () => {
    expect(translateHintToA2UiMessages("surf-1", null)).toEqual([]);
  });

  it("undefined hint returns empty array", () => {
    expect(translateHintToA2UiMessages("surf-1", undefined)).toEqual([]);
  });

  it("tool_call_summary hint returns empty array", () => {
    expect(translateHintToA2UiMessages("surf-1", { type: "tool_call_summary" })).toEqual([]);
  });

  it("unknown hint type returns empty array", () => {
    expect(translateHintToA2UiMessages("surf-1", { type: "unknown_type" })).toEqual([]);
  });

  describe("contacts_table", () => {
    const hint = {
      type: "contacts_table" as const,
      columns: ["name", "email"],
      rows: [{ name: "Alice", email: "alice@example.com" }],
      title: "Contacts",
    };

    it("returns updateComponents as first message with correct surfaceId", () => {
      const msgs = translateHintToA2UiMessages("run-001", hint);
      const update = msgs[0] as UpdateComponentsMessage;
      expect(update.version).toBe("1.0");
      expect(update.updateComponents.surfaceId).toBe("run-001");
      expect(update.updateComponents.components.length).toBeGreaterThan(0);
    });

    it("returns updateDataModel with rows", () => {
      const msgs = translateHintToA2UiMessages("run-001", hint);
      const dataMsg = msgs[1] as UpdateDataModelMessage;
      expect(dataMsg.version).toBe("1.0");
      expect(dataMsg.updateDataModel.surfaceId).toBe("run-001");
      const val = dataMsg.updateDataModel.value as { rows: unknown[] };
      expect(val.rows).toEqual(hint.rows);
    });

    it("produces exactly 2 messages", () => {
      const msgs = translateHintToA2UiMessages("run-001", hint);
      expect(msgs).toHaveLength(2);
    });
  });

  describe("card_list", () => {
    const hint = {
      type: "card_list" as const,
      items: [{ title: "Card A", description: "Desc A" }],
      title: "My Cards",
    };

    it("returns updateComponents as first message with correct surfaceId", () => {
      const msgs = translateHintToA2UiMessages("run-002", hint);
      const update = msgs[0] as UpdateComponentsMessage;
      expect(update.updateComponents.surfaceId).toBe("run-002");
    });

    it("returns updateDataModel with items", () => {
      const msgs = translateHintToA2UiMessages("run-002", hint);
      const dataMsg = msgs[1] as UpdateDataModelMessage;
      const val = dataMsg.updateDataModel.value as { items: unknown[] };
      expect(val.items).toEqual(hint.items);
    });

    it("produces exactly 2 messages", () => {
      expect(translateHintToA2UiMessages("run-002", hint)).toHaveLength(2);
    });
  });

  describe("text_sections", () => {
    const hint = {
      type: "text_sections" as const,
      sections: [
        { heading: "Intro", body: "Some text" },
        { heading: "Details", body: "More text" },
      ],
      title: "Report",
    };

    it("returns updateComponents as first and only message (no updateDataModel)", () => {
      const msgs = translateHintToA2UiMessages("run-003", hint);
      expect(msgs).toHaveLength(1);
      const first = msgs[0] as UpdateComponentsMessage;
      expect(first.updateComponents).toBeDefined();
      expect(first.updateComponents.surfaceId).toBe("run-003");
    });

    it("components include section heading texts as literals", () => {
      const msgs = translateHintToA2UiMessages("run-003", hint);
      const update = msgs[0] as UpdateComponentsMessage;
      const componentTexts = update.updateComponents.components
        .map((c) => c["text"])
        .filter(Boolean);
      expect(componentTexts).toContain("Intro");
      expect(componentTexts).toContain("Details");
    });
  });
});

describe("translateSetupGroupToA2UiMessages", () => {
  const baseSchema = {
    type: "object",
    properties: {
      website: { type: "string", title: "Website", format: "uri" },
      senderName: { type: "string", title: "Sender name" }, // optional
      followUp: { type: "array", title: "Follow-up", items: { type: "integer" } },
    },
    required: ["website", "followUp"],
  };

  it("returns exactly 3 messages in order: createSurface, updateComponents, updateDataModel", () => {
    const msgs = translateSetupGroupToA2UiMessages("surf-1", baseSchema, { website: "https://a.com" }, "rt-1");
    expect(msgs).toHaveLength(3);
    expect("createSurface" in msgs[0]).toBe(true);
    expect("updateComponents" in msgs[1]).toBe(true);
    expect("updateDataModel" in msgs[2]).toBe(true);
  });

  it("createSurface names the spec's basic catalog and sendDataModel === true", () => {
    const msgs = translateSetupGroupToA2UiMessages("surf-1", baseSchema, {}, "rt-1");
    const first = msgs[0] as { createSurface: { catalogId: string; sendDataModel: boolean } };
    expect(first.createSurface.catalogId).toBe(A2UI_DEFAULT_CATALOG_ID);
    expect(A2UI_DEFAULT_CATALOG_ID).toBe(A2UI_BASIC_CATALOG_ID);
    expect(first.createSurface.catalogId).toBe(A2UI_DEFAULT_CATALOG_ID);
    expect(first.createSurface.sendDataModel).toBe(true);
  });

  it("updateComponents root Column.children orders required fields first, then optional, ending with submit_label + submit_btn", () => {
    const msgs = translateSetupGroupToA2UiMessages("surf-1", baseSchema, {}, "rt-1");
    const update = msgs[1] as { updateComponents: { components: Array<{ id: string; component: string; children?: string[] }> } };
    const root = update.updateComponents.components.find((c) => c.id === "root");
    expect(root?.children).toEqual(["title", "field_0", "field_1", "field_2", "submit_label", "submit_btn"]);
  });

  it("submit Button has variant 'primary' and action.event.name === 'approve_review_task' with the passed reviewTaskId as a bare constant of its context", () => {
    const msgs = translateSetupGroupToA2UiMessages("surf-1", baseSchema, {}, "rt-42");
    const update = msgs[1] as { updateComponents: { components: Array<Record<string, unknown>> } };
    const btn = update.updateComponents.components.find((c) => c.id === "submit_btn") as Record<string, unknown>;
    expect(btn.variant).toBe("primary");
    expect(btn.child).toBe("submit_label");
    expect(btn.action).toMatchObject({ event: { name: "approve_review_task", context: { reviewTaskId: "rt-42", values: { "@path": "/" } } } });
  });

  it("excludes x-hidden fields from components AND from root children", () => {
    const schemaWithHidden = {
      type: "object",
      properties: {
        website: { type: "string", title: "Website" },
        campaignId: { type: "string", title: "Campaign id", "x-hidden": true },
      },
      required: ["website", "campaignId"],
    };
    const msgs = translateSetupGroupToA2UiMessages("surf-1", schemaWithHidden, {}, "rt-1");
    const update = msgs[1] as { updateComponents: { components: Array<{ id: string; component: string; label?: string; children?: string[] }> } };
    const fields = update.updateComponents.components.filter((c) => c.component === "TextField");
    expect(fields.map((c) => [c.id, c.label])).toEqual([["field_0", "Website"]]);
    const root = update.updateComponents.components.find((c) => c.id === "root");
    expect(root?.children).toEqual(["title", "field_0", "submit_label", "submit_btn"]);
  });

  it("updateDataModel.path is '/' and value is the passed currentValues object", () => {
    const current = { website: "https://a.com", senderName: "Alice" };
    const msgs = translateSetupGroupToA2UiMessages("surf-1", baseSchema, current, "rt-1");
    const third = msgs[2] as { updateDataModel: { path: string; value: unknown } };
    expect(third.updateDataModel.path).toBe("/");
    expect(third.updateDataModel.value).toEqual(current);
  });
});

describe("the translators core holds", () => {
  it("are generic: a presentation hint and a setup group, none for one family's step (cinatra#5849)", () => {
    expect(Object.keys(translators).filter((name) => /^translate/.test(name)).sort()).toEqual([
      "translateHintToA2UiMessages",
      "translateSetupGroupToA2UiMessages",
    ]);
  });
});
