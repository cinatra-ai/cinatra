// BIND ONE LIST TO ANOTHER BY A KEY (cinatra#5278): the pure step behind the
// passthrough tool `list_bind`.
//
// The MEMBER list is one a model wrote; the AUTHORITY list is a reviewed one.
// Every member is paired with exactly one authority entry by key, and the
// authority's values of the mapped fields overwrite the member's, so a value
// the model changed never survives the step. The rules, in the order they run:
//
//   1. Both values are lists of at most `maxEntries` entries; every entry is an
//      object whose key field is a non-blank string. Keys are compared trimmed.
//   2. No two authority entries share a key (checked over the whole list).
//   3. Authority entries in which a `dropWhenBlank` field is blank are left out;
//      their number is answered as `dropped`.
//   4. Every member's key is the key of a kept authority entry, no two members
//      share a key, and every kept authority entry has a member.
//   5. Each member's mapped fields take the authority entry's values (a field
//      the authority entry lacks is removed from the member); its other fields
//      pass through unchanged; no unmapped authority field is copied.
//   6. `requireNonBlank` fields are checked on the result, after the overwrite.
//   7. When `mustContain` is given, its text must not be blank (empty or only
//      white space): a blank text is refused before anything else, never read
//      as "no check". The member's `mustContain.field` is a string that
//      contains the text (trimmed).
//
// The member's key field keeps the member's own value unless `fields` maps it
// to the authority's key field.
//
// ORDER RULE: the answer lists the members in the order of the kept authority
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
  dropWhenBlank?: readonly string[];
  maxEntries: number;
};

export type FlowListBindRefusalCode =
  | "not_a_list"
  | "too_many_entries"
  | "entry_not_an_object"
  | "entry_key_blank"
  | "authority_key_twice"
  | "member_key_unknown"
  | "member_key_twice"
  | "authority_without_member"
  | "required_field_blank"
  | "required_text_blank"
  | "text_missing";

export type FlowListBindResult =
  | { ok: true; members: Array<Record<string, unknown>>; dropped: number }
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

  // Left out before the exactly-one check: an entry in which a named field is blank.
  const dropWhenBlank = options.dropWhenBlank ?? [];
  const droppedBecause = new Map<string, string>();
  const kept: number[] = [];
  for (const [index, entry] of authority.entries.entries()) {
    const blankField = dropWhenBlank.find((field) => isBlank(own(entry, field)));
    if (blankField === undefined) kept.push(index);
    else droppedBecause.set(authority.keys[index]!, blankField);
  }

  const memberOfKey = new Map<string, number>();
  for (const [index, key] of members.keys.entries()) {
    const blankField = droppedBecause.get(key);
    if (blankField !== undefined) {
      return refuse(
        "member_key_unknown",
        `member ${index + 1} has the key "${key}", whose authority entry was left out because its field "${blankField}" is blank`,
      );
    }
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
  for (const authorityIndex of kept) {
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
  return { ok: true, members: bound, dropped: authority.entries.length - kept.length };
}
