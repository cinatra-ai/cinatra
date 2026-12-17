import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";
import { CrumbContributions } from "@/components/crumb-contributions";
import type { CrumbContribution } from "@/lib/breadcrumb-contributions";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { ConnectorConfigurationRefusal } from "./actionable-preflight-error";
import type { MissingAgentDependency } from "./runtime-install-gate";

/** Approved Extensions §IV.2: only the install gate's missing-dependency reading. */
export function RunStartRefusedPanel({ agentName, missing, requirementsHref, agentsHref, crumbEntries }: {
  agentName: string;
  missing: ReadonlyArray<MissingAgentDependency>;
  /** Already gated by the server's platform-administrator reading. */
  requirementsHref: string | null;
  agentsHref: string;
  crumbEntries: readonly CrumbContribution[];
}) {
  return (
    <Main className="min-h-screen">
      <CrumbContributions entries={crumbEntries} />
      <PageContent className="py-8">
        <Alert variant="destructive" className="max-w-[560px]"
          data-conformance-id="agent-start-refused" data-state="error kind:agent">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>{agentName} can&apos;t start</AlertTitle>
          <AlertDescription>
            <p>
              It requires {missing.map((dependency, index) => (
                <span key={dependency.packageName}>
                  {index > 0 ? ", " : ""}<b>{dependency.displayName?.trim() || dependency.packageName}</b>{" "}
                  <span className="font-mono">{dependency.packageName}</span>
                </span>
              ))}, which {missing.length === 1 ? "is" : "are"} not installed.{" "}
              {requirementsHref
                ? `Install ${missing.length === 1 ? "it" : "them"} from the marketplace, then start the agent again.`
                : `Ask a platform administrator to install ${missing.length === 1 ? "it" : "them"}, then start the agent again.`}
            </p>
          </AlertDescription>
          <div className="col-start-2 mt-2 flex items-center gap-2">
            {requirementsHref ? (
              <Button asChild size="sm">
                <Link href={requirementsHref} data-action="view-requirements -> agent-listing-open">View requirements</Link>
              </Button>
            ) : null}
            <Button asChild variant="outline" size="sm">
              <Link href={agentsHref} data-action="back-to-agents -> scope-agents-tab">Back to Agents</Link>
            </Button>
          </div>
        </Alert>
      </PageContent>
    </Main>
  );
}


/** Extensions §IV.4: a start a missing connection refuses (cinatra#4041). */
export function RunStartNeedsConnectionPanel({ agentName, connector, agentsHref, crumbEntries }: {
  agentName: string;
  connector: ConnectorConfigurationRefusal;
  agentsHref: string;
  crumbEntries: readonly CrumbContribution[];
}) {
  return (
    <Main className="min-h-screen">
      <CrumbContributions entries={crumbEntries} />
      <PageContent className="py-8">
        <Alert variant="destructive" className="max-w-[560px]"
          data-conformance-id="agent-start-needs-connection" data-state="error kind:agent">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle data-field="name=manifest.displayName">{agentName} can&apos;t start</AlertTitle>
          <AlertDescription>
            <p data-field="connector=connector.manifest.displayName">
              It needs <b>{connector.displayName}</b>{" "}
              <span className="font-mono">{connector.packageId}</span>, a connection that is not set up for you yet.{" "}
              {connector.settingsHref
                ? "Set it up, then start the agent again."
                : "Ask a platform administrator to set it up for you, then start the agent again."}
            </p>
            {connector.settingsHref ? (
              <p>
                <b>Set up connections first:</b>{" "}
                <Link href={connector.settingsHref} data-action="configure -> connector-setup">{connector.displayName}</Link>
              </p>
            ) : null}
          </AlertDescription>
          <div className="col-start-2 mt-2 flex items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href={agentsHref} data-action="back-to-agents -> scope-agents-tab">Back to Agents</Link>
            </Button>
          </div>
        </Alert>
      </PageContent>
    </Main>
  );
}
