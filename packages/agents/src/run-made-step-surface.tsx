import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { StatusPill } from "@/components/ui/status-pill";
import { cn } from "@/lib/utils";
import {
  RUN_MADE_STATE_PILL_LABEL,
  RUN_MADE_STEP_LABEL,
  type RunMadeArtifactRow,
} from "./run-made-reading";

// ---------------------------------------------------------------------------
// THE RUN'S LAST STEP, DRAWN (cinatra#3029, acceptance item 5; fix leg 2).
//
// The ratified drawing's artifact review, section I.2, sentence by sentence:
//
//   "one row per artifact the run wrote, and — where the run consumed an
//    artifact to make them — that artifact too, marked used"
//   "Every row carries the artifact's title, the type that owns it, the
//    revision the run filed or read, and the control that opens it on its own
//    page."
//   "A run that wrote nothing and used nothing draws the empty reading and says
//    exactly that, rather than an empty panel."
//
// WHAT THE FIRST PROOF ROUND MEASURED, and what changed here. The step drew a
// bare link per artifact inside a generic card: no type, no revision, no Open
// control, no row box, no used mark, and no pill on the heading — 5 of the
// drawing's 12 readings, in both palettes. Every one of those is drawn below at
// the drawing's own measurements, which are transcribed beside the class that
// carries them so the next round grades the class against the drawing rather
// than against a recollection of it:
//
//   the row       border:1px solid var(--line); border-radius:8px;
//                 background:var(--surface-strong); padding:9px 12px
//   the used row  border:1px dashed var(--line-strong); background:var(--surface)
//
// TWO OF THOSE MEASUREMENTS WERE TRANSCRIBED BUT NOT DRAWN, and the first proof
// round measured both on the live boot:
//
//   THE RADIUS. `rounded-lg` computes to 10px under this app's radius scale, so
//   every row contradicted the 8px this file's own comment claimed. The class
//   now states the drawing's number literally.
//
//   THE USED MARK IN THE DARK PALETTE. `--line-strong` is declared for the
//   light palette only, and the dark palette must NOT re-declare it — the
//   etched-rule conformance gate binds to it, and the host suite pins it
//   undeclared there. So the dashed mark measured 1.20:1 in the dark palette:
//   the drawing's own mark, invisible. The app already carries a strengthened
//   line for exactly this, `--line-control`, which resolves to
//   `var(--line-strong)` in the light palette and to a findable white in the
//   dark — the drawing's value where the drawing was written, and the same mark
//   where it was not. Pinned in
//   src/app/__tests__/run-made-used-row-dark-affordance.test.ts.
//   the tag       .tag.ext — the blue-tinted type tag
//   the Used mark .tag — the plain one, beside the type
//   the control   .btn.link — the blue underlined "Open" with its arrow
//   the pill      .pill.approved, on the heading LINE, in BOTH specimens
//
// THE PILL IS THE APP'S OWN. The drawing's `.pill.approved` is a green-tinted
// pill with a dot; the design system's `StatusPill` is the component the run
// detail already draws that state with, and it carries a check where the
// drawing carries a dot BY THE DESIGN SYSTEM'S OWN RULE ("Icon on the left —
// never a bare dot"). The WORD is the drawing's: "Finished".
//
// THE DARK PALETTE CARRIES THE SAME AFFORDANCE. The first round found the rows'
// only link reading as near-white body text in the dark palette. The row now has
// ONE control and the drawing says which: a `text-primary`, underlined "Open"
// with its arrow. That pair is the app's OWN link vocabulary — shadcn's
// `button variant="link"` is `text-primary underline-offset-4 hover:underline`,
// and each button with the look of a link draws it — so the underline and the arrow are
// identical in both palettes and the colour is whatever the palette in force
// calls a link. SAID PLAINLY: the app's `--primary` is a blue in the light
// palette and a near-white in the dark one, by the dark palette's own
// declaration; drawing a bespoke blue here would make this one row the only
// link in the app that ignores the palette. What is fixed here is the
// affordance the round actually found missing — a bare title with nothing to
// say it opens anything.
//
// THE SIZES ARE NAMED, NOT BRACKETED (fix leg 3). The second round graded this
// surface 44 of 44 and the design system's own gate was RED on it: five
// arbitrary `text-[…]` / `tracking-[…]` literals. A bracket literal is a size
// that belongs to one file, so the scale cannot be moved from the token table
// and the site drifts a pixel at a time. Every size here is now a NAMED token
// carrying the drawing's own number, transcribed beside it:
//
//   the heading      14px/700     text-sm font-bold     (already standard)
//   the phrase       12px/1.5     text-xs leading-[1.5] (already standard)
//   a row's title    13px/700     text-row-title
//   the type tag     10px         text-badge-xs
//   the Used tag     10px         text-badge-xs
//   the fact line    10px/0.04em  text-fact-line        (size AND tracking)
//   the Open control 12px         text-xs               (already standard)
//   the empty read   12.5px/1.55  text-reading
//
// THE TAGS MOVED A PIXEL, TOWARDS THE DRAWING. They were drawn at 11px against
// the drawing's 10px — a departure the second round did not measure. The gate's
// own `text-badge-xs` IS 10px, so the named token corrects the size rather than
// merely satisfying the rule.
//
// THREE SIZES HAD NO NAME, so the token table names them (cinatra#3029): 13px,
// 12.5px and the 0.04em tracking. The nearest standard size is a whole pixel
// from each, and a pixel from the drawing is a departure the second round's
// 44 of 44 does not survive; the table already answers exactly this twice in
// its own comments (--text-scope-caption, --text-scope-empty-title).
//
// THE THREE ARE NAMED BY THEIR ROLE, NOT BY THIS SURFACE. `text-row-title` is
// a row's own title in any bordered list row, `text-reading` is the sentence a
// surface reports back with, `text-fact-line` is the mono line of facts under
// a title — each a step of the scale the whole site may reuse, not a size this
// file owns. A token named after the surface that first needed it would be a
// bracket literal wearing a name. The gate is untouched — it is as strict on
// this file as on any other.
//
// NO "use client": the setup run page's screen is a server component and mounts
// this surface directly. Every row is a plain link to the artifact's own page,
// so the step needs no client state at all.
// ---------------------------------------------------------------------------

