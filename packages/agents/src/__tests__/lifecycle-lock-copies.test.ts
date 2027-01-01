import { describe, expect, it, vi } from "vitest";

/** One full turn of the event loop: an operation that does not wait for the lock gets on. */
const oneTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function copies() {
  const first = await import("../materialize-agent-package");
  vi.resetModules();
  const second = await import("../materialize-agent-package");
  expect(first.withInstallLock).not.toBe(second.withInstallLock);
  expect(first.withGlobalExtensionLifecycleLock).not.toBe(second.withGlobalExtensionLifecycleLock);
  return [first, second] as const;
}

describe("lifecycle lock across module copies", () => {
  it.each(["same package", "global", "different packages"])("orders %s", async (mode) => {
    const [first, second] = await copies();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const hold = async () => {
      entered.resolve();
      await release.promise;
      events.push("end first");
    };
    const next = async () => { events.push("start second"); };
    const a = mode === "global"
      ? first.withGlobalExtensionLifecycleLock(hold)
      : first.withInstallLock("@fixture/one", hold);
    await entered.promise;
    const b = mode === "global"
      ? second.withGlobalExtensionLifecycleLock(next)
      : second.withInstallLock(mode === "same package" ? "@fixture/one" : "@fixture/two", next);
    await oneTurn();
    release.resolve();
    await Promise.all([a, b]);
    expect(events).toEqual(["end first", "start second"]);
  });

  it("re-enters both locks inline through the other copy", async () => {
    const [first, second] = await copies();
    await first.withInstallLock("@fixture/one", async () => {
      const inner = vi.fn(async () => {});
      const done = second.withInstallLock("@fixture/one", inner);
      // One turn of the event loop; the outer call still holds the package.
      await oneTurn();
      expect(inner).toHaveBeenCalledOnce();
      await done;
    });
  });
});
