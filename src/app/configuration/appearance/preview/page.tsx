import type { Metadata } from "next";

import DesignFixturesPage from "@/app/design-fixtures/page";
import { requireAdminSession } from "@/lib/auth-session";

export const metadata: Metadata = { title: "Appearance preview" };

/**
 * The preview frame's document (cinatra#4731): the design fixtures page,
 * framed by the appearance screen, which paints the draft palette into it
 * (src/lib/theme/preview-frame.ts). Admin only, like every page under
 * /configuration, and chromeless (`bypassesAppShellForPathname`), so the frame
 * shows the components and no second sidebar. The route holds no preview
 * logic and reads no request value: without the screen around it, it renders
 * the instance's stored look, as /design-fixtures does.
 */
export default async function AppearancePreviewPage() {
  await requireAdminSession();
  return <DesignFixturesPage />;
}
