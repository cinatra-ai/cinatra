"use client";

// Draws a checked setup page (cinatra#6005) with the SDK's existing setup page
// components, as the declared form of the application draws the same fields and
// buttons (design/specs/app-connectors.html §II). It adds no look of its own.
//
// Ships only from its own subpath, like the other setup page components:
//   import { SetupPageTree } from "@cinatra-ai/sdk-ui/setup-page-tree";
// The caller checks the page first (`checkSetupPage` of `./setup-page-nodes`).

import { useId, useRef, useState, type ReactNode } from "react";
import { RefreshCwIcon, Unplug } from "lucide-react";

import { ConnectionStatusCard } from "./connection-status-card";
import { ConnectorSetupColumns } from "./connector-setup-columns";
import { ConnectorSetupPage } from "./connector-setup-page";
import { PlugConnected } from "./icons";
import { overlayCollisionPadding } from "./lib/overlay-collision";
import {
  SETUP_PAGE_HELP_TAB_ID,
  type CheckedSetupPage,
  type SetupPageActionButtonNode,
  type SetupPageAnyNode,
  type SetupPageColumnsNode,
  type SetupPageFieldNode,
  type SetupPageLeafNode,
  type SetupPageSecretFieldNode,
  type SetupPageStatusCardNode,
  type SetupPageTabsNode,
  type SetupPageTextNode,
} from "./setup-page-nodes";
import { Tabs, TabsContent, TabsListRow, TabsTrigger } from "./tabs";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldSet } from "./ui/field";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Spinner } from "./ui/spinner";

export type SetupPageTreeProps = {
  /** The connector that the page belongs to. Another id starts with empty fields. */
  connectorId: string;
  page: CheckedSetupPage;
  /**
   * Runs a registered action of the connector. `values` holds the fields of the
   * page by name, secrets included; it is empty for the Check button. The
   * button stays disabled until the promise settles. The caller reports the
   * outcome and gives a new page when the state changed.
   */
  onAction: (actionId: string, values: Record<string, string>) => void | Promise<void>;
};

type RunAction = (actionId: string) => Promise<void>;
type Tools = {
  /** Prefix of the element ids, so that two pages in one document do not clash. */
  idPrefix: string;
  /** False when the page draws a status card and no card says connected. */
  canDisconnect: boolean;
  runWithFields: RunAction;
  runCheck: RunAction;
};

export function SetupPageTree({ connectorId, ...props }: SetupPageTreeProps) {
  // What a person typed for one connector never reaches the action of another.
  return <PageTree key={connectorId} {...props} />;
}

function PageTree({ page, onAction }: Omit<SetupPageTreeProps, "connectorId">) {
  const fieldsRef = useRef<HTMLFieldSetElement>(null);
  const idPrefix = useId();
  const statuses = statusesOf(page);
  const tools: Tools = {
    idPrefix,
    canDisconnect: statuses.length === 0 || statuses.includes("connected"),
    runWithFields: async (actionId) => onAction(actionId, readFields(fieldsRef.current)),
    runCheck: async (actionId) => onAction(actionId, {}),
  };
  return (
    <ConnectorSetupPage
      title={page.props.title}
      label={page.props.label}
      description={page.props.description}
      // A tab row carries the section rule itself.
      divider={!page.children.some((child) => child.component === "tabs")}
      className="flex flex-col gap-6 pb-8"
    >
      <FieldSet ref={fieldsRef}>
        <Body nodes={page.children} tools={tools} />
      </FieldSet>
    </ConnectorSetupPage>
  );
}

function statusesOf(node: SetupPageAnyNode): string[] {
  if (node.component === "status-card") return [node.props.status];
  if (!("children" in node)) return [];
  return (node.children as readonly SetupPageAnyNode[]).flatMap(statusesOf);
}

/**
 * What a node is, as its React key. A new page can have another node at the
 * same place, and that one must not take over a typed secret, a chosen option
 * or an open confirmation.
 */
