/** Vitest stub for `@/lib/better-auth-db`: nobody belongs to an organization or has a grant. */
export const readUserIsOrgMember = async (_userId: string, _organizationId: string): Promise<boolean> => false;
export const readTeamsForUser = async (_userId: string, _organizationId: string): Promise<{ id: string }[]> => [];
export const readProjectGrantsForUserInOrg = async (): Promise<{ projectId: string }[]> => [];
