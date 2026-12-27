// The bridge tests exercise the real run resolver with a live member fixture.
export const betterAuthUsers = { id: "users.id", role: "users.role" };
export const betterAuthMembers = { id: "members.id", userId: "userId", organizationId: "orgId" };
export const betterAuthDb = {
  select: () => ({
    from: () => ({
      where: () => ({ limit: async () => [{ id: "member", role: "user" }] }),
    }),
  }),
};