function keyOf(node: SetupPageLeafNode, nodes: readonly SetupPageLeafNode[]): string {
  const identity = (other: SetupPageLeafNode) => {
    switch (other.component) {
      case "text":
        return "text";
      case "field":
        return `field ${other.props.kind} ${other.props.name}`;
      case "secret-field":
        return `secret-field ${other.props.name}`;
      case "action-button":
        return `action-button ${other.props.role ?? ""} ${other.props.actionId}`;
    }
  };
  const own = identity(node);
  // Texts, and buttons of one action, are counted.
  const earlier = nodes.slice(0, nodes.indexOf(node)).filter((other) => identity(other) === own);
  return `${own} ${earlier.length}`;
}

function readFields(root: HTMLElement | null): Record<string, string> {
  const values: Record<string, string> = {};
  root?.querySelectorAll<HTMLInputElement>("input[name]").forEach((input) => {
    values[input.name] = input.value;
  });
  return values;
}

/** The nodes in order; fields, texts and buttons that follow each other form one field group. */
function Body({
  nodes,
  tools,
}: {
  nodes: readonly (SetupPageLeafNode | SetupPageColumnsNode | SetupPageTabsNode)[];
  tools: Tools;
}) {
  const parts: ReactNode[] = [];
  let leaves: SetupPageLeafNode[] = [];
  const closeGroup = () => {
    if (leaves.length > 0) parts.push(<LeafGroup key={parts.length} nodes={leaves} tools={tools} />);
    leaves = [];
  };
  for (const node of nodes) {
    if (node.component === "columns") {
      closeGroup();
      parts.push(<Columns key={parts.length} node={node} tools={tools} />);
    } else if (node.component === "tabs") {
      closeGroup();
      parts.push(<TabStrip key={parts.length} node={node} tools={tools} />);
    } else {
      leaves.push(node);
    }
  }
  closeGroup();
  return <>{parts}</>;
}

function Columns({ node, tools }: { node: SetupPageColumnsNode; tools: Tools }) {
  const leaves: SetupPageLeafNode[] = [];
  let card: SetupPageStatusCardNode | undefined;
  for (const child of node.children) {
    if (child.component === "status-card") card = child;
    else leaves.push(child);
  }
  return (
    <ConnectorSetupColumns
      fields={<LeafGroup nodes={leaves} tools={tools} />}
      aside={card ? <StatusCard key={card.props.checkActionId} node={card} tools={tools} /> : null}
    />
  );
}

