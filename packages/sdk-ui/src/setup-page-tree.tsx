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
import { toast } from "./toast";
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
   * outcome and gives a new page when the state changed; a promise that rejects
   * shows the toast "Action failed.".
   */
  onAction: (actionId: string, values: Record<string, string>) => void | Promise<void>;
};

/** A button that can run an action, as the current page has it. */
type Control = {
  actionId: string;
  /** The Check button sends no fields. */
  withFields: boolean;
  /** It runs only from its open confirmation. */
  asks: boolean;
  enabled: boolean;
};

/** What the current page offers. Every stored choice is held against it. */
type PageView = {
  keys: ReadonlyMap<SetupPageAnyNode, string>;
  controls: ReadonlyMap<string, Control>;
  options: ReadonlyMap<string, ReadonlySet<string>>;
  tabIds: ReadonlySet<string>;
};

/** What a person opened or chose. */
type Choices = {
  /** The key of the control whose confirmation is open. */
  asking: string | null;
  /** The chosen option by the name of the select field. */
  options: ReadonlyMap<string, string>;
  /** The chosen tab of each tab row. */
  tabs: ReadonlySet<string>;
};
const NO_CHOICES: Choices = { asking: null, options: new Map(), tabs: new Set() };

type Tools = {
  /** Prefix of the element ids, so that two pages in one document do not clash. */
  idPrefix: string;
  /** What a node is, unique on the page: its React key and the key of its state. */
  keyOf: (node: SetupPageAnyNode) => string;
  isEnabled: (key: string) => boolean;
  isRunning: (key: string) => boolean;
  isAsking: (key: string) => boolean;
  ask: (key: string, open: boolean) => void;
  run: (key: string) => void;
  chosenOption: (name: string) => string | undefined;
  chooseOption: (name: string, value: string) => void;
  isChosenTab: (id: string) => boolean;
  chooseTab: (id: string, row: readonly string[]) => void;
};

export function SetupPageTree({ connectorId, ...props }: SetupPageTreeProps) {
  // What a person typed for one connector never reaches the action of another.
  return <PageTree key={connectorId} {...props} />;
}

function PageTree({ page, onAction }: Omit<SetupPageTreeProps, "connectorId">) {
  const fieldsRef = useRef<HTMLFieldSetElement>(null);
  const tools = usePageTools(page, onAction, () => readFields(fieldsRef.current));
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

/**
 * The state of the page, all of it. The components below draw it and have none
 * of their own; a typed text or secret stands in its input, which React drops
 * with the field. A choice that the current page no longer offers is dropped
 * before it is drawn, so it does not come back with a later page.
 */
function usePageTools(
  page: CheckedSetupPage,
  onAction: SetupPageTreeProps["onAction"],
  fieldValues: () => Record<string, string>,
): Tools {
  const idPrefix = useId();
  const view = viewOf(page);
  const [stored, setStored] = useState(NO_CHOICES);
  const choices = keepOffered(stored, view);
  if (choices !== stored) setStored(choices);
  // The ids of the actions that run now. The ref also stops a second press
  // before the next render. An action that runs stays here when its button goes
  // away or gets another text, so that no page can start it twice.
  const inFlight = useRef(new Set<string>());
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());

  const close = (key: string) => setStored((now) => (now.asking === key ? { ...now, asking: null } : now));
  const isRunning = (key: string) => running.has(view.controls.get(key)?.actionId ?? "");

  /** The one place that calls `onAction`. It never throws, and nothing it starts rejects. */
  const run = (key: string) => {
    const control = view.controls.get(key);
    if (!control?.enabled || inFlight.current.has(control.actionId)) return;
    if (control.asks && choices.asking !== key) return;
    const { actionId, withFields } = control;
    const settle = () => {
      inFlight.current.delete(actionId);
      setRunning(new Set(inFlight.current));
      close(key);
    };
    inFlight.current.add(actionId);
    setRunning(new Set(inFlight.current));
    new Promise<void>((resolve) => resolve(onAction(actionId, withFields ? fieldValues() : {}))).then(settle, () => {
      settle();
      // The reason can carry anything, so it is not shown.
      toast.error("Action failed.");
    });
  };

  return {
    idPrefix,
    keyOf: (node) => view.keys.get(node) as string,
    isEnabled: (key) => Boolean(view.controls.get(key)?.enabled) && !isRunning(key),
    isRunning,
    isAsking: (key) => choices.asking === key,
    ask: (key, open) => {
      // A confirmation stays open while its action runs.
      if (isRunning(key)) return;
      if (open) setStored((now) => ({ ...now, asking: key }));
      else close(key);
    },
    run,
    chosenOption: (name) => choices.options.get(name),
    chooseOption: (name, value) => {
      if (!view.options.get(name)?.has(value)) return;
      setStored((now) => ({ ...now, options: new Map(now.options).set(name, value) }));
    },
    isChosenTab: (id) => choices.tabs.has(id),
    chooseTab: (id, row) =>
      setStored((now) => ({ ...now, tabs: new Set([...now.tabs].filter((tab) => !row.includes(tab)).concat(id)) })),
  };
}

