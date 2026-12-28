import type { Metadata } from "next";
import Link from "next/link";
// The GitHub connection client is CONNECTOR-owned since cinatra#975 Wave 3 —
// this page resolves the relocated client lazily. Tested degradation: an
// absent connector renders the not-connected library state (no OAuth
// settings, no repositories) instead of breaking the page. The published
// settings read STRIPS the stored personal-access-token (least-privilege —
// the PAT field below is WRITE-ONLY, matching the codebase's secret-field
// convention).
import { resolveGitHubConnectionClient } from "@/lib/connector-client-providers";
import { getNangoFrontendConfig, getNangoStatus, getPrimarySavedNangoConnection } from "@/lib/nango-system";
import { NangoUserConnectButton } from "@cinatra-ai/sdk-ui/nango";
import { StatusPill } from "@/components/ui/status-pill";
import {
  readAgentSkillMatches,
  readAgentsForSkillMatching,
} from "@/lib/agents-store";
import { dedupSkillsByName, listInstalledSkills, readSchedule, readLatestBatchRun, skillMatchesStore } from "@cinatra-ai/skills";
import { readSkillsStorageConfig } from "@cinatra-ai/skills/store";
// Rendering this page exposes agent lists, skill lists, match rows, and
// OAuth/PAT settings, so gate the page boundary in addition to downstream
// server actions. `requireAdminSession()` redirects non-admin actors to
// /not-authorized before read-side data is fetched.
import { requireAdminSession } from "@/lib/auth-session";
import { ChangeRepoButton } from "./change-repo-modal";
import { setupHrefForConnection } from "./setup-href-for-connection";
import { AddMatchSkillSelector, RemoveMatchForm } from "./matches-client";
import { MatchesStatusPanel } from "./_matches-status-panel";
import { MatchesCronPicker } from "./_matches-cron-picker";
import { MatchesBatchModal } from "./_matches-batch-modal";
// Danger-zone client component for recreating the skills library.
import { RecreateLibrarySection } from "./recreate-library-section";
import { MatchesRowAction } from "./_matches-row-action";
import { SkillAutosaveForm } from "./skill-autosave-form";
import { SaveSkillsDataPathForm } from "./save-skills-data-path-form";
import { SaveSkillsGitHubPatForm } from "./save-skills-github-pat-form";
import {
  refreshAgentsAndMatchAction,
  deprecateSkillFromEfficacyAction,
  dismissDeprecationCandidateAction,
  reinstateDeprecationCandidateAction,
} from "./actions";
// S10 efficacy loop (cinatra#1368): per-skill exposure/invocation + deprecation
// candidates.
import {
  readSkillEfficacy,
  SKILL_DEPRECATION_MIN_EXPOSURE_SAMPLE,
  type SkillEfficacyRow,
} from "@/lib/skill-efficacy";
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "@/components/ui/table";
import type { StatusPillStatus } from "@/components/ui/status-pill";
import { PageHeader } from "@/components/page-header";
import { PageContent } from "@/components/page-content";
import { Main } from "@/components/layout/main";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Field, FieldLabel } from "@/components/ui/field";
import { AlertDescription } from "@/components/ui/alert";
import { StatusAlert } from "@/components/status-alert";
import { SettingsTabNav } from "@/components/settings-tab-nav";

export const metadata: Metadata = { title: "Skills Administration" };

const TABS = [
  { value: "library", label: "Library" },
  { value: "autosave", label: "Autosave" },
  { value: "matches", label: "Matches" },
  { value: "efficacy", label: "Efficacy" },
];

type Props = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function SettingsSkillsPage({ searchParams }: Props) {
  // Gate the entire page on admin membership before any data fetching.
  // `requireAdminSession()` redirects non-admin actors to /not-authorized;
  // for admins it returns the session and execution proceeds.
  await requireAdminSession();

  const resolved = await (searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>));
  const tab = (Array.isArray(resolved.tab) ? resolved.tab[0] : resolved.tab) ?? "library";

  return (
    <Main className="min-h-screen">
      <PageHeader
        title="Skills"
        description="Configure local storage, GitHub sync, and autosave for skill execution."
        divider={false}
      />
      <PageContent className="flex flex-col gap-6 pb-8">
        <SettingsTabNav tabs={TABS} activeTab={tab} />

        {tab === "library" && <LibraryTabContent />}
        {tab === "autosave" && <AutosaveTabContent />}
        {tab === "matches" && <MatchesTabContent searchParams={resolved} />}
        {tab === "efficacy" && <EfficacyTabContent />}
      </PageContent>
    </Main>
  );
}