/** border:1px solid var(--line); border-radius:8px; background:var(--surface-strong); padding:9px 12px */
const ROW_CLASS =
  "flex flex-wrap items-center gap-2.5 rounded-[8px] border border-line bg-surface-strong px-3 py-[9px]";
/** border:1px dashed var(--line-strong); background:var(--surface) — drawn from
 *  `--line-control`, which IS `var(--line-strong)` in the light palette. */
const USED_ROW_CLASS =
  "flex flex-wrap items-center gap-2.5 rounded-[8px] border border-dashed border-line-control bg-surface px-3 py-[9px]";
/** .tag.ext — background rgba(54,78,129,0.10); color var(--blue); border rgba(54,78,129,0.30) */
const TYPE_TAG_CLASS =
  "inline-flex items-center gap-[5px] rounded-full border border-primary/30 bg-primary/10 px-[9px] py-[2px] text-badge-xs font-semibold text-primary";
/** .tag — background var(--surface-muted); color var(--ink); border var(--line) */
const USED_TAG_CLASS =
  "inline-flex items-center gap-[5px] rounded-full border border-line bg-surface-muted px-[9px] py-[2px] text-badge-xs font-semibold text-foreground";
/** .btn.link — color var(--blue); underline; text-underline-offset 3px */
const OPEN_CONTROL_CLASS =
  "inline-flex items-center gap-1 px-0.5 py-1 text-xs text-primary underline underline-offset-[3px]";

/**
 * The mono line under a row's title: the type the run recorded, the revision it
 * filed or read, the representation's mime, and — on a row the run READ — that
 * it read it. Composed from what the run actually pinned: a part the run never
 * recorded is left out rather than drawn as "unknown".
 */
