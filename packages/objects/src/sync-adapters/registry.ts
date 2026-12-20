import type { ObjectSyncAdapter } from "./adapter";

// ---------------------------------------------------------------------------
// ObjectSyncAdapterRegistry — in-memory registry for object sync adapters
// ---------------------------------------------------------------------------

/**
 * In-memory registry for `ObjectSyncAdapter` instances. Mirrors the
 * idempotent replace-by-id semantics of `objectTypeRegistry`.
 *
 * No `server-only` — the registry is populated at server startup but the
 * exported singleton is TypeScript-safe in the client bundle too (it only
 * holds interface references, no live connections).
 *
 * Register concrete adapters from a connector package's
 * `integration/module.ts` during startup.
 *
 * The object sync adapter registry is named to disambiguate it from
 * transport "connector" packages.
 */
class ObjectSyncAdapterRegistryImpl {
  private entries: Map<string, ObjectSyncAdapter> = new Map();
  // Parallel provenance index: adapter id -> the extension package that
  // registered it (cinatra#6463). Only populated when a caller passes
  // `packageName`; host registrations (no package) are absent here, so
  // `removeByPackage` never touches them. Mirrors objectTypeRegistry.
  private packageByAdapter: Map<string, string> = new Map();

  /**
   * Register (or replace by id) an adapter. `packageName` records which
   * extension package registered it, so the extension teardown (archive,
   * uninstall, hot update) can remove exactly that package's adapters via
   * `removeByPackage`. The provenance follows the LATEST registration of the id:
   * a registration without a package leaves the id provenance-less.
   */
  register(adapter: ObjectSyncAdapter, packageName?: string): void {
    if (this.entries.has(adapter.id) && this.entries.get(adapter.id) !== adapter) {
      // Dev-mode warning for adapter ID collisions. Replace-by-id semantics
      // match objectTypeRegistry.
      console.warn(
        `[objectSyncAdapterRegistry] Replacing existing adapter with id "${adapter.id}"`,
      );
    }
    this.entries.set(adapter.id, adapter);
    if (packageName) {
      this.packageByAdapter.set(adapter.id, packageName);
    } else {
      this.packageByAdapter.delete(adapter.id);
    }
  }

  /**
   * Remove every adapter the package registered and return the removed adapter
   * ids. Without this, an adapter a torn-down extension registered kept
   * receiving projection work in the running process until a restart (for
   * example after a hot update to a version that no longer registers it). Safe
   * no-op for a package that registered nothing or registered without
   * provenance.
   */
  removeByPackage(packageName: string): string[] {
    const removed: string[] = [];
    for (const [id, pkg] of this.packageByAdapter) {
      if (pkg === packageName) {
        this.entries.delete(id);
        this.packageByAdapter.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  getAdaptersForType(type: string): ObjectSyncAdapter[] {
    return Array.from(this.entries.values()).filter((a) =>
      a.supportedTypes.includes(type),
    );
  }

  getAdapter(id: string): ObjectSyncAdapter | null {
    return this.entries.get(id) ?? null;
  }

  listAll(): readonly ObjectSyncAdapter[] {
    return Array.from(this.entries.values());
  }

  /** @internal Only for tests. */
  _clearForTests(): void {
    this.entries.clear();
    this.packageByAdapter.clear();
  }
}

export const objectSyncAdapterRegistry = new ObjectSyncAdapterRegistryImpl();
