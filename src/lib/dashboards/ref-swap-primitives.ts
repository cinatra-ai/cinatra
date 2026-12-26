// The reference-swap primitives the artifact-edit-text tile may name
// (cinatra#5577). A tile in a dashboard contribution declares its primitive by
// name in its configuration (`refSwapPrimitive`); the edit action resolves that
// name here and does only what the declaration says. Every primitive writes
// through the generic object update (`objects_update`), which runs its own
// object.update check, the type schema and draft-lock gates, and records the
// change set the version-history tile reads.
//
// A declaration names, per artifact field it may swap, the field that holds the
// artifact's representation revision beside it (or null when the object keeps
// no revision there). Both are written in one update, so an artifact/revision
// pair never points at two different artifacts. A declaration without a field
// list swaps any configured field and writes no revision.
//
// Core declares one primitive, `objects_update`, which names no type and no
// field. A package that keeps an artifact together with its revision declares
// its own primitive under its package name (`<package>/<local name>`). A name
// that resolves to no declaration is refused by the action before any artifact
// is created; core holds no list of package primitives.

export type RefSwapPrimitiveDeclaration = {
  /** The name a tile configuration gives as `refSwapPrimitive`. */
  readonly name: string;
  /**
   * The artifact fields this primitive may swap, each mapped to the field that
   * holds the artifact's representation revision (null: none). Absent: any
   * configured field, no revision written.
   */
  readonly fields?: Readonly<Record<string, string | null>>;
  /** The package that declared it; absent for core's own primitive. */
  readonly sourcePackageName?: string;
};

/** The swap a declared primitive asks for, for one configured field. */
export type RefSwapPlan = {
  readonly artifactField: string;
  readonly revisionField: string | null;
};

export type RefSwapResolution =
  | { ok: true; plan: RefSwapPlan }
  | { ok: false; code: string; message: string };

/** Core's own primitive: the configured field only, through the generic update. */
export const CORE_REF_SWAP_PRIMITIVE = "objects_update";

const declarations = new Map<string, RefSwapPrimitiveDeclaration>();

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function freezeDeclaration(declaration: RefSwapPrimitiveDeclaration): RefSwapPrimitiveDeclaration {
  if (!declaration || !isNonEmptyString(declaration.name)) {
    throw new Error("a ref-swap primitive declaration needs a non-empty name");
  }
  let fields: Readonly<Record<string, string | null>> | undefined;
  if (declaration.fields !== undefined) {
    if (!declaration.fields || typeof declaration.fields !== "object" || Array.isArray(declaration.fields)) {
      throw new Error(`ref-swap primitive "${declaration.name}": fields must be an object`);
    }
    const entries: Array<[string, string | null]> = [];
    for (const [artifactField, revisionField] of Object.entries(declaration.fields)) {
      if (!isNonEmptyString(artifactField)) {
        throw new Error(`ref-swap primitive "${declaration.name}": an artifact field name is empty`);
      }
      if (revisionField !== null && (!isNonEmptyString(revisionField) || revisionField === artifactField)) {
        throw new Error(
          `ref-swap primitive "${declaration.name}": the revision field of "${artifactField}" must be null or a ` +
            "non-empty field name other than the artifact field",
        );
      }
      entries.push([artifactField, revisionField]);
    }
    if (entries.length === 0) {
      throw new Error(`ref-swap primitive "${declaration.name}": fields must name at least one artifact field`);
    }
    fields = Object.freeze(Object.fromEntries(entries));
  }
  return Object.freeze({
    name: declaration.name,
    ...(fields ? { fields } : {}),
    ...(declaration.sourcePackageName ? { sourcePackageName: declaration.sourcePackageName } : {}),
  });
}

/**
 * Register a declared primitive. A package's primitive must carry its package
 * name and be named `<package>/<local name>`; the same name from another
 * package, or core's own name, is refused. The same package may replace its
 * own declaration.
 */
export function registerRefSwapPrimitive(declaration: RefSwapPrimitiveDeclaration): void {
  const frozen = freezeDeclaration(declaration);
  if (frozen.sourcePackageName !== undefined) {
    const prefix = `${frozen.sourcePackageName}/`;
    if (!frozen.name.startsWith(prefix) || frozen.name.length === prefix.length) {
      throw new Error(
        `ref-swap primitive "${frozen.name}" must be named "${prefix}<local name>" by the package that declares it`,
      );
    }
  }
  const existing = declarations.get(frozen.name);
  if (existing && existing.sourcePackageName !== frozen.sourcePackageName) {
    throw new Error(`ref-swap primitive "${frozen.name}" is already declared`);
  }
  declarations.set(frozen.name, frozen);
}

/** Remove every primitive a package declared (its teardown). */
export function unregisterRefSwapPrimitivesForPackage(sourcePackageName: string): string[] {
  const removed: string[] = [];
  for (const [name, declaration] of declarations) {
    if (declaration.sourcePackageName === sourcePackageName) {
      declarations.delete(name);
      removed.push(name);
    }
  }
  return removed;
}

export function getRefSwapPrimitive(name: string): RefSwapPrimitiveDeclaration | undefined {
  return declarations.get(name);
}

/**
 * Resolve the swap a tile asks for. Fails closed: a missing primitive name, a
 * name with no declaration, or a configured field the declaration does not
 * list is refused with a code, and nothing is written.
 */
export function resolveRefSwap(refSwapPrimitive: unknown, parentObjectField: unknown): RefSwapResolution {
  if (!isNonEmptyString(parentObjectField)) {
    return {
      ok: false,
      code: "port_edit_text_missing_field",
      message: "The tile's configuration names no parentObjectField.",
    };
  }
  if (!isNonEmptyString(refSwapPrimitive)) {
    return {
      ok: false,
      code: "port_edit_text_missing_refswap",
      message: "The tile's configuration names no refSwapPrimitive.",
    };
  }
  const declaration = declarations.get(refSwapPrimitive);
  if (!declaration) {
    return {
      ok: false,
      code: "port_edit_text_unsupported_refswap",
      message: `No ref-swap primitive "${refSwapPrimitive}" is declared.`,
    };
  }
  if (declaration.fields === undefined) {
    return { ok: true, plan: { artifactField: parentObjectField, revisionField: null } };
  }
  if (!Object.hasOwn(declaration.fields, parentObjectField)) {
    return {
      ok: false,
      code: "port_edit_text_undeclared_field",
      message: `The ref-swap primitive "${refSwapPrimitive}" does not declare the field "${parentObjectField}".`,
    };
  }
  return {
    ok: true,
    plan: { artifactField: parentObjectField, revisionField: declaration.fields[parentObjectField] ?? null },
  };
}

registerRefSwapPrimitive({ name: CORE_REF_SWAP_PRIMITIVE });

// LEGACY ALIAS, shrink-only: a tile stored before cinatra#5577 names the old
// primitive `blog_post_update`, which wrote the post's artifact AND its
// representation revision. The alias keeps that pair write through the generic
// update. No new tile may use it; it leaves with cinatra#4522.
registerRefSwapPrimitive({
  name: "blog_post_update",
  fields: { postArtifactId: "postRepresentationRevisionId" },
});