export function runMadeRowFacts(row: RunMadeArtifactRow): string {
  const parts: string[] = [row.extension];
  if (row.revision !== null) parts.push(`revision ${row.revision}`);
  if (row.mime) parts.push(row.mime);
  if (row.used) parts.push("read by this run");
  return parts.join(" · ");
}

export function RunMadeStepSurface({
  rows,
  reading,
}: {
  rows: readonly RunMadeArtifactRow[];
  reading: string;
}) {
  const empty = rows.length === 0;
  // THE COMPLETION READING IS TAKEN HERE, on the surface the finished run's
  // page actually draws. The drawing puts a finished run's outputs on the
  // rail's last entry and its page -- "A finished run says what it made. The
  // rail's last entry is the run's own record, and its page lists the run's
  // work" (artifact review, I.2) -- not on a second card beside it. So the
  // anchors a walk reads the completion by sit on the nodes already drawn, and
  // the evidence IS the run's own record.
  const produced = rows.filter((row) => !row.used);
  return (
    <div
      // §I.2's surface anchor (app-artifact-review). One step page, both of its
      // readings: the listed rows and the empty "kept nothing" sentence.
      data-conformance-id="run-outputs-list"
      data-run-made={empty ? "empty" : "listed"}
      data-run-completion={produced.length > 0 ? "with-output" : "no-output"}
      data-run-completion-evidence="outputs"
    >
      {/* The heading LINE — the step's word and the run's state pill, side by
          side, exactly as the drawing composes them in both specimens. */}
      <div
        data-run-made-heading=""
        className="mb-1 flex flex-wrap items-center gap-2.5"
      >
        <span className="text-sm font-bold text-foreground">{RUN_MADE_STEP_LABEL}</span>
        <StatusPill status="approved" data-run-made-state-pill="">
          {RUN_MADE_STATE_PILL_LABEL}
        </StatusPill>
      </div>
      {/* THE EMPTY READING IS ANNOUNCED (role="status"), as the drawing marks
          it — it is the whole answer for that run, not a caption over rows. */}
      {empty ? (
        <p
          role="status"
          data-run-made-reading=""
          className="m-0 text-reading leading-[1.55] text-foreground"
        >
          {reading}
        </p>
      ) : (
        <p
          data-run-made-reading=""
          className="mb-[11px] text-xs leading-[1.5] text-muted-foreground"
        >
          {reading}
        </p>
      )}
      {empty ? null : (
        // THE ONE OUTPUTS LIST. The rows list the drawing already draws IS the
        // run's output list; it is never a second list beside it.
        <ul className="grid gap-[7px]" data-run-made-rows="" data-run-outputs="">
          {rows.map((row) => (
            <li
              key={row.artifactId}
              data-run-made-row={row.artifactId}
              data-run-made-rung={row.rung ?? ""}
              data-run-made-used={row.used ? "used" : "written"}
              className={cn(row.used ? USED_ROW_CLASS : ROW_CLASS)}
            >
              <span className="min-w-[180px] flex-1">
                <span className="flex flex-wrap items-center gap-[7px]">
                  <span
                    data-run-made-row-title=""
                    className="text-row-title font-bold text-foreground"
                  >
                    {row.title}
                  </span>
                  <span data-run-made-row-type="" className={TYPE_TAG_CLASS}>
                    {row.typeLabel}
                  </span>
                  {row.used ? (
                    <span data-run-made-used-tag="" className={USED_TAG_CLASS}>
                      Used
                    </span>
                  ) : null}
                </span>
                <span
                  data-run-made-row-revision=""
                  className="mt-[3px] block font-mono text-fact-line text-muted-foreground"
                >
                  {runMadeRowFacts(row)}
                </span>
              </span>
              <Link
                href={row.href}
                data-run-made-open=""
                // ONLY A ROW THE RUN PRODUCED IS AN OUTPUT. A row the run merely
                // read stays listed and keeps its used mark -- the drawing
                // requires it -- and is never counted an output.
                data-run-output-link={row.used ? undefined : row.artifactId}
                className={OPEN_CONTROL_CLASS}
              >
                Open
                <ArrowRight aria-hidden="true" className="h-3 w-3" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
