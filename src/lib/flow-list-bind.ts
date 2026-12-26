// BIND ONE LIST TO ANOTHER BY A KEY (cinatra#5278): the pure step behind the
// passthrough tool `list_bind`.
//
// The MEMBER list is one a model wrote; the AUTHORITY list is a reviewed one.
// Every member is paired with exactly one authority entry by key, and the
// authority's values of the mapped fields overwrite the member's, so a value
// the model changed never survives the step. The rules, in the order they run:
//
//   1. Both values are lists of at most `maxEntries` entries; every entry is an
//      object whose key field is a non-blank string (a key of another type is
//      refused, never converted). Keys are compared trimmed.
//   2. No two authority entries share a key (checked over the whole list).
//   3. Every member's key is the key of an authority entry, no two members
//      share a key, and every authority entry has a member.
//   4. Each member's mapped fields take the authority entry's values (a field
//      the authority entry lacks is removed from the member); its other fields
//      pass through unchanged; no unmapped authority field is copied.
//   5. `requireNonBlank` fields are checked on the result, after the overwrite.
//   6. When `mustContain` is given, its text must not be blank (empty or only
//      white space): a blank text is refused before anything else, never read
//      as "no check". The member's `mustContain.field` is a string that
//      contains the text (trimmed).
//
// The member's key field keeps the member's own value unless `fields` maps it
// to the authority's key field.
//
// ORDER RULE: the answer lists the members in the order of the authority
// entries, never in the order the model wrote them.
//
// A refusal names the offending key or 1-based position, and no partial list
// is answered. No input/output and no package knowledge: every name comes from
// the options, which the flow step declares.

export type FlowListBindOptions = {
  memberKey: string;
  authorityKey: string;
  /** `[memberField, authorityField]` pairs. */
  fields: ReadonlyArray<readonly [string, string]>;
  requireNonBlank?: readonly string[];
  mustContain?: { field: string; text: string } | null;
  maxEntries: number;
};

export type FlowListBindRefusalCode =
  | "not_a_list"
  | "too_many_entries"
  | "entry_not_an_object"
  | "entry_key_blank"
  | "entry_key_not_text"
  | "authority_key_twice"
  | "member_key_unknown"
  | "member_key_twice"
  | "authority_without_member"
  | "required_field_blank"
  | "required_text_blank"
  | "text_missing";

export type FlowListBindResult =
  | { ok: true; members: Array<Record<string, unknown>> }
  | { ok: false; code: FlowListBindRefusalCode; reason: string };

type Entry = Record<string, unknown>;

function refuse(code: FlowListBindRefusalCode, reason: string): FlowListBindResult {
  return { ok: false, code, reason };
}

function isPlainObject(v: unknown): v is Entry {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** An own field's value; undefined when the entry does not hold it as its own. */
function own(entry: Entry, field: string): unknown {
  return Object.prototype.hasOwnProperty.call(entry, field) ? entry[field] : undefined;
}

/** Blank: absent, null, or a string of only white space. */
function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

/** Check a list's shape and read each entry's trimmed key, or answer the refusal. */
function readKeyedList(
  value: unknown,
  side: "member" | "authority",
  keyField: string,
  maxEntries: number,
): { entries: Entry[]; keys: string[] } | FlowListBindResult {
  if (!Array.isArray(value)) return refuse("not_a_list", `the ${side} list is not a list`);
  if (value.length > maxEntries) {
    return refuse(
      "too_many_entries",
      `the ${side} list has ${value.length} entries; this step binds at most ${maxEntries}`,
    );
  }
  const keys: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isPlainObject(entry)) {
      return refuse("entry_not_an_object", `${side} ${index + 1} is not an object`);
    }
    const key = own(entry, keyField);
    if (key !== undefined && key !== null && typeof key !== "string") {
      return refuse(
        "entry_key_not_text",
        `${side} ${index + 1} has a key of type ${typeof key} in its field "${keyField}"; a key is text`,
      );
    }
    if (typeof key !== "string" || key.trim() === "") {
      return refuse("entry_key_blank", `${side} ${index + 1} has no key in its field "${keyField}"`);
    }
    keys.push(key.trim());
  }
  return { entries: value as Entry[], keys };
}

