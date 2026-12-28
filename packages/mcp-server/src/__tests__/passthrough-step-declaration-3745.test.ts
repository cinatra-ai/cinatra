/**
 * cinatra#3745 — the host reads a registration's `passthroughStep` once and totally: only the exact values "read" and
 * "publishing" open a tool to a flow step's call without a model; everything else declares nothing.
 */
import { describe, expect, it } from "vitest";
import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration, primitiveProvenanceStamp } from "../capability-plan";

const HOST = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
const plan = (config: unknown) => planPrimitiveRegistration({ name: "example_tool", config, order: 0, host: HOST });

describe("a registration's passthroughStep", () => {
  it("carries the two exact values on the planned entry, a host's and an extension's", () => {
    for (const value of ["read", "publishing"] as const) {
      expect(plan({ passthroughStep: value }).declaredPassthroughStep).toBe(value);
      const stamped = plan({ passthroughStep: value, ...primitiveProvenanceStamp({ ownerPackage: "@example/connector", resolvedVersion: "1.0.0" }) });
      expect(stamped.ownerPackage).toBe("@example/connector");
      expect(stamped.declaredPassthroughStep).toBe(value);
    }
  });

  it("declares nothing for any other value, and for a config or a property that cannot be read", () => {
    const throwing = Object.defineProperty({}, "passthroughStep", { get: () => { throw new Error("no"); } });
    for (const config of [{}, null, "read", throwing, ...[undefined, null, true, 1, "", "Read", "READ", " read", "write", "publish",
      ["read"], { kind: "read" }, new String("read")].map((passthroughStep) => ({ passthroughStep }))]) {
      expect(plan(config).declaredPassthroughStep).toBe(null);
    }
  });

  it("reads the property once, so a second answer never counts", () => {
    let reads = 0;
    const config = Object.defineProperty({}, "passthroughStep", { get: () => (reads++ === 0 ? "read" : "publishing") });
    expect(plan(config).declaredPassthroughStep).toBe("read");
    expect(reads).toBe(1);
  });
});

describe("a registration's destinationArgument", () => {
  it("reads the publishing tool's argument once", () => {
    let reads = 0;
    const config = { passthroughStep: "publishing", get destinationArgument() { return reads++ ? "other" : "harbor"; } };
    // red-first-expect: expected undefined to be 'harbor'
    expect(plan(config).declaredDestinationArgument).toBe("harbor");
    expect(reads).toBe(1);
    expect(plan({ ...primitiveProvenanceStamp({ ownerPackage: "@example/ferry", resolvedVersion: "1.0.0" }),
      passthroughStep: "publishing", destinationArgument: "harbor" }).declaredDestinationArgument).toBe("harbor");
  });

  it("ignores unreadable declarations and tools that do not publish", () => {
    for (const destinationArgument of [undefined, null, false, 1, "", " ", ["harbor"], {}, new String("harbor")]) {
      expect(plan({ passthroughStep: "publishing", destinationArgument }).declaredDestinationArgument).toBeNull();
    }
    expect(plan({ passthroughStep: "publishing", get destinationArgument() { throw new Error("no"); } })
      .declaredDestinationArgument).toBeNull();
    for (const passthroughStep of ["read", undefined]) {
      expect(plan({ passthroughStep, destinationArgument: "harbor" }).declaredDestinationArgument).toBeNull();
    }
  });
});
