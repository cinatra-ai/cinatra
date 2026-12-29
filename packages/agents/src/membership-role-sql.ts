/**
 * Reads a stored membership's comma-separated roles as `storedMembershipRoles` does: does it
 * hold one the product knows? SQL text, because it is asked inside the statement that writes.
 */
export const holdsMembershipRoleSql = (role: string): string =>
  `EXISTS (SELECT 1 FROM unnest(string_to_array(${role}, ',')) AS roles(word) ` +
  `WHERE regexp_replace(word, '^[[:space:]]+|[[:space:]]+$', '', 'g') IN ('owner', 'admin', 'member'))`;