/** Bind the member list to the authority list. Pure: reads only its arguments, writes nothing. */
export function bindListByKey(
  memberList: unknown,
  authorityList: unknown,
  options: FlowListBindOptions,
): FlowListBindResult {
  if (options.mustContain && options.mustContain.text.trim() === "") {
    return refuse(
      "required_text_blank",
      `the required text for the field "${options.mustContain.field}" (mustContain) is blank; a step that wants no text check leaves mustContain out`,
    );
  }
  const authority = readKeyedList(authorityList, "authority", options.authorityKey, options.maxEntries);
  if ("ok" in authority) return authority;
  const members = readKeyedList(memberList, "member", options.memberKey, options.maxEntries);
  if ("ok" in members) return members;

  const authorityPosition = new Map<string, number>();
  for (const [index, key] of authority.keys.entries()) {
    const earlier = authorityPosition.get(key);
    if (earlier !== undefined) {
      return refuse(
        "authority_key_twice",
        `authority entries ${earlier + 1} and ${index + 1} have the same key "${key}"`,
      );
    }
    authorityPosition.set(key, index);
  }

  const memberOfKey = new Map<string, number>();
  for (const [index, key] of members.keys.entries()) {
    if (!authorityPosition.has(key)) {
      return refuse("member_key_unknown", `member ${index + 1} has the key "${key}", which is not in the authority list`);
    }
    const earlier = memberOfKey.get(key);
    if (earlier !== undefined) {
      return refuse("member_key_twice", `members ${earlier + 1} and ${index + 1} have the same key "${key}"`);
    }
    memberOfKey.set(key, index);
  }

  const bound: Array<Record<string, unknown>> = [];
  for (const authorityIndex of authority.keys.keys()) {
    const key = authority.keys[authorityIndex]!;
    const memberIndex = memberOfKey.get(key);
    if (memberIndex === undefined) {
      return refuse("authority_without_member", `the authority entry with the key "${key}" has no member`);
    }
    const authorityEntry = authority.entries[authorityIndex]!;
    // Built as entries, so a member field of any name stays a plain own field.
    const fields = new Map<string, unknown>(Object.entries(members.entries[memberIndex]!));
    for (const [memberField, authorityField] of options.fields) {
      if (Object.prototype.hasOwnProperty.call(authorityEntry, authorityField)) {
        fields.set(memberField, authorityEntry[authorityField]);
      } else {
        fields.delete(memberField);
      }
    }
    for (const field of options.requireNonBlank ?? []) {
      if (isBlank(fields.get(field))) {
        return refuse("required_field_blank", `the member with the key "${key}" has a blank field "${field}"`);
      }
    }
    if (options.mustContain) {
      const text = options.mustContain.text.trim();
      const value = fields.get(options.mustContain.field);
      if (typeof value !== "string" || !value.includes(text)) {
        return refuse(
          "text_missing",
          `the field "${options.mustContain.field}" of the member with the key "${key}" does not contain the required text`,
        );
      }
    }
    bound.push(Object.fromEntries(fields));
  }
  return { ok: true, members: bound };
}

// ---------------------------------------------------------------------------
// ONE RECORD PER ENTRY OF A LIST (cinatra#5278, step three): the pure mapping
// behind the list form of the passthrough tool `objects_save_many`, run on the
// whole list before the first save.
//
//   1. The value is a list of 1 to `maxEntries` entries, each an object.
//   2. Each entry holds every mapped entry field as its own (a value of any
//      type, null included); a missing one is refused, never left out.
//   3. The record holds the mapped fields under their object field names and
//      the constants, and nothing else of the entry.
//   4. `requireNonBlank` fields are checked on the record.
//
// A refusal names the 0-based item and the field, and no record list is
// answered. The options come from the flow step; this function knows no field.
// ---------------------------------------------------------------------------

export type FlowListSaveOptions = {
  /** `[entryField, objectField]` pairs. */
  fields: ReadonlyArray<readonly [string, string]>;
  /** `[objectField, value]` pairs, written as they are into every record. */
  constants: ReadonlyArray<readonly [string, unknown]>;
  requireNonBlank?: readonly string[];
  maxEntries: number;
};

export type FlowListSaveRefusalCode =
  | "not_a_list"
  | "no_entries"
  | "too_many_entries"
  | "entry_not_an_object"
  | "mapped_field_missing"
  | "required_field_blank";

export type FlowListSaveResult =
  | { ok: true; records: Array<Record<string, unknown>> }
  | { ok: false; code: FlowListSaveRefusalCode; reason: string };

/** Map every entry of `list` to the record its save writes. Pure: reads only its arguments, writes nothing. */
export function mapListForSave(list: unknown, options: FlowListSaveOptions): FlowListSaveResult {
  const no = (code: FlowListSaveRefusalCode, reason: string): FlowListSaveResult => ({ ok: false, code, reason });
  if (!Array.isArray(list)) return no("not_a_list", "the list is not a list");
  if (list.length === 0) return no("no_entries", `the list holds no entries; this step saves 1 to ${options.maxEntries}`);
  if (list.length > options.maxEntries) {
    return no("too_many_entries", `the list has ${list.length} entries; this step saves at most ${options.maxEntries}`);
  }
  const records: Array<Record<string, unknown>> = [];
  for (const [index, entry] of list.entries()) {
    if (!isPlainObject(entry)) return no("entry_not_an_object", `item ${index} is not an object`);
    // Built as entries, so an object field of any name stays a plain own field.
    const record = new Map<string, unknown>();
    for (const [entryField, objectField] of options.fields) {
      const value = own(entry, entryField);
      if (value === undefined) {
        return no("mapped_field_missing", `item ${index} has no field "${entryField}"`);
      }
      record.set(objectField, value);
    }
    for (const [objectField, value] of options.constants) record.set(objectField, value);
    for (const field of options.requireNonBlank ?? []) {
      if (isBlank(record.get(field))) {
        return no("required_field_blank", `item ${index} has a blank field "${field}"`);
      }
    }
    records.push(Object.fromEntries(record));
  }
  return { ok: true, records };
}
