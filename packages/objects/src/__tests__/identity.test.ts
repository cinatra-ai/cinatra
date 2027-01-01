// The identity of a record that names the CRM it belongs to (cinatra#7129).
//
// red-first-expect: expected 
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { objectTypeRegistry } from "../registry";
import { hashIdentity, resolveIdentity } from "../identity";

const TYPE = "@fixture-scope/fixture-entries:contact";
const entry = { external_id: "7", external_source: "@example/crm-one", external_workspace: "ws-1" };
const identity = (patch: Record<string, unknown>) => resolveIdentity(TYPE, { ...entry, ...patch });

describe("an external id that names its source", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>?]>([
    ["the same number in another CRM", { external_source: "@example/crm-two" }],
    ["the same number in another workspace", { external_workspace: "ws-2" }],
    ["the same number in a CRM without a workspace", { external_workspace: undefined }],
    ["a number that differs only by its case", { external_id: "7a" }, { external_id: "7A" }],
    ["a workspace that differs only by its case", { external_workspace: "WS-1" }],
    ["values that read the same when they are joined", { external_source: "a", external_workspace: "b:c" }, { external_source: "a:b", external_workspace: "c" }],
  ])("%s is another record", (_name, a, b = {}) => {
    expect(identity(a)).not.toBe(identity(b));
  });

  it.each(["", " "])("a blank workspace %j names no workspace", (external_workspace) => {
    expect(identity({ external_workspace })).toBe(identity({ external_workspace: undefined }));
  });

  it("is the same record whatever else the entry says", () => {
    expect(identity({ name: "Ada" })).toBe(identity({ name: "Ada Example", title: "CTO" }));
  });

  it("is another record under another type", () => {
    expect(resolveIdentity("@fixture-scope/fixture-entries:account", entry)).not.toBe(identity({}));
  });
});

describe("an external id without a source keeps its identity", () => {
  it.each([{ external_id: " Ab-7 " }, { externalId: "ab-7" }, { external_id: "ab-7", external_source: " " }])("%j", (data) => {
    expect(resolveIdentity(TYPE, data)).toBe(hashIdentity(TYPE, "external:ab-7"));
  });

  it("falls through to the type's own key, and to none", () => {
    objectTypeRegistry.register(
      { type: TYPE, category: "record", identityKey: (d: { email?: string }) => d.email ?? null } as never,
      "@fixture-scope/fixture-entries",
    );
    expect(resolveIdentity(TYPE, { email: "a@fixture.example" })).toBe(hashIdentity(TYPE, "a@fixture.example"));
    expect(resolveIdentity(TYPE, { external_source: "@example/crm-one" })).toBeNull();
  });
});