/** The choices that the page still offers; the same object when it offers all of them. */
function keepOffered(choices: Choices, view: PageView): Choices {
  const control = choices.asking === null ? undefined : view.controls.get(choices.asking);
  const asking = control?.asks && control.enabled ? choices.asking : null;
  const options = new Map([...choices.options].filter(([name, value]) => view.options.get(name)?.has(value)));
  const tabs = new Set([...choices.tabs].filter((id) => view.tabIds.has(id)));
  const isSame =
    asking === choices.asking && options.size === choices.options.size && tabs.size === choices.tabs.size;
  return isSame ? choices : { asking, options, tabs };
}

function nodesOf(node: SetupPageAnyNode): SetupPageAnyNode[] {
  const children: readonly SetupPageAnyNode[] = "children" in node ? node.children : [];
  return [node, ...children.flatMap(nodesOf)];
}

/** What makes a node the same one on a later page. A button with another text is another button. */
function identityOf(node: SetupPageAnyNode): unknown[] {
  switch (node.component) {
    case "field":
      return [node.component, node.props.kind, node.props.name];
    case "secret-field":
      return [node.component, node.props.name];
    case "action-button": {
      const { role, actionId, label, confirm } = node.props;
      return [node.component, role, actionId, label, confirm];
    }
    case "status-card":
      return [node.component, node.props.checkActionId];
    case "tab":
      return [node.component, node.props.id];
    default:
      return [node.component];
  }
}