// ---------------------------------------------------------------------------
// S10 efficacy loop (cinatra#1368). Per-skill exposure/invocation from the run
// ledger + human-confirmed deprecation candidates. No dedicated skills-admin
// section exists in the design spec, so this follows the general
// component/status rules (soft-panel card, Table, StatusPill).
// ---------------------------------------------------------------------------

const LIFECYCLE_PILL: Record<string, StatusPillStatus> = {
  active: "approved",
  draft: "queued",
  deprecated: "hold",
  archived: "archived",
};

async function EfficacyTabContent() {
  const rows = readSkillEfficacy();
  const candidateCount = rows.filter((r) => r.isDeprecationCandidate).length;

  return (
    <section className="soft-panel rounded-card px-6 py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-foreground">Skill efficacy</h2>
          <p className="mt-2 max-w-[72ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
            Per-skill exposure and invocation counts from the run ledger.{" "}
            <strong>Exposure</strong> is how many runs delivered the skill to a model;{" "}
            <strong>invocation</strong> counts only attributable skill use (an OpenAI
            shell read of the skill file). Inline and container delivery cannot
            attribute invocation, so those exposures never produce a candidate.
          </p>
          <p className="mt-2 max-w-[72ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
            A <strong>deprecation candidate</strong> is an active skill exposed via an
            attributable mode in at least{" "}
            {SKILL_DEPRECATION_MIN_EXPOSURE_SAMPLE} runs yet never invoked. Candidates
            are flagged for human review only — deprecation and dismissal are manual.
          </p>
        </div>
        {candidateCount > 0 && (
          <StatusPill status="needs-review">
            {candidateCount} deprecation candidate{candidateCount === 1 ? "" : "s"}
          </StatusPill>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="mt-6 text-sm text-muted-foreground">
          No skill exposure has been recorded yet. Exposure and invocation counts
          appear here once agent runs deliver skills to a model.
        </p>
      ) : (
        <div className="mt-5 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Skill</TableHead>
                <TableHead>Lifecycle</TableHead>
                <TableHead className="text-right">Exposures</TableHead>
                <TableHead className="text-right">Attributable</TableHead>
                <TableHead className="text-right">Invocations</TableHead>
                <TableHead>Delivery modes</TableHead>
                <TableHead>Status / actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <EfficacyRow key={row.skillId} row={row} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

function EfficacyRow({ row }: { row: SkillEfficacyRow }) {
  const lifecyclePill: StatusPillStatus = row.lifecycleState
    ? (LIFECYCLE_PILL[row.lifecycleState] ?? "idle")
    : "idle";
  return (
    <TableRow>
      <TableCell className="align-top">
        <div className="font-medium text-foreground">{row.name ?? row.skillId}</div>
        {row.name && (
          <div className="font-mono text-xs text-muted-foreground">{row.skillId}</div>
        )}
      </TableCell>
      <TableCell className="align-top">
        {row.lifecycleState ? (
          <StatusPill status={lifecyclePill}>{row.lifecycleState}</StatusPill>
        ) : (
          <span className="text-xs text-muted-foreground">derived</span>
        )}
      </TableCell>
      <TableCell className="align-top text-right tabular-nums">{row.exposureRunCount}</TableCell>
      <TableCell className="align-top text-right tabular-nums">{row.attributableExposureRunCount}</TableCell>
      <TableCell className="align-top text-right tabular-nums">{row.invocationCount}</TableCell>
      <TableCell className="align-top">
        {row.deliveryModes.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {row.deliveryModes.map((mode) => (
              <Badge key={mode} variant="outline" className="font-mono text-badge-2xs">
                {mode}
              </Badge>
            ))}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        )}
      </TableCell>
      <TableCell className="align-top">
        {row.isDeprecationCandidate ? (
          <div className="flex flex-col gap-2">
            <StatusPill status="needs-review">Deprecation candidate</StatusPill>
            <div className="flex flex-wrap gap-2">
              <form action={deprecateSkillFromEfficacyAction}>
                <Input type="hidden" name="skillId" value={row.skillId} readOnly />
                <Input type="hidden" name="from" value={row.lifecycleState ?? ""} readOnly />
                <Button type="submit" variant="outline" size="sm">
                  Deprecate
                </Button>
              </form>
              <form action={dismissDeprecationCandidateAction}>
                <Input type="hidden" name="skillId" value={row.skillId} readOnly />
                <Button type="submit" variant="ghost" size="sm">
                  Keep (dismiss)
                </Button>
              </form>
            </div>
          </div>
        ) : row.dismissedAt ? (
          <div className="flex flex-col items-start gap-2">
            <span className="text-xs text-muted-foreground">Dismissed as a candidate</span>
            <form action={reinstateDeprecationCandidateAction}>
              <Input type="hidden" name="skillId" value={row.skillId} readOnly />
              <Button type="submit" variant="ghost" size="sm">
                Reinstate
              </Button>
            </form>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        )}
      </TableCell>
    </TableRow>
  );
}

async function LibraryTabContent() {
  const githubClient = resolveGitHubConnectionClient();
  const [githubStatus, settings, storageConfig] = await Promise.all([
    githubClient?.getStatus() ??
      Promise.resolve({ status: "not_connected" as const, settingsConfigured: false }),
    githubClient?.getOAuthSettings() ??
      Promise.resolve({
        clientId: undefined,
        clientSecret: undefined,
        redirectUri: undefined,
        scopes: [] as string[],
        selectedRepositoryFullName: undefined,
        selectedRepositoryUrl: undefined,
      }),
    Promise.resolve(readSkillsStorageConfig()),
  ]);

  const nangoFrontendConfig = getNangoFrontendConfig();
  const connectionServiceReady = getNangoStatus().status === "connected";
  // The connected-branch render is gated on the CONNECTOR being present too
  // (codex Wave-3 eviction round-1 finding 2): a saved Nango connection with
  // the github connector absent must degrade to the not-connected state — the
  // connector-backed repo picker/status/writers cannot serve it.
  const connectionKey = "github";
  const savedConnection = githubClient ? getPrimarySavedNangoConnection(connectionKey) : null;
  const repositories =
    savedConnection && githubClient ? await githubClient.listRepositories().catch(() => []) : [];

  const isConnected = githubStatus.status === "connected";
  const isIncomplete = githubStatus.status === "incomplete";

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-2">

        <section className="soft-panel rounded-card px-6 py-6">
          <h2 className="text-lg font-semibold text-foreground">Local storage</h2>
          <p className="mt-2 max-w-[64ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
            The local directory where skill packages are stored. Relative paths are resolved from the project root. Default: <code className="font-mono text-xs">data/skills</code>.
          </p>
          <SaveSkillsDataPathForm className="mt-5 flex flex-wrap items-end gap-3">
            <Field className="flex-1" style={{ minWidth: "240px" }}>
              <FieldLabel>Data path</FieldLabel>
              <Input
                name="dataPath"
                defaultValue={storageConfig.dataPath}
                placeholder="data/skills"
              />
            </Field>
            <Button type="submit" variant="outline">
              Save
            </Button>
          </SaveSkillsDataPathForm>
        </section>

        <section className="soft-panel rounded-card px-6 py-6">
          <h2 className="text-lg font-semibold text-foreground">GitHub sync</h2>
          <p className="mt-2 max-w-[64ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
            Connect a GitHub account and select a repository. Cinatra will automatically clone skill packages from it on first access.
          </p>

          {!savedConnection ? (
            <div className="mt-5 flex flex-wrap items-center gap-4">
              <NangoUserConnectButton
                connectorKey="github"
                connected={false}
                connectLabel="Connect GitHub"
                nangoFrontendConfig={nangoFrontendConfig}
                className="inline-flex items-center justify-center rounded-control bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground transition hover:bg-primary/80 disabled:opacity-60"
              />
              {!connectionServiceReady && (
                <p className="text-sm text-muted-foreground">
                  Set up the connection service in{" "}
                  <Link href="/configuration/llm" className="underline underline-offset-4">
                    LLM
                  </Link>{" "}
                  first.
                </p>
              )}
              {!settings.clientId && connectionServiceReady && (
                <p className="text-sm text-muted-foreground">
                  Configure GitHub OAuth credentials in{" "}
                  <Link href={await setupHrefForConnection(connectionKey)} className="underline underline-offset-4">
                    LLM / GitHub
                  </Link>{" "}
                  first.
                </p>
              )}
            </div>
          ) : (
            <div className="mt-5">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2">
                  <StatusPill status="approved">
                    Connected
                    {savedConnection.displayName ? ` as ${savedConnection.displayName}` : ""}
                  </StatusPill>
                  {isConnected && settings.selectedRepositoryFullName ? (
                    <span className="rounded-full border border-line bg-surface-strong px-3 py-1 font-mono text-xs text-muted-foreground">
                      {settings.selectedRepositoryFullName}
                    </span>
                  ) : (
                    <StatusPill status="hold">No repository selected</StatusPill>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <ChangeRepoButton
                    repositories={repositories}
                    currentRepo={settings.selectedRepositoryFullName}
                  />
                  <NangoUserConnectButton
                    connectorKey="github"
                    reconnectConnectionId={savedConnection.connectionId}
                    connected={true}
                    reconnectLabel="Reconnect"
                    nangoFrontendConfig={nangoFrontendConfig}
                    className="inline-flex items-center justify-center rounded-control border border-line bg-surface-strong px-5 py-3 text-sm font-semibold text-foreground transition hover:border-primary disabled:opacity-60"
                  />
                </div>
              </div>
              {(isIncomplete || !settings.selectedRepositoryFullName) && (
                <p className="mt-3 text-sm text-muted-foreground">
                  Click <strong>Change repo</strong> to select a repository.
                </p>
              )}
            </div>
          )}
          <div className="mt-5 border-t border-line pt-5">
            <p className="text-sm font-medium text-foreground">Personal Access Token <span className="font-normal text-muted-foreground">(fallback when OAuth is unavailable)</span></p>
            <p className="mt-1 text-xs text-muted-foreground">
              If GitHub OAuth via Nango is not working, enter a PAT with <code className="font-mono">repo</code> scope. Cinatra will use it to push skill changes to the connected repo.
            </p>
            <SaveSkillsGitHubPatForm className="mt-3 flex flex-wrap items-end gap-3">
              <Input
                name="personalAccessToken"
                type="password"
                placeholder="ghp_…"
                className="flex-1 font-mono"
                style={{ minWidth: "240px" }}
              />
              <Button type="submit" variant="outline">
                Save
              </Button>
            </SaveSkillsGitHubPatForm>
          </div>
        </section>

        {/* Recreate Library danger zone. Type-to-confirm + optional GitHub force-push. */}
        <RecreateLibrarySection />

      </div>
    </>
  );
}

async function MatchesTabContent({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const [agents, matchState, skills, latestBatch, schedule, matchedRows] = await Promise.all([
    // The matches tab shows installed runnable agents.
    readAgentsForSkillMatching(),
    readAgentSkillMatches(),
    listInstalledSkills(),
    readLatestBatchRun().catch(() => null),
    readSchedule().catch(() => ({
      enabled: false,
      cronExpression: null,
      timezone: "UTC",
    })),
    skillMatchesStore.readAllMatched().catch(() => []),
  ]);
  const skillsById = new Map(skills.map((skill) => [skill.id, skill] as const));
  // Per-row metadata is sourced directly from the skill_matches table.
  // Keyed by `${agentPackageId}:${skillId}` because AgentSkillMatch.agentId
  // is a slug, not a packageId.
  const agentPackageIdById = new Map(agents.map((a) => [a.id, a.packageId] as const));
  const matchedRowsByPair = new Map(
    matchedRows.map((row) => [`${row.agentId}:${row.skillId}`, row] as const),
  );
  const refreshed = searchParams.refreshed === "1";
  const matched = searchParams.matched === "1";

  const initialLatest = latestBatch
    ? {
        batchId: latestBatch.batchId,
        status: latestBatch.status,
        pairCount: latestBatch.pairCount,
        submittedAt: latestBatch.submittedAt.toISOString(),
        completedAt: latestBatch.completedAt ? latestBatch.completedAt.toISOString() : null,
        lastPolledAt: latestBatch.lastPolledAt ? latestBatch.lastPolledAt.toISOString() : null,
        errorMessage: latestBatch.errorMessage,
        evaluatorVersion: latestBatch.evaluatorVersion,
        provider: latestBatch.provider,
        model: latestBatch.model,
        processedPairCount: latestBatch.processedPairCount,
      }
    : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="max-w-[64ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
            These assignments are used as the default checked skills on agent-specific review pages.
          </p>
          {matchState.matchedAt ? (
            <p className="mt-2 text-xs uppercase tracking-kicker text-muted-foreground">
              Last matched {new Date(matchState.matchedAt).toLocaleString()}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <MatchesBatchModal />
          <form action={refreshAgentsAndMatchAction}>
            <Button type="submit" variant="outline">
              Refresh &amp; rematch
            </Button>
          </form>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <MatchesStatusPanel initialLatest={initialLatest} />
        <MatchesCronPicker
          initial={{
            enabled: schedule.enabled,
            cronExpression: schedule.cronExpression,
            timezone: schedule.timezone,
          }}
        />
      </div>

      {refreshed || matched ? (
        <StatusAlert tone="success" className="rounded-control">
          <AlertDescription>Agent package skill files were re-read and matches were updated.</AlertDescription>
        </StatusAlert>
      ) : null}

      <div className="grid gap-4">
        {agents.map((agent, index) => {
          const assignments = matchState.matches.filter((match) => match.agentId === agent.id);
          // Exclude skills bundled with or authored for a specific agent
          // (level=agent OR agentId set), then dedup by display name.
          // Filter must precede dedup so an agent-linked row cannot win
          // dedup with strong provenance and then get filtered out, leaving
          // a legitimate cross-agent skill that shared its name absent from
          // the dropdown.
          const availableSkills = dedupSkillsByName(
            skills
              .filter((skill) => skill.level !== "agent" && !skill.agentId)
              .filter((skill) => {
                const assigned = matchState.matches.find((match) => match.skillId === skill.id);
                return !assigned || assigned.agentId === agent.id;
              }),
          ).sort((left, right) => left.name.localeCompare(right.name));
          return (
            <section
              key={agent.id}
              aria-labelledby={`matches-agent-${index}-name`}
              className="soft-panel rounded-panel px-5 py-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <p id={`matches-agent-${index}-name`} className="text-lg font-semibold text-foreground">
                    {agent.humanReadableName}
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">{agent.identifier}</p>
                </div>
                <AddMatchSkillSelector
                  agentId={agent.id}
                  agentName={agent.humanReadableName}
                  skills={availableSkills.map((skill) => ({
                    id: skill.id,
                    name: skill.name,
                    packageName: skill.packageName,
                  }))}
                />
              </div>
              {assignments.length === 0 ? (
                <p className="mt-4 text-sm leading-6 text-muted-foreground">No skills have been assigned to this agent yet.</p>
              ) : (
                <div className="mt-4 grid gap-3">
                  {assignments.map((assignment) => {
                    const skill = skillsById.get(assignment.skillId);
                    const packageId = agentPackageIdById.get(agent.id) ?? agent.id;
                    const row = matchedRowsByPair.get(`${packageId}:${assignment.skillId}`);
                    const source = row?.source ?? "rule";
                    const evaluatorVersion = row?.evaluatorVersion ?? "—";
                    const evaluatedAt = row?.evaluatedAt ?? null;
                    return (
                      <div key={assignment.id} className="rounded-control border border-line bg-surface-strong px-4 py-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="flex-1">
                            <p className="text-sm font-semibold text-foreground">{skill?.name ?? assignment.skillId}</p>
                            <p className="mt-1 text-sm text-muted-foreground">{skill?.packageName ?? "Unknown package"}</p>
                            <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <span>Source:</span>
                              <Badge variant="secondary">{source}</Badge>
                              <span>· Score: {assignment.score ?? "—"}</span>
                              <span>· Evaluator: {evaluatorVersion}</span>
                            </p>
                            <p className="mt-1 text-xs text-muted-foreground">
                              Evaluated {evaluatedAt ? new Date(evaluatedAt).toLocaleString() : "—"}
                            </p>
                            <p className="mt-2 text-sm leading-6 text-muted-foreground">{assignment.rationale}</p>
                          </div>
                          <div className="flex flex-shrink-0 items-center gap-2">
                            <MatchesRowAction agentId={packageId} skillId={assignment.skillId} />
                            <RemoveMatchForm>
                              <Input type="hidden" name="agentId" value={agent.id} />
                              <Input type="hidden" name="skillId" value={assignment.skillId} />
                              <Button type="submit" variant="outline" size="sm">
                                Remove
                              </Button>
                            </RemoveMatchForm>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

async function AutosaveTabContent() {
  const { readSkillAutosaveConfig } = await import("@/lib/skill-autosave");
  const autosaveConfig = readSkillAutosaveConfig();

  return (
    <div className="flex flex-col gap-4">
      <p className="max-w-[64ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
        When enabled, submitted prompts in draft update fields are automatically distilled into personal skills after each rewrite completes.
      </p>
      <SkillAutosaveForm initialConfig={autosaveConfig} />
    </div>
  );
}
