import { OrganizationView } from "@daveyplate/better-auth-ui";
import { organizationViewPaths } from "@daveyplate/better-auth-ui/server";
import { requireAdminSession } from "@/lib/auth-session";
import { Card, CardContent } from "@/components/ui/card";
import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";

export function generateStaticParams() {
  return Object.values(organizationViewPaths).map((path) => ({ path }));
}

export default async function PermissionsOrganizationPage({
  params,
}: {
  params: Promise<{ path: string }>;
}) {
  await requireAdminSession();
  const { path } = await params;

  return (
    <Main className="min-h-screen">
      <PageContent className="flex flex-col gap-6 pb-8">
        <Card className="border-line bg-surface backdrop-blur-none">
          <CardContent className="p-6">
            <div className="mb-6">
              <p className="section-kicker">Permissions</p>
              <h1 className="mt-4 text-3xl font-semibold tracking-tight text-foreground">
                Workspace administration
              </h1>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">
                Manage workspace details, members, invitations, and related access controls.
              </p>
            </div>
            <OrganizationView path={path} />
          </CardContent>
        </Card>
      </PageContent>
    </Main>
  );
}
