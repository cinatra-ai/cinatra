import "server-only";
/**
 * Type definitions tab — the Artifacts console's global type registry
 * (cinatra#1786, spec design@923fa0d8 §IV). Every type every installed artifact
 * extension defines, alphabetical across all extensions. Columns: Type (display
 * name over the raw type id) · Defined by (the one defining extension) · Used by
 * (installed extensions that declared the definer as a dependency). Read-only
 * inventory — record inspection only, no actions.
 */
import { loadTypeDefinitionRows } from "@/lib/artifacts/type-definitions-inventory";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export async function TypeDefinitionsTab({ orgId }: { orgId: string | null }) {
  let rows: Awaited<ReturnType<typeof loadTypeDefinitionRows>>;
  try {
    rows = await loadTypeDefinitionRows(orgId);
  } catch {
    return <TypeDefinitionsErrorState />;
  }

  if (rows.length === 0) return <TypeDefinitionsEmptyState />;

  return (
    <div
      className="overflow-hidden rounded-lg border border-line bg-surface-strong"
      data-testid="artifacts-type-definitions"
      data-conformance-id="artifacts-type-definitions"
    >
      <Table>
        <TableHeader>
          <TableRow>
            {["Type", "Defined by", "Used by"].map((h) => (
              <TableHead key={h}>{h}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            return (
              <TableRow key={r.typeId} data-testid="artifacts-type-definition-row">
                <TableCell>
                  <div className="flex flex-col">
                    <span className="text-sm font-semibold text-foreground">
                      {r.displayName}
                    </span>
                    <span className="font-mono text-badge-xs text-muted-foreground">
                      {r.typeId}
                    </span>
                  </div>
                </TableCell>
                <TableCell className="text-foreground">
                  {r.definedByLabel}
                </TableCell>
                <TableCell className="whitespace-normal text-muted-foreground">
                  {r.usedByLabels.length > 0 ? r.usedByLabels.join(", ") : "—"}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}


function TypeDefinitionsEmptyState() {
  return (
    <Empty
      data-testid="artifacts-type-definitions"
      data-conformance-id="artifacts-type-definitions"
      data-state="empty"
    >
      <EmptyHeader>
        <EmptyDescription>No artifact extension defines a type yet.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function TypeDefinitionsErrorState() {
  return (
    <div
      className="rounded-lg border border-line bg-surface-strong px-5 py-10 text-center text-sm text-muted-foreground"
      data-testid="artifacts-type-definitions"
      data-conformance-id="artifacts-type-definitions"
      data-state="error"
    >
      Couldn&apos;t load the type registry.
    </div>
  );
}