function viewOf(page: CheckedSetupPage): PageView {
  const nodes = nodesOf(page);
  const statuses = nodes.flatMap((node) => (node.component === "status-card" ? [node.props.status] : []));
  // A page without a status card does not know, so it offers Disconnect.
  const canDisconnect = statuses.length === 0 || statuses.includes("connected");
  const keys = new Map<SetupPageAnyNode, string>();
  const controls = new Map<string, Control>();
  const options = new Map<string, ReadonlySet<string>>();
  const tabIds = new Set<string>();
  const counts = new Map<string, number>();
  for (const node of nodes) {
    // Nodes that are the same in all that counts are told apart by their order.
    const identity = JSON.stringify(identityOf(node));
    const count = counts.get(identity) ?? 0;
    counts.set(identity, count + 1);
    const key = `${identity} ${count}`;
    keys.set(node, key);
    if (node.component === "action-button") {
      const { actionId, role, confirm } = node.props;
      const isDisconnect = role === "disconnect";
      controls.set(key, {
        actionId,
        withFields: true,
        asks: isDisconnect || confirm !== undefined,
        enabled: !isDisconnect || canDisconnect,
      });
    } else if (node.component === "status-card" && node.props.checkActionId) {
      controls.set(key, { actionId: node.props.checkActionId, withFields: false, asks: false, enabled: true });
    } else if (node.component === "field" && node.props.kind === "select") {
      options.set(node.props.name, new Set(node.props.options.map((option) => option.value)));
    } else if (node.component === "tab") {
      tabIds.add(node.props.id);
    }
  }
  return { keys, controls, options, tabIds };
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
  let groups = 0;
  const closeGroup = () => {
    if (leaves.length > 0) {
      parts.push(<LeafGroup key={`group ${groups}`} nodes={leaves} tools={tools} />);
      groups += 1;
    }
    leaves = [];
  };
  for (const node of nodes) {
    if (node.component === "columns") {
      closeGroup();
      parts.push(<Columns key={tools.keyOf(node)} node={node} tools={tools} />);
    } else if (node.component === "tabs") {
      closeGroup();
      parts.push(<TabStrip key={tools.keyOf(node)} node={node} tools={tools} />);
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
      aside={card ? <StatusCard key={tools.keyOf(card)} node={card} tools={tools} /> : null}
    />
  );
}

function TabStrip({ node, tools }: { node: SetupPageTabsNode; tools: Tools }) {
  const isHelp = (id: string) => id === SETUP_PAGE_HELP_TAB_ID;
  const tabs = [
    ...node.children.filter((tab) => !isHelp(tab.props.id)),
    ...node.children.filter((tab) => isHelp(tab.props.id)),
  ];
  const ids = tabs.map((tab) => tab.props.id);
  const open = ids.find(tools.isChosenTab) ?? ids[0];
  return (
    <Tabs value={open} onValueChange={(id) => tools.chooseTab(id, ids)} className="gap-6">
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
        const key = tools.keyOf(node);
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
                  <ConnectButton key={tools.keyOf(button)} node={button} tools={tools} />
                ))}
                {disconnect.map((button) => (
                  <DisconnectButton key={tools.keyOf(button)} node={button} tools={tools} />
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
        <SelectControl id={id} props={props} tools={tools} />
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
  tools,
}: {
  id: string;
  tools: Tools;
  props: Extract<SetupPageFieldNode["props"], { kind: "select" }>;
}) {
  const value = tools.chosenOption(props.name) ?? props.defaultValue ?? props.options[0]?.value ?? "";
  return (
    <>
      {/* The hidden input carries the chosen value to the action. */}
      <Input type="hidden" name={props.name} value={value} readOnly />
      <Select value={value} onValueChange={(next) => tools.chooseOption(props.name, next)}>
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

function StatusCard({ node, tools }: { node: SetupPageStatusCardNode; tools: Tools }) {
  const { status, label, checkActionId } = node.props;
  const key = tools.keyOf(node);
  const pending = tools.isRunning(key);
  return (
    <ConnectionStatusCard
      status={pending ? "checking" : status}
      label={pending ? undefined : label}
      action={
        checkActionId ? (
          <Button type="button" variant="outline" onClick={() => tools.run(key)} disabled={!tools.isEnabled(key)}>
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
  const { label, confirm, description } = node.props;
  const key = tools.keyOf(node);
  const pending = tools.isRunning(key);
  // The spinner takes the colour of the button's text; its own is the ground.
  const spinner = pending ? <Spinner className="text-primary-foreground" /> : null;
  return (
    <Field>
      <FieldContent>
        {confirm ? (
          <AlertDialog open={tools.isAsking(key)} onOpenChange={(open) => tools.ask(key, open)}>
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
                    tools.run(key);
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
            onClick={() => tools.run(key)}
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
  const key = tools.keyOf(node);
  return (
    <Button type="button" onClick={() => tools.run(key)} disabled={!tools.isEnabled(key)}>
      <PlugConnected />
      {node.props.label}
    </Button>
  );
}

/** Disconnect and its confirmation, as the design draws them (§II, "disconnect · confirmation"). */
function DisconnectButton({ node, tools }: ButtonProps) {
  const key = tools.keyOf(node);
  const pending = tools.isRunning(key);
  return (
    <AlertDialog open={tools.isAsking(key)} onOpenChange={(open) => tools.ask(key, open)}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="destructive" disabled={!tools.isEnabled(key)}>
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
              tools.run(key);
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
