import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { requireAdminSession } from "@/lib/auth-session";
import { UserImpersonationPanel } from "./user-impersonation-panel";
import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";

export default async function ImpersonatePage() {
  const session = await requireAdminSession();
  const requestHeaders = await headers();
  const listedUsers = await auth.api
    .listUsers({
      headers: requestHeaders,
      query: {
        limit: 200,
        sortBy: "createdAt",
        sortDirection: "desc",
      },
    })
    .catch(() => ({ users: [] }));

  const users = (listedUsers?.users ?? []).map((user) => {
    const email = user.email ?? "";
    const isAssistant = email.endsWith("@system.local") || !("role" in user && user.role != null);
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      username: "username" in user && typeof user.username === "string" ? user.username : null,
      image: user.image,
      role: "role" in user && typeof user.role === "string" ? user.role : null,
      isAssistant,
    };
  });

  return (
    <Main className="min-h-screen">
      <PageContent className="flex flex-col gap-6 pb-8">
        <UserImpersonationPanel currentUserId={session.user.id} users={users} />
      </PageContent>
    </Main>
  );
}
