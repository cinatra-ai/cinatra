// THE PREVIEW FRAME of the theme builder (cinatra#4731).
//
// The appearance screen frames the design fixtures page at an admin-only,
// chromeless route and paints the DRAFT palette into that frame, so the
// operator sees the draft on real components before a save. The frame is
// same-origin, so the screen writes into the frame's document directly; there
// is no message channel and the frame route holds no preview logic.
//
// The paint uses the seams the root layout already has:
//
//   - the operator theme CSS comes from `renderOperatorThemeCss`, the same
//     function the layout renders on every request, under the same selectors.
//     It keeps only pinned token names and safe values, so a draft value can
//     never write a `}` or a `<` into the frame;
//   - the layout's own operator style element (`OPERATOR_THEME_STYLE_ID`, the
//     STORED set) is switched off through its style sheet, and the draft goes
//     into one more style element in the head. The React-owned element keeps
//     its content and its attributes;
//   - the root carries the draft's pack in `data-theme` and the chosen mode in
//     `data-mode`, the two attributes the pack blocks key on. The person's
//     mode provider inside the frame can write `data-mode` again (a storage
//     event, a change of the system mode); `watchPreviewDocument` puts the
//     chosen mode back.
//
// Every write happens only when the value differs, so a repaint that the
// observer starts writes nothing and ends there.

import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";

import type { OperatorThemeSet } from "./operator-theme";
import { OPERATOR_THEME_STYLE_ID, renderOperatorThemeCss } from "./render-operator-theme";

/** The admin-only, chromeless route the appearance screen frames. */
export const APPEARANCE_PREVIEW_PATH = "/configuration/appearance/preview";

/** The id of the style element that holds the draft inside the frame. */
export const PREVIEW_THEME_STYLE_ID = "cinatra-operator-theme-preview";

/** Paint `set` in `mode` into the frame's document. Returns false when the document has no root or no head yet. */
export function paintPreviewDocument(doc: Document, set: OperatorThemeSet, mode: Mode): boolean {
  const root = doc.documentElement;
  const head = doc.head;
  if (!root || !head) return false;

  if (root.getAttribute("data-theme") !== set.pack) root.setAttribute("data-theme", set.pack);
  if (root.getAttribute("data-mode") !== mode) root.setAttribute("data-mode", mode);
  if (root.style.colorScheme !== mode) root.style.colorScheme = mode;

  // The stored set must not show through where the draft removed a value.
  const stored = doc.getElementById(OPERATOR_THEME_STYLE_ID) as HTMLStyleElement | null;
  if (stored?.sheet && !stored.sheet.disabled) stored.sheet.disabled = true;

  const css = renderOperatorThemeCss(set) ?? "";
  let draft = doc.getElementById(PREVIEW_THEME_STYLE_ID);
  if (!draft) {
    draft = doc.createElement("style");
    draft.id = PREVIEW_THEME_STYLE_ID;
    head.appendChild(draft);
  }
  if (draft.textContent !== css) draft.textContent = css;
  return true;
}

/**
 * Keep the frame's root on the chosen pack and mode: when something inside the
 * frame writes `data-mode` or `data-theme`, call `repaint`. Returns the
 * function that stops the watch.
 */
export function watchPreviewDocument(doc: Document, repaint: () => void): () => void {
  const View = doc.defaultView;
  if (!View || !doc.documentElement) return () => {};
  const observer = new View.MutationObserver(() => repaint());
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-mode", "data-theme"] });
  return () => observer.disconnect();
}