function TabStrip({ node, tools }: { node: SetupPageTabsNode; tools: Tools }) {
  const isHelp = (id: string) => id === SETUP_PAGE_HELP_TAB_ID;
  const tabs = [
    ...node.children.filter((tab) => !isHelp(tab.props.id)),
    ...node.children.filter((tab) => isHelp(tab.props.id)),
  ];
  const [chosen, setChosen] = useState<string>();
  // A new page can lack the chosen tab.
  const open = tabs.find((tab) => tab.props.id === chosen) ?? tabs[0];
  return (
    <Tabs value={open?.props.id} onValueChange={setChosen} className="gap-6">
      <TabsListRow>
        {tabs.map(({ props }) => (
          <TabsTrigger key={props.id} value={props.id}>
            {props.label}
          </TabsTrigger>
        ))}
      </TabsListRow>
      {tabs.map(({ props, children }, i) => (
        // Every panel stays mounted, so that an action also reads the fields of
        // the tabs that are not open.
        <TabsContent key={props.id} value={props.id} forceMount className="data-[state=inactive]:hidden">
          {i === 0 ? (
            <Body nodes={children} tools={tools} />
          ) : (
            // The first tab has the Wide width, the others the Narrow one.
            <div
              data-conformance-id={isHelp(props.id) ? undefined : "connector-config-tab"}
              data-state={isHelp(props.id) ? undefined : "ready"}
              className="max-w-xl"
            >
              <Body nodes={children} tools={tools} />
            </div>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** Buttons with a role stand side by side at the place of the first one, Connect before Disconnect. */
function LeafGroup({ nodes, tools }: { nodes: readonly SetupPageLeafNode[]; tools: Tools }) {
  const withRole = nodes.filter(
    (node): node is SetupPageActionButtonNode => node.component === "action-button" && Boolean(node.props.role),
  );
  const connect = withRole.filter((node) => node.props.role === "connect");
  const disconnect = withRole.filter((node) => node.props.role === "disconnect");
  return (
    <FieldGroup>
      {nodes.map((node) => {
        const key = keyOf(node, nodes);
        switch (node.component) {
          case "text":
            return <TextBlock key={key} node={node} />;
          case "field":
            return <FieldRow key={key} node={node} tools={tools} />;
          case "secret-field":
            return <SecretRow key={key} node={node} tools={tools} />;
          case "action-button":
            if (!node.props.role) return <ActionRow key={key} node={node} tools={tools} />;
            if (node !== withRole[0]) return null;
            return (
              <div key="connection-actions" data-slot="setup-page-connection-actions" className="flex flex-wrap gap-2.5 pt-2">
                {connect.map((button) => (
                  <ConnectButton key={keyOf(button, nodes)} node={button} tools={tools} />
                ))}
                {disconnect.map((button) => (
                  <DisconnectButton key={keyOf(button, nodes)} node={button} tools={tools} />
                ))}
              </div>
            );
        }
      })}
    </FieldGroup>
  );
}

/** The bare prose of the design's Help tab: a heading and a paragraph. */
function TextBlock({ node }: { node: SetupPageTextNode }) {
  return (
    <section data-slot="setup-page-text" className="flex flex-col gap-1">
      {node.props.title ? (
        <h3 className="m-0 font-display text-sm font-semibold leading-5 text-foreground">{node.props.title}</h3>
      ) : null}
      <p className="m-0 font-sans text-sm leading-6 text-muted-foreground">{node.props.text}</p>
    </section>
  );
}

function FieldRow({ node, tools }: { node: SetupPageFieldNode; tools: Tools }) {
  const { props } = node;
  const id = `${tools.idPrefix}-${props.name}`;
  return (
    <Field>
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      {props.kind === "select" ? (
        <SelectControl id={id} props={props} />
      ) : (
        <Input
          id={id}
          name={props.name}
          type={props.kind}
          placeholder={props.placeholder}
          defaultValue={props.defaultValue}
          required={props.required}
        />
      )}
      {props.description ? <FieldDescription>{props.description}</FieldDescription> : null}
    </Field>
  );
}

function SelectControl({
  id,
  props,
}: {
  id: string;
  props: Extract<SetupPageFieldNode["props"], { kind: "select" }>;
}) {
  const [chosen, setChosen] = useState<string>();
  // A new page can lack the chosen option.
  const isOffered = props.options.some((option) => option.value === chosen);
  const value = (isOffered ? chosen : undefined) ?? props.defaultValue ?? props.options[0]?.value ?? "";
  return (
    <>
      {/* The hidden input carries the chosen value to the action. */}
      <Input type="hidden" name={props.name} value={value} readOnly />
      <Select value={value} onValueChange={setChosen}>
        <SelectTrigger id={id} aria-label={props.label}>
          <SelectValue placeholder={props.label} />
        </SelectTrigger>
        <SelectContent position="popper" collisionPadding={overlayCollisionPadding()}>
          {props.options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  );
}

function SecretRow({ node, tools }: { node: SetupPageSecretFieldNode; tools: Tools }) {
  const { name, label, description, required } = node.props;
  const id = `${tools.idPrefix}-${name}`;
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input id={id} name={name} type="password" autoComplete="off" placeholder="••••••••" required={required} />
      <FieldDescription>{description ?? "Write-only — the stored value is never shown again."}</FieldDescription>
    </Field>
  );
}

function usePending(action: RunAction) {
  const [pending, setPending] = useState(false);
  const run: RunAction = async (actionId) => {
    setPending(true);
    try {
      await action(actionId);
    } finally {
      setPending(false);
    }
  };
  return [pending, run] as const;
}

function StatusCard({ node, tools }: { node: SetupPageStatusCardNode; tools: Tools }) {
  const { status, label, checkActionId } = node.props;
  const [pending, run] = usePending(tools.runCheck);
  return (
    <ConnectionStatusCard
      status={pending ? "checking" : status}
      label={pending ? undefined : label}
      action={
        checkActionId ? (
          <Button type="button" variant="outline" onClick={() => void run(checkActionId)} disabled={pending}>
            <RefreshCwIcon />
            Check
          </Button>
        ) : undefined
      }
    />
  );
}

type ButtonProps = { node: SetupPageActionButtonNode; tools: Tools };

function ActionRow({ node, tools }: ButtonProps) {
  const { actionId, label, confirm, description } = node.props;
  const [pending, run] = usePending(tools.runWithFields);
  const [open, setOpen] = useState(false);
  // The spinner takes the colour of the button's text; its own is the ground.
  const spinner = pending ? <Spinner className="text-primary-foreground" /> : null;
  return (
    <Field>
      <FieldContent>
        {confirm ? (
          <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
            <AlertDialogTrigger asChild>
              <Button type="button" className="self-start" disabled={pending} aria-busy={pending}>
                {label}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{label}?</AlertDialogTitle>
                <AlertDialogDescription>{confirm}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="default"
                  disabled={pending}
                  aria-busy={pending}
                  onClick={(event) => {
                    // The dialog stays open until the action settled.
                    event.preventDefault();
                    void run(actionId).finally(() => setOpen(false));
                  }}
                >
                  {label}
                  {spinner}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : (
          <Button
            type="button"
            className="self-start"
            onClick={() => void run(actionId)}
            disabled={pending}
            aria-busy={pending}
          >
            {label}
            {spinner}
          </Button>
        )}
        {description ? <FieldDescription>{description}</FieldDescription> : null}
      </FieldContent>
    </Field>
  );
}

function ConnectButton({ node, tools }: ButtonProps) {
  const [pending, run] = usePending(tools.runWithFields);
  return (
    <Button type="button" onClick={() => void run(node.props.actionId)} disabled={pending}>
      <PlugConnected />
      {node.props.label}
    </Button>
  );
}

/** Disconnect and its confirmation, as the design draws them (§II, "disconnect · confirmation"). */
function DisconnectButton({ node, tools }: ButtonProps) {
  const [open, setOpen] = useState(false);
  const [pending, run] = usePending(tools.runWithFields);
  return (
    <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="destructive" disabled={!tools.canDisconnect || pending}>
          <Unplug />
          {node.props.label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="data-[size=default]:max-w-[min(400px,calc(100%-2rem))] rounded-[10px] p-[16px_18px_15px] shadow-[0_24px_60px_rgba(21,33,58,0.34)] data-[size=default]:sm:max-w-[400px]">
        <div>
          <div className="text-confirm-title">
            <AlertDialogTitle className="text-[length:inherit] mb-[10px] border-b border-line-strong pb-[9px] font-display leading-normal font-extrabold text-foreground italic">
              Disconnect connector?
            </AlertDialogTitle>
          </div>
          <div className="text-confirm-body">
            <AlertDialogDescription className="text-[length:inherit] leading-[1.55]">
              Disconnect this connector and remove its saved configuration? It will stop working
              until you connect it again.
            </AlertDialogDescription>
          </div>
        </div>
        <AlertDialogFooter className="flex-row justify-end gap-2.5">
          {/* The drawing's outline: the surface ground under the strong hairline
              border, in both palettes. The ghost variant sets no ground of its
              own, so the surface holds in the dark palette too. */}
          <AlertDialogCancel asChild variant="ghost" disabled={pending}>
            <Button variant="ghost" className="border-line-strong bg-surface text-foreground">
              Cancel
            </Button>
          </AlertDialogCancel>
          <AlertDialogAction
            asChild
            variant="destructive"
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              void run(node.props.actionId).finally(() => setOpen(false));
            }}
          >
            <Button
              variant="destructive"
              className="border-destructive/24 [&_svg:not([class*='size-'])]:size-3.5"
            >
              <Unplug />
              {node.props.label}
            </Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
