"use client";

import Link from "next/link";
import { TabsListRow } from "@/components/tabs-list-row";
import { Tabs, TabsTrigger } from "@/components/ui/tabs";
import { buildAgentPackageBasePath } from "@/lib/agent-url";

export type AgentInstanceNavProps = {
  agentId: string;
  instanceId: string;
  /**
   * cinatra#2487: the "overview" member is gone. `AgentPageLayout` was the only
   * consumer of this component and it always passed `includeSetupTab`, so the
   * Overview trigger could never render and no caller ever passed
   * `activeTab="overview"`. The prop and its dead branch are removed with it —
   * the agent workspace is Setup / Trigger / Permissions.
   */
  /**
   * AND `"none"`, WHICH LIGHTS NOTHING (cinatra#3068 fix leg 3). The ratified
   * drawing, on a step drawn inside this frame: "A step shown inside the frame
   * selects nothing ... no tab is drawn selected." No trigger in the strip
   * carries that value, so the strip keeps every tab it has and draws none of
   * them selected -- the strip stays a pure function of `showTriggerTab`, and
   * this member changes only what is lit, never what is present.
 *
   * `"none"` NAMES NO TRIGGER THE STRIP CARRIES (cinatra#3182 item 8, and with
   * it cinatra#3168's dangling reference).
   *
   * Application Design — Agents, the run view's conditional-tab section: "A step
   * drawn inside this frame never lights a tab the strip does not carry." A run
   * standing at its scheduling step is standing at a STEP, not in the body of a
   * tab, so the frame must be able to say "nothing is selected" — and say it
   * without pointing at a tab that is not rendered. Radix selects the trigger
   * whose value matches, so a value no trigger carries lights nothing while the
   * strip itself is unchanged: the same tabs on every route, which is the
   * constant frame cinatra#2487 bought.
   */
  activeTab: "setup" | "run" | "trigger" | "permissions" | "none";
  /**
   * When true, renders the Trigger tab.
   * Only shown when agent_run_triggers row exists AND triggerType IN ('scheduled','recurring')
   * — `shouldShowPersistentTab` in instance-screens.tsx is the single predicate,
   * and EVERY route that mounts this shell computes it the same way so the strip
   * does not change between tabs (Application Design — Agents §I).
   * Hidden for immediate runs, unstarted runs, and runs with no trigger configured.
   */
  showTriggerTab?: boolean;
  /**
   * The scope base the run is read under (cinatra#3693): the tabs of a run
   * that lives under a scope stay under it. Absent on the bare route, where
   * every href is exactly what it was.
   */
  scopeBase?: string | null;
};

export function AgentInstanceNav({
  agentId,
  instanceId,
  activeTab,
  showTriggerTab = false,
  scopeBase,
}: AgentInstanceNavProps) {
  // agentId may be "vendor/packageName" (new package-name routing) — split and
  // encode each segment separately so the slash is preserved as a path separator.
  const agentPath = agentId.includes("/")
    ? agentId.split("/").map(encodeURIComponent).join("/")
    : encodeURIComponent(agentId);
  // Through the package builder rather than the instance one: the strip is
  // also drawn for the reserved `new` launcher (the Permissions empty state).
  const base = `${buildAgentPackageBasePath(agentPath, { scopeBase: scopeBase ?? null })}/${encodeURIComponent(instanceId)}`;

  // Application Design — Agents §I: the strip is part of the constant frame, so
  // the SAME run must offer the SAME tabs on EVERY route — otherwise the
  // Permissions trigger, and with it the etched rule's start point, move when
  // you switch tabs.
  //
  // The strip is therefore a pure function of `showTriggerTab` and NOTHING
  // else. In particular it must never fall back to `activeTab` to force a tab
  // into view: that would make /trigger show a tab /setup and /permissions hide
  // for the same run, which is exactly the shift this component is fixing.
  // Callers MUST pass the same predicate (`shouldShowPersistentTab`) on every
  // route.
  return (
    <Tabs value={activeTab}>
      <TabsListRow>
        <TabsTrigger value="setup" asChild>
          <Link href={base}>Setup</Link>
        </TabsTrigger>

        {/* THE TAB IS NAMED FOR WHAT IT SHOWS (cinatra#3004): the schedule
            form, in the state this run's schedule is in. The route keeps its
            path — a person's bookmark still opens the same surface — and only
            the word a reader sees changes, because "trigger" is not a word this
            surface uses any more. */}
        {showTriggerTab && (
          <TabsTrigger value="trigger" asChild>
            <Link href={`${base}/trigger`}>Schedule</Link>
          </TabsTrigger>
        )}
        <TabsTrigger value="permissions" asChild>
          <Link href={`${base}/permissions`}>Permissions</Link>
        </TabsTrigger>
      </TabsListRow>
    </Tabs>
  );
}
